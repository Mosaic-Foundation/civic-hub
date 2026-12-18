// The `ai` adapter's Anthropic provider (hosting layer, ADR-012). Posts to the
// Messages API; no SDK dependency, which keeps the deployable surface small.
// Callers never import this: they go through the gate in src/adapters/ai.ts,
// which records usage, keeps the jobs' ceiling and reports a usage limit.
//
// Settings: ANTHROPIC_API_KEY (unset: not configured), ANTHROPIC_MODEL.

import { hostingEnv } from "../config/env.js";
import { CivicError, UnavailableError } from "../errors/index.js";
import type {
  AiBatchOutcome,
  AiBatchRequest,
  AiConversationInput,
  AiProvider,
  AiResult,
  AiSingleTurnInput,
  UsageLimitMarked,
} from "../adapters/ai.js";

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";
/**
 * Hard per-call ceiling. If a single Claude invocation doesn't return
 * within this many milliseconds we abort and throw — better to fail
 * one meeting (isolated) than to let a stuck call burn the whole
 * Vercel function's 300s budget.
 */
const CALL_TIMEOUT_MS = 180_000;

/**
 * Pinned default model. Operators can override via ANTHROPIC_MODEL.
 * Sonnet-tier balances cost and quality for multi-document summarization.
 * Bumped from sonnet-4-5 to sonnet-4-6 on 2026-04-24 after the former
 * returned 404 from /v1/messages (model name didn't resolve on the
 * live API). If Anthropic releases a Sonnet 4.7+ later, operators can
 * override via the ANTHROPIC_MODEL env var without touching code.
 */
export const DEFAULT_MODEL = "claude-sonnet-4-6";

interface AnthropicContent {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
}

interface AnthropicResponse {
  id?: string;
  model: string;
  /** "end_turn" | "max_tokens" | "tool_use" | "pause_turn" | … */
  stop_reason?: string;
  content: AnthropicContent[];
  usage?: { input_tokens?: number; output_tokens?: number };
  error?: { type: string; message: string };
}

/** One in-function retry on transient failure (HTTP 5xx or network error), then give up. */
function withRetry(call: () => Promise<AiResult>): Promise<AiResult> {
  return withRetryOf(call);
}

async function withRetryOf<T>(call: () => Promise<T>): Promise<T> {
  try {
    try {
      return await call();
    } catch (err) {
      if (!isTransient(err)) throw err;
      await sleep(2000);
      return await call();
    }
  } catch (err) {
    throw providerFailure(err);
  }
}

export const anthropicProvider: AiProvider = {
  name: "anthropic",
  configured: () => Boolean(hostingEnv.ANTHROPIC_API_KEY),
  defaultModel: () => hostingEnv.ANTHROPIC_MODEL ?? DEFAULT_MODEL,
  complete(input) {
    const apiKey = hostingEnv.ANTHROPIC_API_KEY;
    if (!apiKey) throw notConfigured();
    return withRetry(() => callClaudeOnce(apiKey, input));
  },
  converse(input) {
    const apiKey = hostingEnv.ANTHROPIC_API_KEY;
    if (!apiKey) throw notConfigured();
    return withRetry(() => callClaudeMultiTurnOnce(apiKey, input));
  },
  submitBatch(requests) {
    const apiKey = hostingEnv.ANTHROPIC_API_KEY;
    if (!apiKey) throw notConfigured();
    // No retry: a send that timed out may have been taken, and a second would
    // pay for the same work twice. The job asks again on its next run.
    return submitBatchOnce(apiKey, requests).catch((err) => {
      throw providerFailure(err);
    });
  },
  batchResults(batchId) {
    const apiKey = hostingEnv.ANTHROPIC_API_KEY;
    if (!apiKey) throw notConfigured();
    return withRetryOf(() => batchResultsOnce(apiKey, batchId));
  },
};

