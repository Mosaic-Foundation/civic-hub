// The `mail` adapter's Resend implementation (hosting layer, ADR-012). The
// engine decides whether, whom from and what (src/utils/email.ts,
// src/services/mailGuard.ts, src/services/emailSender.ts); this delivers.
//
// Settings: RESEND_API_KEY (unset: not configured, mail is logged instead),
// RESEND_FROM (or the older SMTP_FROM): the deployment's verified sender.

import { randomUUID } from "node:crypto";
import { env, hostingEnv } from "../config/env.js";
import type { MailTransport } from "../adapters/mail.js";

/** Resend's sandbox. Reaches the account owner and nobody else. */
export const SANDBOX_SENDER = "Civic Hub <onboarding@resend.dev>";

/** Is this the provider's sandbox, which reaches only the account owner? */
export function isSandboxSender(address: string): boolean {
  return /@resend\.dev$/i.test(address);
}

/**
 * Log, at startup, a mail setting that is missing or malformed, so a
 * misconfiguration surfaces in the deploy log rather than failing silently
 * per request. Never logs the key.
 */
export function checkResendAtStartup(): void {
  const apiKey = hostingEnv.RESEND_API_KEY;
  const from = hostingEnv.RESEND_FROM;
  const isProd = env.NODE_ENV === "production";

  if (!apiKey) {
    const msg = "RESEND_API_KEY is not set — emails will NOT be sent.";
    if (isProd) {
      console.error(`[email] ❌ ${msg} OTP sign-in will fail silently.`);
    } else {
      console.warn(`[email] ⚠️  ${msg} OTP codes will be logged to console.`);
    }
    return;
  }

  if (!from) {
    console.error(
      "[email] ❌ RESEND_FROM is not set — falling back to the Resend sandbox " +
      "sender, which delivers ONLY to the Resend account owner's own address. " +
      "Every other recipient will be refused with 403 validation_error.",
    );
  } else {
    const emailMatch = from.match(/<([^>]+)>/);
    const addr = emailMatch ? emailMatch[1] : from;
    const domain = addr.split("@")[1];
    if (!domain || !domain.includes(".")) {
      console.error(
        `[email] ❌ RESEND_FROM domain looks malformed: "${domain}" (full value: "${from}"). ` +
        'Emails will likely be rejected by Resend.',
      );
    } else {
      console.log(`[email] ✓ RESEND_FROM domain: ${domain}`);
    }
  }
}

/**
 * Resend's documented default rate limit: 2 requests a second for the whole
 * account, every hub and every kind of mail together. Sent faster, the extra
 * requests come back 429 and nothing goes out. That is what happened to
 * Floyd's digest on 2026-11-25 (1 resident) and 2026-11-28 (5): the job sends
 * one email after another, ~7-10 a second, and the last people in the list
 * were refused. Spacing our own sends keeps one job from tripping the limit;
 * retrying a 429 covers sends from other requests at the same moment.
 */
export const RESEND_MAX_PER_SECOND = 2;
/** Tries per message: the first, then retries on 429, 5xx or a network error. */
export const RESEND_MAX_ATTEMPTS = 4;
/** The longest a retry waits, whatever Retry-After says: a job must not stall. */
const MAX_RETRY_WAIT_MS = 10_000;

type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let sleep: Sleep = realSleep;
let nextSlot = 0;

/** Tests: replace the wait, and clear the pacing between cases. */
export function __setResendSleepForTests(fn: Sleep | null): void {
  sleep = fn ?? realSleep;
  nextSlot = 0;
}

/** Wait for this process's next send slot (RESEND_MAX_PER_SECOND). */
async function pace(): Promise<void> {
  const gap = 1000 / RESEND_MAX_PER_SECOND;
  const now = Date.now();
  const slot = Math.max(now, nextSlot);
  nextSlot = slot + gap;
  if (slot > now) await sleep(slot - now);
}

/** How long to wait before retry `attempt` (1-based): Retry-After if given, else 1s, 2s, 4s. */
export function retryDelayMs(attempt: number, retryAfter: string | null): number {
  const seconds = retryAfter === null ? NaN : Number(retryAfter);
  const ms = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 1000 * 2 ** (attempt - 1);
  return Math.min(ms, MAX_RETRY_WAIT_MS);
}

/** A response worth trying again: rate limited, or the provider's own fault. */
function retryable(status: number): boolean {
  return status === 429 || status >= 500;
}

export const resendTransport: MailTransport = {
  name: "resend",
  configured: () => Boolean(hostingEnv.RESEND_API_KEY),
  notConfiguredReason: () => "RESEND_API_KEY is not configured",
  defaultSender: () => SANDBOX_SENDER,
  isSandboxSender,
  checkAtStartup: checkResendAtStartup,
  async send(message) {
    const apiKey = hostingEnv.RESEND_API_KEY;
    if (!apiKey) return { sent: false, error: "RESEND_API_KEY is not configured" };
    // One key for every try of this message: if a try reached Resend but its
    // answer was lost, the retry is recognised and not sent a second time.
    const idempotencyKey = randomUUID();
    let lastError = "Unknown error";
    for (let attempt = 1; attempt <= RESEND_MAX_ATTEMPTS; attempt += 1) {
      await pace();
      let retryAfter: string | null = null;
      try {
        const res = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            "Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify({
            from: message.from,
            to: [message.to],
            subject: message.subject,
            html: message.html,
            text: message.text,
          }),
        });
        if (res.ok) {
          const data = (await res.json()) as { id?: string };
          return { sent: true, id: data.id };
        }
        const body = await res.text();
        lastError = `Resend ${res.status}: ${body.slice(0, 200)}`;
        if (!retryable(res.status)) return { sent: false, error: lastError };
        retryAfter = res.headers.get("retry-after");
      } catch (err) {
        lastError = err instanceof Error ? err.message : "Unknown error";
      }
      if (attempt < RESEND_MAX_ATTEMPTS) {
        const wait = retryDelayMs(attempt, retryAfter);
        console.warn(`[email] ${lastError.slice(0, 80)}; retrying in ${wait} ms (try ${attempt + 1} of ${RESEND_MAX_ATTEMPTS})`);
        await sleep(wait);
      }
    }
    return { sent: false, error: lastError };
  },
};
