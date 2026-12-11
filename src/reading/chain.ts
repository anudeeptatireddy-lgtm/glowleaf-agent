// The provider chain (PRD 8.4, C17): Gemini, then Groq, then no model (the
// rules-only fallback already implemented in pipeline/reconcile.ts, which
// treats `model: null` as "proceed only on a trivially clean reply").

import type { AmountCandidate } from "../amounts/parse.js";
import { buildPrompt, PROMPT_VERSION } from "./prompt.js";
import { redactForModel } from "./redact.js";
import { validateModelOutput, type ValidatedModelOutput } from "./schema.js";
import { cacheKey, type ReadingCache } from "./cache.js";
import type { ProviderLimiter } from "./rateLimiter.js";
import { RateLimitedError } from "./quota.js";
import type { LlmProvider } from "./providers/types.js";
import type { ModelReading } from "../pipeline/reconcile.js";

/** Adapts the schema's snake_case shape to reconcile()'s ModelReading. */
export function toModelReading(output: ValidatedModelOutput): ModelReading {
  return {
    feeStance: output.fee_stance,
    amountCandidateId: output.amount_candidate_id,
    evidence: output.evidence,
    conditional: output.conditional,
    pricingStructure: output.pricing_structure,
    uncoveredTopics: output.uncovered_topics,
    signals: output.signals,
    confidence: output.confidence,
  };
}

export interface ChainMember {
  provider: LlmProvider;
  limiter: ProviderLimiter;
}

export interface ChainResult {
  output: ValidatedModelOutput | null;
  providerUsed: string | null;
  cacheHit: boolean;
}

// Why the model path failed this process, as short key-free text, for the tick result. Without this a dead or
// misconfigured key is indistinguishable from "the model had nothing to add".
const llmDiagnostics: string[] = [];

/** The provider's own status line ("OpenRouter request failed: 401 (User not found)"), or just the error class (AbortError = timeout). */
export function noteLlmError(err: unknown): void {
  llmDiagnostics.push(describeLlmError(err));
}

function describeLlmError(err: unknown): string {
  const m = err instanceof Error ? err.message : "";
  if (/^(OpenRouter|Gemini|Groq)\b/.test(m)) return m.replace(/\b(?:sk-|gsk_|AIza)[A-Za-z0-9_-]+/g, "[key]").slice(0, 160);
  return err instanceof Error ? err.name : "error";
}

/** A provider that says "rate limited" is left alone for as long as it asked; any other failure counts toward the circuit breaker. */
export function recordProviderFailure(limiter: ProviderLimiter, err: unknown): void {
  if (err instanceof RateLimitedError) limiter.tripFor(err.retryAfterMs);
  else limiter.recordFailure();
}

export function drainLlmDiagnostics(): string[] {
  return [...new Set(llmDiagnostics.splice(0))].slice(0, 3);
}

export async function readWithChain(params: {
  cleanText: string;
  candidates: AmountCandidate[];
  chain: ChainMember[];
  cache: ReadingCache;
  timeoutMs: number;
}): Promise<ChainResult> {
  const { cleanText, candidates, chain, cache, timeoutMs } = params;
  const key = cacheKey(cleanText, PROMPT_VERSION);

  const cached = await cache.get(key);
  if (cached) return { output: cached, providerUsed: "cache", cacheHit: true };

  const redacted = redactForModel(cleanText);
  const prompt = buildPrompt(redacted, candidates);

  for (const { provider, limiter } of chain) {
    if (!limiter.check().allowed) continue;

    for (let attempt = 1; attempt <= 2; attempt++) {
      limiter.recordAttempt();
      let raw: unknown;
      try {
        raw = await provider.call(prompt, timeoutMs);
      } catch (err) {
        llmDiagnostics.push(describeLlmError(err));
        recordProviderFailure(limiter, err);
        break; // a network/timeout failure moves on to the next provider, not a same-provider retry
      }

      const validated = validateModelOutput(raw, candidates, cleanText);
      if (validated.ok) {
        limiter.recordSuccess();
        await cache.set(key, validated.value);
        return { output: validated.value, providerUsed: provider.name, cacheHit: false };
      }
      if (attempt === 2) {
        llmDiagnostics.push(`${provider.name}: reply did not match the reading schema`);
        limiter.recordFailure(); // invalid schema even after the one retry: treat as a provider failure
      }
    }
  }

  return { output: null, providerUsed: null, cacheHit: false }; // rules-only fallback (8.4)
}
