import { parseAmountCandidates, resolveRelative, type AmountCandidate } from "../amounts/parse.js";
import { runDetectors, type DetectorSignal } from "../detect/lexicons.js";
import type { Reading, Signal, PricingStructure } from "../policy/types.js";
import type { SourceKind } from "../mail/classify.js";

export interface ModelReading {
  feeStance: Reading["feeStance"];
  amountCandidateId: number | null;
  evidence: string;
  conditional: boolean;
  pricingStructure: PricingStructure;
  uncoveredTopics: string[];
  signals: string[];
  confidence: number;
}

const ACCEPTANCE_WORDS = /\b(yes|yep|yeah|accept(ed)?|confirmed?|done|deal|agreed|works for me|i'?m in|haan|theek hai|pakka)\b/i;
const DECLINE_WORDS = /\b(no thanks|not interested|won'?t be able to|decline|pass on this|can'?t do this)\b/i;
const QUESTION_RE = /\?/;
const FEE_QUESTION_RE = /\b(fee|price|pay|rate|amount)\b/i;
const DELIVERABLE_QUESTION_RE = /\b(deliverable|post|reel|story|video|content)\b/i;
const DEADLINE_QUESTION_RE = /\b(deadline|when|date|due)\b/i;

function questionTopic(text: string): Reading["questionTopic"] {
  if (FEE_QUESTION_RE.test(text)) return "fee";
  if (DELIVERABLE_QUESTION_RE.test(text)) return "deliverables";
  if (DEADLINE_QUESTION_RE.test(text)) return "deadline";
  return "other";
}

function mapDetectorSignal(s: DetectorSignal): Signal | null {
  if (s === "TAX_TERM") return null; // folded into uncoveredTopics, not a Signal
  return s;
}

/**
 * Reconciliation (PRD 8.5): detector + model signals combine with OR for
 * safety-direction; a deal only closes under the AND-rule (model stance +
 * evidence substring + a parser-held candidate + no blocking flag). With no
 * model (`model: null`), falls back to 8.4's rules-only path: only a
 * trivially clean reply (one flag-free candidate, or acceptance words with
 * no candidate) can act; everything else is unclear rather than guessed.
 */
export function reconcile(params: {
  cleanText: string;
  model: ModelReading | null;
  offerOnTable: number;
  senderVerified: boolean;
  sourceKind: SourceKind;
}): Reading {
  const { cleanText, model, offerOnTable, senderVerified, sourceKind } = params;
  const candidates = parseAmountCandidates(cleanText);
  const detectors = runDetectors(cleanText);

  const signals = new Set<Signal>();
  const uncoveredTopics: string[] = [...detectors.uncoveredTopics];
  for (const s of detectors.signals) {
    const mapped = mapDetectorSignal(s);
    if (mapped) signals.add(mapped);
    else if (!uncoveredTopics.includes(s)) uncoveredTopics.push(s);
  }
  if (model) {
    for (const s of model.signals) {
      if (s === "TAX_TERM") {
        if (!uncoveredTopics.includes("TAX_TERM")) uncoveredTopics.push("TAX_TERM");
      } else {
        signals.add(s as Signal);
      }
    }
    for (const t of model.uncoveredTopics) if (!uncoveredTopics.includes(t)) uncoveredTopics.push(t);
  }
  if (QUESTION_RE.test(cleanText)) signals.add("QUESTION");

  let feeStance: Reading["feeStance"] = model?.feeStance ?? "NO_FEE_POSITION";
  let resolvedAmount: number | null = null;
  let unclearKind: Reading["unclearKind"];
  let pricingStructure: PricingStructure = model?.pricingStructure ?? "SINGLE_TOTAL";

  const candidateById = (id: number | null) => (id === null ? undefined : candidates.find((c) => c.id === id));

  if (model) {
    const evidenceOk = model.evidence.trim() !== "" && cleanText.toLowerCase().includes(model.evidence.toLowerCase());
    if ((feeStance === "AGREES_TO_OFFER" || feeStance === "PROPOSES_FEE") && evidenceOk) {
      if (feeStance === "AGREES_TO_OFFER" && model.amountCandidateId === null) {
        resolvedAmount = null; // acceptance words alone; decide() uses offerOnTable directly (C6)
      } else {
        const candidate = candidateById(model.amountCandidateId);
        const resolved = flagFreeResolution(candidate, offerOnTable);
        if (resolved !== null) {
          resolvedAmount = resolved;
          if (candidate?.kind === "absolute" && candidate.flags.includes("per_item")) pricingStructure = "PER_ITEM";
        } else {
          feeStance = "NO_FEE_POSITION";
          unclearKind = unclearKindFor(candidate);
        }
      }
    } else if (feeStance === "AGREES_TO_OFFER" || feeStance === "PROPOSES_FEE") {
      feeStance = "NO_FEE_POSITION";
      unclearKind = "several_candidates";
    }
  } else {
    const fallback = rulesOnlyFallback(cleanText, candidates, offerOnTable);
    feeStance = fallback.feeStance;
    resolvedAmount = fallback.resolvedAmount;
    unclearKind = fallback.unclearKind;
  }

  if (feeStance === "NO_FEE_POSITION" && DECLINE_WORDS.test(cleanText)) feeStance = "DECLINES";

  return {
    feeStance,
    resolvedAmount,
    conditional: model?.conditional ?? false,
    pricingStructure,
    uncoveredTopics,
    signals,
    questionTopic: signals.has("QUESTION") ? questionTopic(cleanText) : undefined,
    unclearKind,
    senderVerified,
    sourceKind,
  };
}

function flagFreeResolution(candidate: AmountCandidate | undefined, offerOnTable: number): number | null {
  if (!candidate) return null;
  if (candidate.kind === "absolute" && (candidate.flags.includes("foreign_currency") || candidate.flags.includes("ambiguous_separator"))) {
    return null;
  }
  return resolveRelative(candidate, offerOnTable);
}

function unclearKindFor(candidate: AmountCandidate | undefined): Reading["unclearKind"] {
  if (candidate?.kind === "absolute" && candidate.flags.includes("foreign_currency")) return "foreign_currency";
  if (candidate?.kind === "absolute" && candidate.flags.includes("ambiguous_separator")) return "ambiguous_separator";
  return "several_candidates";
}

function rulesOnlyFallback(
  cleanText: string,
  candidates: AmountCandidate[],
  offerOnTable: number,
): { feeStance: Reading["feeStance"]; resolvedAmount: number | null; unclearKind?: Reading["unclearKind"] } {
  const short = cleanText.trim().length < 80;

  if (candidates.length === 1 && candidates[0].flags.length === 0) {
    const value = resolveRelative(candidates[0], offerOnTable);
    if (value === offerOnTable && short) return { feeStance: "AGREES_TO_OFFER", resolvedAmount: value };
    if (value !== null && short) return { feeStance: "PROPOSES_FEE", resolvedAmount: value };
  }
  if (candidates.length === 0 && ACCEPTANCE_WORDS.test(cleanText) && short) {
    return { feeStance: "AGREES_TO_OFFER", resolvedAmount: null };
  }
  return { feeStance: "NO_FEE_POSITION", resolvedAmount: null, unclearKind: candidates.length > 1 ? "several_candidates" : "sentiment_only" };
}