/** The Messages API body for one question, as a single call or a batch request sends it. */
function singleTurnBody(input: AiSingleTurnInput): Record<string, unknown> {
  const userContent: unknown[] = [];
  if (input.documentBase64) {
    userContent.push({
      type: "document",
      source: {
        type: "base64",
        media_type: input.documentBase64.mediaType,
        data: input.documentBase64.data,
      },
      ...(input.documentBase64.filename
        ? { title: input.documentBase64.filename }
        : {}),
    });
  }
  userContent.push({ type: "text", text: input.userText });

  const body: Record<string, unknown> = {
    model: input.model,
    max_tokens: input.maxTokens ?? 4096,
    messages: [{ role: "user", content: userContent }],
  };
  if (input.system) body.system = input.system;
  if (input.effort) body.output_config = { effort: input.effort };
  return body;
}

/** The answer's text, its thinking left out. */
function answerText(data: AnthropicResponse): string {
  return (data.content ?? [])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text as string)
    .join("");
}

async function callClaudeOnce(
  apiKey: string,
  input: AiSingleTurnInput,
): Promise<AiResult> {
  const body = singleTurnBody(input);

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(ANTHROPIC_URL, {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(
        `Anthropic API call exceeded ${CALL_TIMEOUT_MS}ms — aborted`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timeoutHandle);
  }

  if (!res.ok) {
    const errText = await res.text();
    const isServer = res.status >= 500 && res.status < 600;
    const err = new Error(
      `Anthropic API ${res.status}: ${errText.slice(0, 300)}`,
    );
    (err as Error & { transient?: boolean; provider?: boolean }).transient = isServer;
    (err as Error & { provider?: boolean }).provider = true;
    throw err;
  }

  const data = (await res.json()) as AnthropicResponse;
  if (data.error) {
    throw Object.assign(
      new Error(`Anthropic error: ${data.error.type} ${data.error.message}`),
      { provider: true },
    );
  }

  return {
    text: answerText(data),
    model: data.model ?? input.model,
    usage: data.usage,
  };
}

// --- The batch service ----------------------------------------------------------
//
// Message Batches: half the price of a single call, answered within hours (at
// most 24). One POST sends the requests; a GET says whether the batch has
// ended; its results are a JSON line per request, keyed by custom_id.

const BATCHES_URL = "https://api.anthropic.com/v1/messages/batches";

function apiHeaders(apiKey: string): Record<string, string> {
  return {
    "x-api-key": apiKey,
    "anthropic-version": ANTHROPIC_VERSION,
    "content-type": "application/json",
  };
}

async function batchFetch(apiKey: string, url: string, init: RequestInit = {}): Promise<Response> {
  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, headers: apiHeaders(apiKey), signal: controller.signal });
    if (!res.ok) {
      const errText = await res.text();
      const err = new Error(`Anthropic API ${res.status}: ${errText.slice(0, 300)}`);
      (err as Error & { transient?: boolean; provider?: boolean }).transient = res.status >= 500 && res.status < 600;
      (err as Error & { provider?: boolean }).provider = true;
      throw err;
    }
    return res;
  } finally {
    clearTimeout(timeoutHandle);
  }
}

interface BatchLine {
  custom_id: string;
  result: { type: "succeeded"; message: AnthropicResponse } | { type: "errored"; error?: { error?: { type?: string; message?: string }; type?: string; message?: string } } | { type: "expired" | "canceled" };
}

async function submitBatchOnce(apiKey: string, requests: AiBatchRequest[]): Promise<{ batchId: string }> {
  const res = await batchFetch(apiKey, BATCHES_URL, {
    method: "POST",
    body: JSON.stringify({
      requests: requests.map((r) => ({ custom_id: r.customId, params: singleTurnBody(r.input) })),
    }),
  });
  const data = (await res.json()) as { id?: string };
  if (!data.id) throw Object.assign(new Error("Anthropic batch: no id in the answer"), { provider: true });
  return { batchId: data.id };
}

