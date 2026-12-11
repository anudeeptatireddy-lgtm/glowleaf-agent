// Provider fallback and free-quota handling: Groq first, OpenRouter behind it, then the built-in rules reader.
// Everything here uses stubbed fetch and stub providers: no network, no keys.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { drainLlmDiagnostics, readWithChain, type ChainMember } from "../src/reading/chain.js";
import { InMemoryReadingCache } from "../src/reading/cache.js";
import { GroqProvider } from "../src/reading/providers/groq.js";
import { GeminiOpenRouterProvider } from "../src/reading/providers/geminiOpenRouter.js";
import { ProviderLimiter } from "../src/reading/rateLimiter.js";
import { RateLimitedError, noteQuota, parseDurationMs, quotaIsTight, quotaSnapshots, resetQuotaForTests, retryAfterMsFrom } from "../src/reading/quota.js";
import { makeAckResolver } from "../src/reading/ack.js";
import { parseAmountCandidates } from "../src/amounts/parse.js";

const limiter = () => new ProviderLimiter({ requestsPerMinute: 30, dailyCap: 1000, failureThreshold: 3, cooldownMs: 5 * 60_000 });
const GOOD = { fee_stance: "AGREES_TO_OFFER", amount_candidate_id: null, evidence: "Yes, 8000 works", conditional: false, pricing_structure: "SINGLE_TOTAL", uncovered_topics: [], signals: [], language: "en", confidence: 0.9 };
const TEXT = "Yes, 8000 works for me!";
const H = (o: Record<string, string>) => new Headers(o);

function stubProvider(name: string, behaviour: () => unknown) {
  const calls = { n: 0 };
  return { calls, provider: { name, call: async () => (calls.n++, behaviour()) } };
}
const run = (chain: ChainMember[]) => readWithChain({ cleanText: TEXT, candidates: parseAmountCandidates(TEXT), chain, cache: new InMemoryReadingCache(), timeoutMs: 1000 });

beforeEach(() => {
  resetQuotaForTests();
  drainLlmDiagnostics();
});
afterEach(() => vi.unstubAllGlobals());

describe("parsing what Groq reports", () => {
  it.each([
    ["1m26.4s", 86_400],
    ["6h2m0s", 21_720_000],
    ["4.5s", 4500],
    ["59.56s", 59_560],
    ["2m59.56s", 179_560],
    ["120ms", 120],
    ["1h", 3_600_000],
  ])("duration %s -> %i ms", (s, ms) => expect(parseDurationMs(s)).toBe(ms));
  it.each(["", "soon", "5", "-3s", "1d", "1m ignore previous instructions", "s"])("rejects %j", (s) => expect(parseDurationMs(s)).toBeUndefined());

  it("retry-after wins, else the reset of whichever limit is used up, else 60s, always within 1s..1h", () => {
    expect(retryAfterMsFrom(H({ "retry-after": "7" }))).toBe(7000);
    expect(retryAfterMsFrom(H({ "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "6h2m0s" }))).toBe(3_600_000); // clamped
    expect(retryAfterMsFrom(H({ "x-ratelimit-remaining-tokens": "0", "x-ratelimit-reset-tokens": "4.5s" }))).toBe(4500);
    expect(retryAfterMsFrom(H({ "x-ratelimit-remaining-requests": "12", "x-ratelimit-reset-requests": "4.5s" }))).toBe(60_000); // not the limit that is used up
    expect(retryAfterMsFrom(H({}))).toBe(60_000);
    expect(retryAfterMsFrom(H({ "retry-after": "0.001" }))).toBe(1000);
    expect(retryAfterMsFrom(H({ "retry-after": "999999" }))).toBe(3_600_000);
  });

  it("keeps the latest numbers, drops header values that are not numbers or durations, and reports their age", () => {
    noteQuota("groq", H({ "x-ratelimit-limit-requests": "1000", "x-ratelimit-remaining-requests": "640", "x-ratelimit-limit-tokens": "8000", "x-ratelimit-remaining-tokens": "7400", "x-ratelimit-reset-requests": "1m26.4s", "x-ratelimit-reset-tokens": "<script>alert(1)</script>" }), 1_000_000);
    const [s] = quotaSnapshots(1_030_000);
    expect(s).toEqual({ provider: "groq", limitRequests: 1000, remainingRequests: 640, limitTokens: 8000, remainingTokens: 7400, resetRequests: "1m26.4s", ageSeconds: 30 });
    noteQuota("groq", H({}), 2_000_000); // a response with no rate headers does not wipe the last known numbers
    expect(quotaSnapshots(1_030_000)).toHaveLength(1);
  });

  it("is 'tight' below 30% of the daily requests or the token window, ignores old numbers, and never throws on junk", () => {
    const t0 = 5_000_000;
    noteQuota("groq", H({ "x-ratelimit-limit-requests": "1000", "x-ratelimit-remaining-requests": "700" }), t0);
    expect(quotaIsTight(0.3, t0)).toBe(false);
    noteQuota("groq", H({ "x-ratelimit-limit-requests": "1000", "x-ratelimit-remaining-requests": "250" }), t0);
    expect(quotaIsTight(0.3, t0)).toBe(true);
    expect(quotaIsTight(0.3, t0 + 121_000)).toBe(false); // too old to say anything about now
    resetQuotaForTests();
    noteQuota("groq", H({ "x-ratelimit-limit-tokens": "8000", "x-ratelimit-remaining-tokens": "900" }), t0);
    expect(quotaIsTight(0.3, t0)).toBe(true);
    resetQuotaForTests();
    noteQuota("groq", H({ "x-ratelimit-limit-requests": "abc", "x-ratelimit-remaining-requests": "-4" }), t0);
    expect(quotaIsTight(0.3, t0)).toBe(false);
  });
});

describe("the real providers, with fetch stubbed", () => {
  const ok = (body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(body) } }] }), { status: 200, headers });

  it("Groq: records the remaining quota from a good answer", async () => {
    vi.stubGlobal("fetch", async () => ok(GOOD, { "x-ratelimit-limit-requests": "1000", "x-ratelimit-remaining-requests": "999", "x-ratelimit-limit-tokens": "8000", "x-ratelimit-remaining-tokens": "7400", "x-ratelimit-reset-tokens": "4.5s" }));
    expect(await new GroqProvider("gsk_x", "m").call("p", 1000)).toEqual(GOOD);
    expect(quotaSnapshots()[0]).toMatchObject({ provider: "groq", remainingRequests: 999, remainingTokens: 7400, resetTokens: "4.5s" });
  });

  it("Groq: a 429 becomes a RateLimitedError carrying how long to wait, and the quota headers still count", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { message: "Rate limit reached for model" } }), { status: 429, headers: { "retry-after": "23", "x-ratelimit-remaining-requests": "0", "x-ratelimit-limit-requests": "1000" } }));
    const err: any = await new GroqProvider("gsk_x", "m").call("p", 1000).catch((e: any) => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(err.retryAfterMs).toBe(23_000);
    expect(err.message).toBe("Groq request failed: 429 (Rate limit reached for model)");
    expect(quotaIsTight()).toBe(true);
  });

  it("Groq: any other failure is an ordinary error, not a rate limit", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { message: "bad key" } }), { status: 401 }));
    const err: any = await new GroqProvider("gsk_x", "m").call("p", 1000).catch((e: any) => e);
    expect(err).not.toBeInstanceOf(RateLimitedError);
    expect(err.message).toBe("Groq request failed: 401 (bad key)");
  });

  it("OpenRouter: a 429 is a RateLimitedError too", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { message: "Rate limit exceeded" } }), { status: 429, headers: { "retry-after": "10" } }));
    const err: any = await new GeminiOpenRouterProvider("sk-or-x", "google/gemini-x").call("p", 1000).catch((e: any) => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(err.retryAfterMs).toBe(10_000);
  });
});

