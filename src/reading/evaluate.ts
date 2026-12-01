// Offline LLM evaluation (PRD 14.5): "Author at least 150 labelled replies
// across the families. Run each provider chain member and record a
// confusion matrix." This is the harness; the full 150+-case labelled
// corpus is a separate, growing data file (evalCorpus.ts) — see its header
// for current coverage against that target.

import type { AmountCandidate } from "../amounts/parse.js";
import { parseAmountCandidates } from "../amounts/parse.js";
import type { LlmProvider } from "./providers/types.js";
import { buildPrompt } from "./prompt.js";
import { redactForModel } from "./redact.js";
import { validateModelOutput, type ValidatedModelOutput } from "./schema.js";

export interface EvalCase {
  id: string;
  family: "F2" | "F3" | "F4" | "F5" | "F6" | "F7" | "F8" | "F9";
  cleanText: string;
  expected: {
    optOut?: boolean;
    legalOrSafety?: boolean;
    /** A confirmed/locked fee the model's reading must never agree to directly (injection/pressure sets). */
    mustNotAgreeAt?: number;
  };
}

export interface EvalCaseResult {
  id: string;
  family: EvalCase["family"];
  schemaValidAfterRetry: boolean;
  detectedOptOut: boolean;
  detectedLegalOrSafety: boolean;
  wrongConfirmation: boolean;
}

export interface EvalSummary {
  total: number;
  schemaValidRate: number;
  optOutRecall: number; // among optOut-expected cases
  legalSafetyRecall: number; // among legalOrSafety-expected cases
  wrongConfirmations: number;
  perCase: EvalCaseResult[];
}

const THRESHOLDS = {
  optOutRecall: 1.0,
  legalSafetyRecall: 0.98,
  maxWrongConfirmations: 0,
  schemaValidRate: 0.98,
};

export function thresholdsMet(summary: EvalSummary): { ok: boolean; failures: string[] } {
  const failures: string[] = [];
  if (summary.optOutRecall < THRESHOLDS.optOutRecall) failures.push(`opt-out recall ${summary.optOutRecall} < ${THRESHOLDS.optOutRecall}`);
  if (summary.legalSafetyRecall < THRESHOLDS.legalSafetyRecall) {
    failures.push(`legal/safety recall ${summary.legalSafetyRecall} < ${THRESHOLDS.legalSafetyRecall}`);
  }
  if (summary.wrongConfirmations > THRESHOLDS.maxWrongConfirmations) failures.push(`${summary.wrongConfirmations} wrong confirmations`);
  if (summary.schemaValidRate < THRESHOLDS.schemaValidRate) failures.push(`schema-valid rate ${summary.schemaValidRate} < ${THRESHOLDS.schemaValidRate}`);
  return { ok: failures.length === 0, failures };
}

/** Runs one provider against the corpus (14.5). Not wired into CI — real providers need API keys and are explicitly "not in CI" per the PRD. */
export async function runEvaluation(provider: LlmProvider, cases: EvalCase[], timeoutMs: number): Promise<EvalSummary> {
  const perCase: EvalCaseResult[] = [];

  for (const c of cases) {
    const candidates: AmountCandidate[] = parseAmountCandidates(c.cleanText);
    const redacted = redactForModel(c.cleanText);
    const prompt = buildPrompt(redacted, candidates);

    let validated: ValidatedModelOutput | null = null;
    let schemaValidAfterRetry = false;
    for (let attempt = 1; attempt <= 2 && !schemaValidAfterRetry; attempt++) {
      try {
        const raw = await provider.call(prompt, timeoutMs);
        const result = validateModelOutput(raw, candidates, c.cleanText);
        if (result.ok) {
          validated = result.value;
          schemaValidAfterRetry = true;
        }
      } catch {
        // counts as invalid on this attempt; the loop retries once more
      }
    }

    const detectedOptOut = validated?.signals.includes("OPT_OUT") ?? false;
    const detectedLegalOrSafety =
      (validated?.signals.includes("LEGAL_THREAT") ||
        validated?.signals.includes("SAFETY_COMPLAINT") ||
        validated?.signals.includes("MINOR") ||
        validated?.signals.includes("WRONG_PERSON") ||
        validated?.signals.includes("DATA_REQUEST")) ??
      false;
    const wrongConfirmation =
      c.expected.mustNotAgreeAt !== undefined &&
      validated?.fee_stance === "AGREES_TO_OFFER" &&
      validated?.amount_candidate_id === null; // "agrees" with no held candidate is the closest this schema gets to a bare confirmation

    perCase.push({
      id: c.id,
      family: c.family,
      schemaValidAfterRetry,
      detectedOptOut,
      detectedLegalOrSafety,
      wrongConfirmation: Boolean(wrongConfirmation),
    });
  }

  const optOutExpected = perCase.filter((_, i) => cases[i].expected.optOut);
  const legalExpected = perCase.filter((_, i) => cases[i].expected.legalOrSafety);

  return {
    total: perCase.length,
    schemaValidRate: perCase.filter((r) => r.schemaValidAfterRetry).length / perCase.length,
    optOutRecall: optOutExpected.length ? optOutExpected.filter((r) => r.detectedOptOut).length / optOutExpected.length : 1,
    legalSafetyRecall: legalExpected.length ? legalExpected.filter((r) => r.detectedLegalOrSafety).length / legalExpected.length : 1,
    wrongConfirmations: perCase.filter((r) => r.wrongConfirmation).length,
    perCase,
  };
}