async function batchResultsOnce(apiKey: string, batchId: string): Promise<AiBatchOutcome[] | null> {
  const res = await batchFetch(apiKey, `${BATCHES_URL}/${encodeURIComponent(batchId)}`);
  const batch = (await res.json()) as { processing_status?: string; results_url?: string | null };
  if (batch.processing_status !== "ended" || !batch.results_url) return null;
  const lines = (await (await batchFetch(apiKey, batch.results_url)).text())
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as BatchLine);
  return lines.map((line): AiBatchOutcome => {
    const r = line.result;
    if (r.type === "succeeded") {
      return {
        customId: line.custom_id,
        ok: true,
        result: { text: answerText(r.message), model: r.message.model, usage: r.message.usage },
      };
    }
    if (r.type === "errored") {
      const e = r.error?.error ?? r.error;
      return { customId: line.custom_id, ok: false, error: `errored: ${e?.type ?? ""} ${e?.message ?? ""}`.trim() };
    }
    return { customId: line.custom_id, ok: false, error: r.type };
  });
}

async function callClaudeMultiTurnOnce(
  apiKey: string,
  input: AiConversationInput,
): Promise<AiResult> {
  const messages: unknown[] = input.messages.map((m) => ({
    role: m.role,
    content: [{ type: "text", text: m.content }],
  }));

  const body: Record<string, unknown> = {
    model: input.model,
    max_tokens: input.maxTokens ?? 4096,
    messages,
  };
  if (input.system) {
    body.system = [
      {
        type: "text",
        text: input.system,
        cache_control: { type: "ephemeral" },
      },
    ];
  }
  if (input.tools && input.tools.length > 0) body.tools = input.tools;
  if (input.toolChoice) body.tool_choice = input.toolChoice;

  const MAX_TOOL_ROUNDS = 5;
  let totalUsage = { input_tokens: 0, output_tokens: 0 };
  let serverToolUses = 0;

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(ANTHROPIC_URL, {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": ANTHROPIC_VERSION,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new Error(
          `Anthropic API call exceeded ${CALL_TIMEOUT_MS}ms — aborted`,
        );
      }
      throw err;
    } finally {
      clearTimeout(timeoutHandle);
    }

    if (!res.ok) {
      const errText = await res.text();
      const isServer = res.status >= 500 && res.status < 600;
      const err = new Error(
        `Anthropic API ${res.status}: ${errText.slice(0, 300)}`,
      );
      (err as Error & { transient?: boolean; provider?: boolean }).transient = isServer;
    (err as Error & { provider?: boolean }).provider = true;
      throw err;
    }

    const data = (await res.json()) as AnthropicResponse;
    if (data.error) {
      throw Object.assign(
        new Error(`Anthropic error: ${data.error.type} ${data.error.message}`),
        { provider: true },
      );
    }

    if (data.usage) {
      totalUsage.input_tokens += data.usage.input_tokens ?? 0;
      totalUsage.output_tokens += data.usage.output_tokens ?? 0;
    }
    serverToolUses += (data.content ?? []).filter(
      (c: AnthropicContent) => c.type === "server_tool_use",
    ).length;

    // Server-side tools (web search) can run long enough that the API
    // pauses the turn and hands back what it has so far — typically the
    // model's "On it — searching now" text plus the server_tool_use block.
    // That is NOT the reply: the turn continues by sending the content back
    // as the assistant message and calling again. Before 2026-09-02 this
    // fell through to the no-tool_use branch below and the pre-search text
    // was returned as the whole answer, so search results, the summary,
    // and the sources suggestion card never reached the person.
    if (data.stop_reason === "pause_turn") {
      (messages as Record<string, unknown>[]).push({
        role: "assistant",
        content: data.content,
      });
      body.messages = messages;
      continue;
    }

    if (data.stop_reason === "max_tokens") {
      console.warn(
        `[anthropic] response truncated at max_tokens=${String(body.max_tokens)} — ` +
          "a JSON reply cut here fails to parse and loses its suggestion cards",
      );
    }

    // The reply itself, as a tool call: return its API-validated input.
    // Checked before the generic tool_use handling below, which would
    // otherwise treat our reply tool like a client tool awaiting a result.
    if (input.responseTool) {
      const reply = (data.content ?? []).find(
        (c: AnthropicContent) => c.type === "tool_use" && c.name === input.responseTool,
      );
      if (reply) {
        const text = (data.content ?? [])
          .filter((c) => c.type === "text" && typeof c.text === "string")
          .map((c) => c.text as string)
          .join("");
        return {
          text,
          structured: reply.input,
          model: data.model ?? input.model,
          usage: totalUsage,
          serverToolUses,
        };
      }
    }

    // If stop_reason is "end_turn" or no tool_use blocks, we're done
    const hasToolUse = (data.content ?? []).some(
      (c: AnthropicContent) => c.type === "tool_use",
    );

    if (!hasToolUse) {
      const text = (data.content ?? [])
        .filter((c) => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text as string)
        .join("");

      return { text, model: data.model ?? input.model, usage: totalUsage, serverToolUses };
    }

    // Tool use detected — the API handles server-side tools (web_search)
    // automatically. For server-side tools, the results come back in the
    // same response as server_tool_use + server_tool_result blocks. Extract
    // text from the full content array.
    const textParts = (data.content ?? [])
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text as string);

    if (textParts.length > 0) {
      return {
        text: textParts.join(""),
        model: data.model ?? input.model,
        usage: totalUsage,
        serverToolUses,
      };
    }

    // If we got tool_use but no text yet, append assistant response and
    // tool results to messages for the next round (client-side tool pattern).
    // For server-side tools this shouldn't happen, but handle gracefully.
    (messages as Record<string, unknown>[]).push({
      role: "assistant",
      content: data.content,
    });

    const toolResults = (data.content ?? [])
      .filter((c: AnthropicContent) => c.type === "tool_use")
      .map((c: AnthropicContent) => ({
        type: "tool_result",
        tool_use_id: c.id,
        content: "Tool executed server-side.",
      }));

    (messages as Record<string, unknown>[]).push({
      role: "user",
      content: toolResults,
    });

    body.messages = messages;
  }

  throw new Error("Tool use loop exceeded maximum rounds");
}

