import { parseAmountCandidates, resolveRelative, type AmountCandidate } from "../amounts/parse.js";
import { runDetectors, type DetectorSignal } from "../detect/lexicons.js";
import type { Reading, Signal, PricingStructure } from "../policy/types.js";
import type { SourceKind } from "../mail/classify.js";
import { deliverableCountChanged } from "../detect/deliverables.js";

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
// Broader ways of saying no. Only trusted when the message has no amount in it: "can't do it for 8000, need 10000" is a counter, not a decline.
const DECLINE_BROAD = /\b(no,? thank(?:s| you)|unable to|not able to|pass on (?:it|that)|i'?ll pass|i will pass|going to pass|have to pass|must pass|can'?t do (?:it|that)|cannot do (?:it|that|this)|can'?t make it|not this time|maybe next time|some other time|not for me|not possible for me|not available for this|nahi kar (?:sak|pa)\w*|interested nahi|not taking (?:this|it) up)\b/i;
const DECLINE_PASS = /(?:^|[.!?]\s+)pass[.!,]?(?:\s|$)/i;

// A lone number that equals our offer only means "yes" when nothing around it pushes back.
// HARD: refusal / "too low" / haggling. Blocks a yes even when the message also says yes ("Yes, but 8000 is too low").
const HARD_DISSENT = /\b(too (?:low|little|less|small|cheap)|(?:quite|bit|bit too|rather|very|really|pretty) low|seems? (?:low|less|little)|not (?:enough|ok|okay|fine|good|great|possible|acceptable|worth|interested|for)|can'?t|cannot|won'?t|wouldn'?t|don'?t|doesn'?t|didn'?t|isn'?t|aren'?t|wasn'?t|nope|no|nahi|negotiable|negotiate|bargain|haggle|higher|more than|raise|increase|bump|rather not|prefer not|disappoint\w*|hm+|lol|low|lower|cheap|assistant|manager|agency|agent|behalf|deal with (?:it|that|this)|deal is off|deal.?breaker|no deal|already (?:accepted|signed|agreed|booked|taken|committed)|(?:another|other) (?:offer|brand|campaign|collab)|off for me|not happening)\b/i;
// SOFT: hedges and questions. They block a bare number, but not an explicit "yes".
const QUESTION_WORDS = /\b(who|what|why|how|where|which|whose|when|when's|what's|how's)\b/i;
const SOFT_HEDGE = /\b(but|however|unless|only|minimum|at least|atleast|if|is it|is that|is this|are you|can you|could you|would you|will you|do you|best you|final|last|firm|fixed|sure\?|really|actually|though|although|wait)\b/i;
// With no explicit "yes", a sentence around the number must at least sound positive. Bare numbers ("8000", "₹8000 ✅") are fine.
const POSITIVE_CUE = /\b(ok|okay|fine|great|good|sure|perfect|happy|glad|works?|sounds|cool|nice|love|excited|proceed|go ahead|let'?s do it|alright|all right|confirm\w*|agreed?)\b/i;
const NEUTRAL_FILLER = new Set(["rs", "inr", "rupees", "rupee", "only", "k", "thanks", "thank", "you", "ok", "the", "a", "for", "at", "is", "it"]);

// The words a plain "yes" message is made of. A confirmation is only trusted when the message is almost entirely
// these (plus at most one other word and a name or two): anything else ("I already accepted another offer",
// "yes send me details first", "deal is off") is a person saying something we have not understood, so we ask.
const AFFIRM_OK = new Set((
  "yes yep yeah yup yea ya yess yesss sure ok okay k kk alright all right fine great good perfect cool nice lovely wonderful awesome amazing fantastic super " +
  "done deal agreed agree accept accepted confirm confirmed confirming happy glad delighted pleased excited thrilled keen ready willing in on board count me you " +
  "i i'm im i'd i'll i've am we we're we'll are is it its it's that's thats this that the a an to go ahead proceed with for at as of and or so very much really " +
  "totally absolutely definitely certainly sir madam mam ma'am team hi hello hey dear thanks thank thankyou thx please pls kindly regards best cheers warmly sincerely " +
  "works work working sounds sound looks look like love would be do let's lets us offer fee rate price amount rupees rupee rs inr only reel reels post video " +
  "collab collaboration campaign glowleaf looking forward haan han ji hai theek thik pakka bilkul chalega chalo kar karo karenge karungi karunga dijiye ho jayega mein me main bhi aap aapka " +
  "noted ofcourse course exactly right yes! k"
).split(/\s+/));

// Words that turn an extra sentence into a request, a hedge or a promise to come back: such a sentence is not "just information".
const REQUEST_RE = /\b(can|could|may|shall|would|should|will|won't|let|please|pls|kindly|also|instead|plus|extra|free|need|want|require|send|share|bring|check|review|revert|think|consider|discuss|later|tomorrow|soon|but|however|unless|if|before|first|after|call|talk|ask)\b/i;

function onlyAffirmationWords(sentence: string, amountRaw?: string): boolean {
  let t = sentence.replace(/\u2019/g, "'").replace(/\bsent from my [a-z]+(?: [a-z]+)?\b/gi, " ");
  if (amountRaw) t = t.replace(amountRaw, " ");
  t = t.replace(/https?:\/\/\S+|\S+@\S+|@\w+/g, " ");
  const tokens = t.match(/[A-Za-z\u0900-\u097F]+(?:'[A-Za-z]+)?/g) ?? [];
  let names = 3;
  let unknown = 0;
  for (const tok of tokens) {
    if (AFFIRM_OK.has(tok.toLowerCase())) continue;
    if (/^[A-Z][a-z]+(?:'s)?$/.test(tok) && names-- > 0) continue; // a name ("Thanks, Riya")
    if (++unknown > 1) return false;
  }
  return true;
}

/**
 * Is this message a yes and nothing more? At least one sentence must be a plain affirmation, and every other
 * sentence must be short, harmless information ("Media kit attached.") with no question, request, hedge or
 * promise to come back. Anything else is someone saying something we have not understood, so we ask.
 */
function isPlainAffirmation(text: string, amountRaw?: string): boolean {
  const sentences = text.split(/(?<=[.!?])\s+|\n+/).map((x) => x.trim()).filter(Boolean);
  let affirming = 0;
  for (const sentence of sentences) {
    if (onlyAffirmationWords(sentence, amountRaw)) {
      affirming++;
      continue;
    }
    const words = sentence.split(/\s+/).length;
    if (words <= 8 && !/\?/.test(sentence) && !REQUEST_RE.test(sentence)) continue; // harmless information
    return false;
  }
  return affirming >= 1;
}

function leftoverWords(text: string, amountText: string): string[] {
  return text
    .replace(amountText, " ")
    .toLowerCase()
    .split(/[^a-z\u0900-\u097f']+/)
    .filter((w) => w.length > 0 && !NEUTRAL_FILLER.has(w));
}
const QUESTION_RE = /\?/;
const FEE_QUESTION_RE = /\b(fees?|prices?|pay|rates?|amounts?)\b/i;
const DELIVERABLE_QUESTION_RE = /\b(deliverables?|posts?|reels?|stor(?:y|ies)|videos?|content|how many)\b/i;
const DEADLINE_QUESTION_RE = /\b(deadlines?|when|dates?|due|timeline)\b/i;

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
  /** What the invitation offers ("1 reel + 2 stories"): a creator naming more than this has countered on the deliverables. */
  deliverables?: string;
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
  if (deliverableCountChanged(cleanText, params.deliverables) && !uncoveredTopics.includes("DELIVERABLE_CHANGE")) uncoveredTopics.push("DELIVERABLE_CHANGE");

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

  const declines = DECLINE_WORDS.test(cleanText) || (candidates.length === 0 && (DECLINE_BROAD.test(cleanText) || DECLINE_PASS.test(cleanText)));
  if (feeStance === "NO_FEE_POSITION" && declines) feeStance = "DECLINES";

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
    // Also what the model saw as a counter or a no, even if no figure came of it ("I'd want double that").
    disturbsAgreement:
      candidates.length > 0 ||
      model?.feeStance === "PROPOSES_FEE" ||
      model?.feeStance === "DECLINES" ||
      HARD_DISSENT.test(cleanText.replace(/\bno (problem|worries|issue|issues|doubt|hesitation)\b/gi, " ")),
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

  // Words that mean "no" or "that's too low" are never an acceptance, even next to the offered amount or a "yes".
  const withoutPoliteNo = cleanText.replace(/\bno (problem|worries|issue|issues|doubt|hesitation)\b/gi, " ");
  const dissent = HARD_DISSENT.test(withoutPoliteNo);
  const sayYes = ACCEPTANCE_WORDS.test(cleanText);

  if (candidates.length === 1 && candidates[0].flags.length === 0) {
    const value = resolveRelative(candidates[0], offerOnTable);
    if (value === offerOnTable && short) {
      const bare = leftoverWords(cleanText, candidates[0].rawText).length <= 1;
      const plain = !dissent && !QUESTION_WORDS.test(cleanText) && isPlainAffirmation(cleanText, candidates[0].rawText);
      const agrees = plain && (sayYes || (!QUESTION_RE.test(cleanText) && !SOFT_HEDGE.test(cleanText) && (bare || POSITIVE_CUE.test(cleanText))));
      if (agrees) return { feeStance: "AGREES_TO_OFFER", resolvedAmount: value };
      return { feeStance: "NO_FEE_POSITION", resolvedAmount: null, unclearKind: "sentiment_only" };
    }
    if (value !== null && short) {
      if (/\b(too (?:low|little|less|small)|not enough|not for|rather not|prefer not|nope|lol|hm+)\b/i.test(cleanText)) {
        return { feeStance: "NO_FEE_POSITION", resolvedAmount: null, unclearKind: "sentiment_only" };
      }
      return { feeStance: "PROPOSES_FEE", resolvedAmount: value };
    }
  }
  if (candidates.length === 0 && sayYes && short && !dissent && !QUESTION_WORDS.test(cleanText) && isPlainAffirmation(cleanText)) {
    return { feeStance: "AGREES_TO_OFFER", resolvedAmount: null };
  }
  return { feeStance: "NO_FEE_POSITION", resolvedAmount: null, unclearKind: candidates.length > 1 ? "several_candidates" : "sentiment_only" };
}