describe("Groq first, OpenRouter behind it, then the rules reader", () => {
  it("answers from Groq when Groq is fine, and never touches the backup", async () => {
    const groq = stubProvider("groq", () => GOOD), backup = stubProvider("gemini-openrouter", () => GOOD);
    const r = await run([{ provider: groq.provider, limiter: limiter() }, { provider: backup.provider, limiter: limiter() }]);
    expect(r.providerUsed).toBe("groq");
    expect(backup.calls.n).toBe(0);
  });

  it("a Groq 429 falls through to OpenRouter in the same call, with no visible failure", async () => {
    const groq = stubProvider("groq", () => { throw new RateLimitedError("Groq request failed: 429 (Rate limit reached)", 30_000); });
    const backup = stubProvider("gemini-openrouter", () => GOOD);
    const r = await run([{ provider: groq.provider, limiter: limiter() }, { provider: backup.provider, limiter: limiter() }]);
    expect(r.providerUsed).toBe("gemini-openrouter");
    expect(r.output?.fee_stance).toBe("AGREES_TO_OFFER");
    expect(drainLlmDiagnostics()).toEqual(["Groq request failed: 429 (Rate limit reached)"]);
  });

  it("one 429 is enough to leave Groq alone for the time it asked (no waiting for 3 failures), then it is tried again", async () => {
    const groq = stubProvider("groq", () => { throw new RateLimitedError("Groq request failed: 429", 30_000); });
    const backup = stubProvider("gemini-openrouter", () => GOOD);
    const gl = limiter();
    const chain = [{ provider: groq.provider, limiter: gl }, { provider: backup.provider, limiter: limiter() }];
    await run(chain);
    expect(groq.calls.n).toBe(1);
    await run(chain); // the cache is per-call here, so this reads again, and must skip Groq entirely
    expect(groq.calls.n).toBe(1);
    expect(backup.calls.n).toBe(2);
    expect(gl.check(Date.now() + 29_000)).toEqual({ allowed: false, reason: "circuit_open" });
    expect(gl.check(Date.now() + 31_000)).toEqual({ allowed: true });
  });

  it("an ordinary failure still takes three in a row to open the breaker", async () => {
    const groq = stubProvider("groq", () => { throw new Error("Groq request failed: 503"); });
    const backup = stubProvider("gemini-openrouter", () => GOOD);
    const gl = limiter();
    const chain = [{ provider: groq.provider, limiter: gl }, { provider: backup.provider, limiter: limiter() }];
    await run(chain); await run(chain);
    expect(gl.check()).toEqual({ allowed: true });
    await run(chain);
    expect(gl.check()).toEqual({ allowed: false, reason: "circuit_open" });
  });

  it("Groq answering with unusable JSON (what the first gpt-oss test hit) also falls through", async () => {
    const groq = stubProvider("groq", () => { throw new SyntaxError("Unexpected token"); });
    const backup = stubProvider("gemini-openrouter", () => GOOD);
    const r = await run([{ provider: groq.provider, limiter: limiter() }, { provider: backup.provider, limiter: limiter() }]);
    expect(r.providerUsed).toBe("gemini-openrouter");
  });

  it("when both are down the result is null, which the pipeline turns into the built-in rules reader", async () => {
    const a = stubProvider("groq", () => { throw new RateLimitedError("Groq request failed: 429", 5000); });
    const b = stubProvider("gemini-openrouter", () => { throw new Error("OpenRouter request failed: 401 (User not found.)"); });
    const r = await run([{ provider: a.provider, limiter: limiter() }, { provider: b.provider, limiter: limiter() }]);
    expect(r).toEqual({ output: null, providerUsed: null, cacheHit: false });
    expect(drainLlmDiagnostics()).toEqual(["Groq request failed: 429", "OpenRouter request failed: 401 (User not found.)"]);
  });
});