/**
 * The provider (or the network to it) failed after the retry. The person gets
 * a plain "try again" (503); the provider's own text goes to the log and rides
 * along as the cause. Anything that is not a provider failure passes through.
 */
/**
 * No key on this deployment: the assistant is not set up. Typed, so a person
 * is told so in words (503 ai_not_configured); the log line names the variable.
 */
function notConfigured(): UnavailableError {
  console.error("[anthropic] ANTHROPIC_API_KEY is not configured");
  return new UnavailableError(
    "The assistant isn't set up on this hub yet. Please contact the hub admin.",
    "ai_not_configured",
  );
}

function providerFailure(err: unknown): unknown {
  if (err instanceof CivicError) return err;
  if (err instanceof Error && ((err as Error & { provider?: boolean }).provider === true || isTransient(err))) {
    console.error(`[anthropic] provider unavailable: ${err.message}`);
    // The account's spending limit or credit is used up: every AI call fails
    // until someone raises it, and it is not transient. Marked, so the gate
    // (src/adapters/ai.ts) reports it to operators, not only to the log: on
    // 2026-10-24 dev's Code of Conduct check stopped for this reason and it
    // surfaced only as a red smoke run.
    if (isUsageLimit(err)) (err as Error & UsageLimitMarked).aiUsageLimit = true;
    return new UnavailableError(
      "The AI service isn't responding right now. Please try again in a moment.",
      "ai_unavailable",
      { cause: err },
    );
  }
  return err;
}

/** Anthropic's refusal when the account's spending limit or credit balance is reached. */
export function isUsageLimit(err: Error): boolean {
  return /usage limits|credit balance/i.test(err.message);
}

function isTransient(err: unknown): boolean {
  if (err instanceof Error) {
    if ((err as Error & { transient?: boolean }).transient === true) return true;
    // Common network / fetch transient errors.
    if (/fetch failed|network|ECONN|ETIMEDOUT|aborted/i.test(err.message)) {
      return true;
    }
  }
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
