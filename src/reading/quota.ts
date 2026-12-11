// What the model providers say about how much of their free quota is left. Groq (and most OpenAI-compatible
// gateways) report it in rate-limit response headers on every answer, including a 429. Keeping the latest
// numbers lets each tick report the real headroom, and lets the optional personal-touch call step aside when
// the quota runs low so the reply reading, which matters, is never starved by it.
// Numbers and short duration strings only; nothing here ever holds a key, a prompt or a creator's text.

export interface QuotaSnapshot {
  provider: string;
  limitRequests?: number; // per day on Groq's free tier
  remainingRequests?: number;
  limitTokens?: number; // per minute on Groq's free tier
  remainingTokens?: number;
  resetRequests?: string; // e.g. "2m59.56s", as the provider sent it
  resetTokens?: string;
  ageSeconds?: number; // how old these numbers are (only set on what quotaSnapshots returns)
}

const latest = new Map<string, QuotaSnapshot & { at: number }>();
const STALE_MS = 120_000; // numbers older than this say nothing about the quota now

/** "1m26.4s", "6h2m0s", "4.5s", "120ms" -> milliseconds. Anything else is undefined. */
export function parseDurationMs(v: string | undefined | null): number | undefined {
  if (!v) return undefined;
  const m = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/.exec(v.trim());
  if (!m || m.slice(1).every((x) => x === undefined)) return undefined;
  const [h, mi, s, ms] = m.slice(1).map((x) => (x === undefined ? 0 : Number(x)));
  return Math.round(h * 3_600_000 + mi * 60_000 + s * 1000 + ms);
}

/**
 * The provider said "you are over your limit". Carries how long to leave it alone, taken from Retry-After or the
 * reset headers, so the chain can skip it for exactly that long instead of retrying a provider that will refuse.
 * The message keeps the "<Provider> request failed: 429 (...)" shape the diagnostics already report.
 */
export class RateLimitedError extends Error {
  constructor(message: string, readonly retryAfterMs: number) {
    super(message);
    this.name = "RateLimitedError";
  }
}

/** How long to back off after a 429: Retry-After (seconds), else the reset of whichever limit is used up, else 60s. Clamped to 1s..1h. */
export function retryAfterMsFrom(headers: Headers): number {
  const ra = Number(headers.get("retry-after"));
  let ms: number | undefined = Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined;
  if (ms === undefined) {
    const out = (rem: string | null) => rem !== null && Number(rem) === 0;
    const cands = [
      out(headers.get("x-ratelimit-remaining-requests")) ? parseDurationMs(duration(headers.get("x-ratelimit-reset-requests"))) : undefined,
      out(headers.get("x-ratelimit-remaining-tokens")) ? parseDurationMs(duration(headers.get("x-ratelimit-reset-tokens"))) : undefined,
    ].filter((x): x is number => x !== undefined);
    if (cands.length) ms = Math.max(...cands);
  }
  return Math.min(3_600_000, Math.max(1000, ms ?? 60_000));
}

const num = (v: string | null): number | undefined => {
  if (v === null || v.trim() === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};
// A duration like "1m30.5s" or "6h2m0s": anything else (a stray header, an injection attempt) is dropped.
const duration = (v: string | null): string | undefined => (v && /^[0-9hms.]{1,20}$/.test(v.trim()) ? v.trim() : undefined);

export function noteQuota(provider: string, headers: Headers, now = Date.now()): void {
  const snap: QuotaSnapshot = {
    provider,
    limitRequests: num(headers.get("x-ratelimit-limit-requests")),
    remainingRequests: num(headers.get("x-ratelimit-remaining-requests")),
    limitTokens: num(headers.get("x-ratelimit-limit-tokens")),
    remainingTokens: num(headers.get("x-ratelimit-remaining-tokens")),
    resetRequests: duration(headers.get("x-ratelimit-reset-requests")),
    resetTokens: duration(headers.get("x-ratelimit-reset-tokens")),
  };
  if (Object.entries(snap).some(([k, v]) => k !== "provider" && v !== undefined)) latest.set(provider, { ...snap, at: now });
}

/** The newest numbers seen this process, for the tick result. Undefined fields are dropped. */
export function quotaSnapshots(now = Date.now()): QuotaSnapshot[] {
  return [...latest.values()].map(({ at, ...s }) => ({ ...Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined)), ageSeconds: Math.round((now - at) / 1000) }) as unknown as QuotaSnapshot);
}

/** True when any provider has used up most of its daily requests or its current token window. Optional extras should wait. */
export function quotaIsTight(threshold = 0.3, now = Date.now()): boolean {
  for (const s of latest.values()) {
    if (now - s.at > STALE_MS) continue;
    if (s.limitRequests && s.remainingRequests !== undefined && s.remainingRequests / s.limitRequests < threshold) return true;
    if (s.limitTokens && s.remainingTokens !== undefined && s.remainingTokens / s.limitTokens < threshold) return true;
  }
  return false;
}

/** Test helper. */
export function resetQuotaForTests(): void {
  latest.clear();
}