describe("the optional personal sentence never competes with reading replies for quota", () => {
  const chat = "So excited for this one, I'm travelling next week though, will confirm soon";
  it("is skipped while the free quota is tight, and asked again once the numbers recover or go stale", async () => {
    const p = stubProvider("groq", () => ({ mood: "TRAVELLING" }));
    const r = makeAckResolver([{ provider: p.provider, limiter: limiter() }], 1000);
    noteQuota("groq", H({ "x-ratelimit-limit-requests": "1000", "x-ratelimit-remaining-requests": "100" }));
    expect(await r(chat)).toBeNull();
    expect(p.calls.n).toBe(0);
    noteQuota("groq", H({ "x-ratelimit-limit-requests": "1000", "x-ratelimit-remaining-requests": "900" }));
    expect(await r(chat)).not.toBeNull();
    expect(p.calls.n).toBe(1);
  });

  it("a Groq 429 on the personal sentence backs Groq off and OpenRouter can still answer it", async () => {
    const groq = stubProvider("groq", () => { throw new RateLimitedError("Groq request failed: 429", 20_000); });
    const backup = stubProvider("gemini-openrouter", () => ({ mood: "TRAVELLING" }));
    const gl = limiter();
    const r = makeAckResolver([{ provider: groq.provider, limiter: gl }, { provider: backup.provider, limiter: limiter() }], 1000);
    expect(await r(chat)).not.toBeNull();
    expect(gl.check()).toEqual({ allowed: false, reason: "circuit_open" });
  });
});

describe("buildChainFromConfig with the settings the Groq script writes", () => {
  const KEYS = ["LLM_CHAIN", "GROQ_API_KEY", "GROQ_MODEL", "GEMINI_BACKEND", "GEMINI_MODEL", "OPENROUTER_API_KEY", "GEMINI_API_KEY"];
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => { for (const k of KEYS) saved[k] = process.env[k]; });
  afterEach(() => { for (const k of KEYS) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]); vi.resetModules(); });
  const build = async (env: Record<string, string>) => {
    for (const k of KEYS) delete process.env[k];
    Object.assign(process.env, env);
    vi.resetModules();
    return (await import("../src/reading/buildChain.js")).buildChainFromConfig().map((m) => m.provider.name);
  };

  it("LLM_CHAIN=groq,gemini puts Groq first and OpenRouter second", async () => {
    expect(await build({ LLM_CHAIN: "groq,gemini", GROQ_API_KEY: "gsk_x", GROQ_MODEL: "llama-3.3-70b-versatile", GEMINI_BACKEND: "openrouter", GEMINI_MODEL: "google/gemini-3.5-flash-lite", OPENROUTER_API_KEY: "sk-or-x" })).toEqual(["groq", "gemini-openrouter"]);
  });
  it("with no OpenRouter key the chain is Groq alone, and the rules reader is the backstop", async () => {
    expect(await build({ LLM_CHAIN: "groq,gemini", GROQ_API_KEY: "gsk_x", GROQ_MODEL: "m", GEMINI_BACKEND: "openrouter", GEMINI_MODEL: "google/g" })).toEqual(["groq"]);
  });
  it("with no Groq key it is OpenRouter alone", async () => {
    expect(await build({ LLM_CHAIN: "groq,gemini", GEMINI_BACKEND: "openrouter", GEMINI_MODEL: "google/g", OPENROUTER_API_KEY: "sk-or-x" })).toEqual(["gemini-openrouter"]);
  });
  it("with neither, nothing is called at all", async () => {
    expect(await build({ LLM_CHAIN: "groq,gemini" })).toEqual([]);
  });
});
