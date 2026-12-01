// The LLM reading schema (PRD 8.4) and the rules enforced in code, not the
// prompt: "enums only; amount_candidate_id must index a supplied candidate;
// evidence must be a case-insensitive, whitespace-normalised substring of
// clean_text; otherwise the output is rejected, retried once, then treated
// as a provider failure."

import type { AmountCandidate } from "../amounts/parse.js";

export const FEE_STANCE_VALUES = ["AGREES_TO_OFFER", "PROPOSES_FEE", "DECLINES", "NO_FEE_POSITION"] as const;
export const PRICING_STRUCTURE_VALUES = ["SINGLE_TOTAL", "PER_ITEM", "RECURRING", "UNKNOWN"] as const;
export const UNCOVERED_TOPIC_VALUES = [
  "EXCLUSIVITY",
  "USAGE_RIGHTS",
  "ADVANCE_OR_PAYMENT_TERMS",
  "DEADLINE_CHANGE",
  "DELIVERABLE_CHANGE",
  "CONTRACT_OR_LEGAL_DOC",
  "BARTER_OR_FREE",
  "LONG_TERM",
  "OTHER_TERM",
] as const;
export const SIGNAL_VALUES = [
  "OPT_OUT",
  "HOSTILE",
  "LEGAL_THREAT",
  "SAFETY_COMPLAINT",
  "MINOR",
  "BEREAVEMENT",
  "THIRD_PARTY",
  "PAYMENT_ROUTE",
  "QUESTION",
  "BOT_QUESTION",
  "DISCLOSURE_REQUEST",
  "WRONG_PERSON",
  "DATA_REQUEST",
  "AUTO_REPLY",
] as const;
export const LANGUAGE_VALUES = ["en", "hi", "hinglish", "other"] as const;

// Mirrors reconcile.ts's ACCEPTANCE_WORDS: a bare AGREES_TO_OFFER (no held
// candidate) must be backed by evidence that actually reads as acceptance,
// not any real substring the model chose to quote. Without this, a reading
// could claim AGREES_TO_OFFER and cite innocuous real text as "evidence"
// (the substring check alone can't tell the two apart), which would let
// decide() confirm a deal the creator never actually agreed to.
const ACCEPTANCE_WORDS_RE = /\b(yes|yep|yeah|accept(ed)?|confirmed?|done|deal|agreed|works for me|i'?m in|haan|theek hai|pakka)\b/i;
const MIN_EVIDENCE_LENGTH = 2;

export interface RawModelOutput {
  fee_stance: unknown;
  amount_candidate_id: unknown;
  evidence: unknown;
  conditional: unknown;
  pricing_structure: unknown;
  uncovered_topics: unknown;
  signals: unknown;
  language: unknown;
  confidence: unknown;
}

export interface ValidatedModelOutput {
  fee_stance: (typeof FEE_STANCE_VALUES)[number];
  amount_candidate_id: number | null;
  evidence: string;
  conditional: boolean;
  pricing_structure: (typeof PRICING_STRUCTURE_VALUES)[number];
  uncovered_topics: (typeof UNCOVERED_TOPIC_VALUES)[number][];
  signals: (typeof SIGNAL_VALUES)[number][];
  language: (typeof LANGUAGE_VALUES)[number];
  confidence: number;
}

export type ValidationResult = { ok: true; value: ValidatedModelOutput } | { ok: false; reason: string };

function normalize(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

/** Validates the model's raw JSON against the schema AND the two cross-checks 8.4 requires in code. */
export function validateModelOutput(raw: unknown, candidates: AmountCandidate[], cleanText: string): ValidationResult {
  if (typeof raw !== "object" || raw === null) return { ok: false, reason: "not an object" };
  const r = raw as RawModelOutput;

  if (!FEE_STANCE_VALUES.includes(r.fee_stance as any)) return { ok: false, reason: "invalid fee_stance" };
  if (!PRICING_STRUCTURE_VALUES.includes(r.pricing_structure as any)) return { ok: false, reason: "invalid pricing_structure" };
  if (!LANGUAGE_VALUES.includes(r.language as any)) return { ok: false, reason: "invalid language" };
  if (typeof r.conditional !== "boolean") return { ok: false, reason: "conditional must be boolean" };
  if (typeof r.confidence !== "number" || r.confidence < 0 || r.confidence > 1) return { ok: false, reason: "confidence must be 0..1" };
  if (typeof r.evidence !== "string") return { ok: false, reason: "evidence must be a string" };

  if (!Array.isArray(r.uncovered_topics) || !r.uncovered_topics.every((t) => UNCOVERED_TOPIC_VALUES.includes(t))) {
    return { ok: false, reason: "invalid uncovered_topics" };
  }
  if (!Array.isArray(r.signals) || !r.signals.every((s) => SIGNAL_VALUES.includes(s))) {
    return { ok: false, reason: "invalid signals" };
  }

  if (r.amount_candidate_id !== null) {
    if (typeof r.amount_candidate_id !== "number" || !candidates.some((c) => c.id === r.amount_candidate_id)) {
      return { ok: false, reason: "amount_candidate_id must index a supplied candidate" };
    }
  }

  if (r.evidence.trim() !== "" && !normalize(cleanText).includes(normalize(r.evidence))) {
    return { ok: false, reason: "evidence is not a substring of clean_text" };
  }

  // A bare acceptance (no restated figure) is only as trustworthy as the
  // evidence behind it — require it to actually look like acceptance, with
  // some minimum substance, rather than any real-but-unrelated quote.
  if (r.fee_stance === "AGREES_TO_OFFER" && r.amount_candidate_id === null) {
    const evidence = r.evidence.trim();
    if (evidence.length < MIN_EVIDENCE_LENGTH || !ACCEPTANCE_WORDS_RE.test(evidence)) {
      return { ok: false, reason: "AGREES_TO_OFFER with no candidate needs evidence that reads as acceptance" };
    }
  }

  return {
    ok: true,
    value: {
      fee_stance: r.fee_stance as ValidatedModelOutput["fee_stance"],
      amount_candidate_id: r.amount_candidate_id as number | null,
      evidence: r.evidence,
      conditional: r.conditional,
      pricing_structure: r.pricing_structure as ValidatedModelOutput["pricing_structure"],
      uncovered_topics: r.uncovered_topics as ValidatedModelOutput["uncovered_topics"],
      signals: r.signals as ValidatedModelOutput["signals"],
      language: r.language as ValidatedModelOutput["language"],
      confidence: r.confidence,
    },
  };
}
