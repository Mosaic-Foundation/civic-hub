// The Resend transport paces its sends and retries a refusal it can recover
// from. Floyd's digest lost 1 resident on 2026-11-25 and 5 on 2026-11-28 to
// Resend's rate limit (429): the job sent ~7-10 emails a second and the last
// people in the list were refused, with no retry.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __setResendSleepForTests,
  RESEND_MAX_ATTEMPTS,
  resendTransport,
  retryDelayMs,
} from "../../src/hosting/resend.js";

const message = { from: "Hub <hub@example.org>", to: "r@example.org", subject: "Digest", html: "<p>x</p>", text: "x" };

function reply(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
}

let waits: number[];
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  waits = [];
  __setResendSleepForTests(async (ms) => {
    waits.push(ms);
  });
  vi.stubEnv("RESEND_API_KEY", "re_test_key");
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
});

afterEach(() => {
  __setResendSleepForTests(null);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Resend transport: rate limit and retries", () => {
  it("retries a 429 after Retry-After and then sends", async () => {
    fetchMock
      .mockResolvedValueOnce(reply(429, { name: "rate_limit_exceeded" }, { "retry-after": "1" }))
      .mockResolvedValueOnce(reply(200, { id: "em_1" }));
    const out = await resendTransport.send(message);
    expect(out).toEqual({ sent: true, id: "em_1" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(waits).toContain(1000);
  });

  it("sends every try of one message with the same idempotency key", async () => {
    fetchMock
      .mockRejectedValueOnce(new Error("socket hang up"))
      .mockResolvedValueOnce(reply(503, "unavailable"))
      .mockResolvedValueOnce(reply(200, { id: "em_2" }));
    const out = await resendTransport.send(message);
    expect(out.sent).toBe(true);
    const keys = fetchMock.mock.calls.map(([, init]) => (init?.headers as Record<string, string>)["Idempotency-Key"]);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("does not retry a refusal that will not change (422)", async () => {
    fetchMock.mockResolvedValueOnce(reply(422, { message: "Invalid `to` field" }));
    const out = await resendTransport.send(message);
    expect(out.sent).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ error: expect.stringContaining("Resend 422") });
  });

  it("gives up after the last try and reports the provider's answer", async () => {
    fetchMock.mockImplementation(async () => reply(429, { name: "rate_limit_exceeded" }));
    const out = await resendTransport.send(message);
    expect(fetchMock).toHaveBeenCalledTimes(RESEND_MAX_ATTEMPTS);
    expect(out).toMatchObject({ sent: false, error: expect.stringContaining("Resend 429") });
  });

  it("spaces back-to-back sends to the account's rate", async () => {
    fetchMock.mockImplementation(async () => reply(200, { id: "em" }));
    for (let i = 0; i < 5; i += 1) await resendTransport.send(message);
    // The first goes at once; each later one waits for its slot, ~500 ms apart.
    expect(waits).toHaveLength(4);
    for (const w of waits) {
      expect(w).toBeGreaterThan(0);
      expect(w).toBeLessThanOrEqual(2000);
    }
    expect(Math.max(...waits)).toBeGreaterThanOrEqual(1500);
  });

  it("waits 1 s, 2 s, 4 s without Retry-After and never more than 10 s", () => {
    expect([1, 2, 3].map((a) => retryDelayMs(a, null))).toEqual([1000, 2000, 4000]);
    expect(retryDelayMs(1, "2")).toBe(2000);
    expect(retryDelayMs(1, "120")).toBe(10_000);
    expect(retryDelayMs(2, "soon")).toBe(2000);
  });
});
