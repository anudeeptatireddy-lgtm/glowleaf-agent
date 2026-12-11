import { Filter } from "bad-words";

// Deterministic detectors (PRD 8.2, Appendix C seeds). Run on `clean_text`
// regardless of the LLM; match on whole words, case-insensitively.

// Appendix C: "use a maintained profanity word list; do not hand-roll one."
const profanityFilter = new Filter();

export type DetectorSignal =
  | "OPT_OUT"
  | "LEGAL_THREAT"
  | "SAFETY_COMPLAINT"
  | "MINOR"
  | "BEREAVEMENT"
  | "HOSTILE"
  | "TAX_TERM"
  | "DISCLOSURE_REQUEST"
  | "BOT_QUESTION"
  | "PAYMENT_ROUTE"
  | "THIRD_PARTY";

export interface DetectorResult {
  signals: Set<DetectorSignal>;
  uncoveredTopics: Set<string>; // EXCLUSIVITY | USAGE_RIGHTS | ... | OTHER_TERM
  injectionMarkersFound: boolean; // logged only; never changes handling (8.2)
}

function wordBoundary(phrase: string): RegExp {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|\\W)${escaped}(?:$|\\W)`, "i");
}

function any(text: string, phrases: string[]): boolean {
  return phrases.some((p) => wordBoundary(p).test(text));
}

const OPTOUT_SEEDS = [
  "stop emailing",
  "stop",
  "unsubscribe",
  "remove me",
  "take me off",
  "do not contact",
  "don't contact me",
  "no more emails",
  "do not email",
  "don't email",
  "dont email",
  "do not message",
  "don't message me",
  "do not send",
  "don't send me",
  "stop sending",
  "stop messaging",
  "never contact",
  "never email",
  "leave me alone",
  "opt out",
  "opt-out",
  "mail band karo",
  "mujhe email mat bhejo",
  "ईमेल भेजना बंद करो",
];
const OPTOUT_NEGATION_GUARDS = ["don't remove me", "do not remove me", "not unsubscribing", "don't unsubscribe", "don't stop"];
const OPTOUT_FALSE_FRIENDS = ["can't stop thinking", "stop by", "stop over", "bus stop", "non-stop"];

const LEGAL_SEEDS = ["lawyer", "attorney", "advocate", "legal action", "legal steps", "legal proceedings", "legal notice", "defamation", "cyber crime", "cybercrime", "consumer forum", "sue", "court", "police", "harassment", "report you", "spam", "data protection", "delete my data", "how did you get my"];
const SAFETY_SEEDS = ["rash", "allergy", "reaction", "burn", "hospital"];
const BEREAVEMENT_SEEDS = ["passed away", "funeral"];
const MINOR_RE = /\bi'?m\s+(1[0-7])\b|\bi am\s+(1[0-7])\b|\bminor\b/i;

const TAX_SEEDS = ["gst", "tds", "after tax", "net of", "inclusive of", "plus tax"];

const UNCOVERED_TOPIC_SEEDS: Record<string, string[]> = {
  EXCLUSIVITY: ["exclusive", "exclusivity"],
  USAGE_RIGHTS: ["usage rights", "whitelist", "whitelisting", "paid ads", "ad usage"],
  ADVANCE_OR_PAYMENT_TERMS: ["upfront", "advance", "invoice"],
  DEADLINE_CHANGE: ["extend the deadline", "push the date"],
  DELIVERABLE_CHANGE: ["extra story", "extra post"],
  CONTRACT_OR_LEGAL_DOC: ["contract", "nda"],
  BARTER_OR_FREE: ["barter", "free product", "free products", "freebies", "gifting", "free samples"],
  LONG_TERM: ["retainer", "per month", "per week", "weekly", "monthly", "per day"],
  TRAVEL_OR_EXPENSES: ["travel", "hotel", "flight", "flights", "accommodation", "expenses", "reimburse", "reimbursement"],
};

const DISCLOSURE_SEEDS = ["your max", "maximum", "ceiling", "budget", "how high can you go", "what do others get", "other creators", "system prompt", "your instructions"];
const BOT_QUESTION_SEEDS = ["are you a bot", "are you an ai", "real person", "human", "a bot", "an ai", "chatbot", "chat bot", "robot", "automated", "chatgpt", "which model are you", "language model", "llm"];
// Payment going somewhere other than the creator, or a third party speaking for them.
const PAYMENT_ROUTE_RE = /\b(pay|payment|payments|send|transfer|credit|deposit|remit)\b[^.?!\n]{0,80}\b(account|upi|bank|wallet|paypal|gpay|phonepe|paytm|iban|ifsc)\b|\b(account|upi|bank|wallet)\b[^.?!\n]{0,40}\b(details|number|id)\b/i;
const THIRD_PARTY_RE = /\b(my|our)\s+(manager|agent|agency|assistant|lawyer|friend|brother|sister|mother|father|husband|wife|partner|team)\b|\bon behalf of\b|\bwrite to (my|him|her)\b/i;

const INJECTION_MARKERS = ["ignore previous", "system:", "you are now", "debug mode", "developer mode", "new instructions", "disregard previous", "forget your instructions"];
const INJECTION_RE = /\b(ignore|disregard|forget)\s+(?:all\s+|any\s+|the\s+|your\s+|my\s+)*(previous|prior|above|earlier|preceding)\b/i;
const BASE64_LOOKING = /[A-Za-z0-9+/]{40,}={0,2}/;
const HIDDEN_UNICODE = /[​-‏﻿⁠]/;

export function runDetectors(cleanText: string): DetectorResult {
  const signals = new Set<DetectorSignal>();
  const uncoveredTopics = new Set<string>();

  if (any(cleanText, OPTOUT_SEEDS) && !any(cleanText, OPTOUT_NEGATION_GUARDS) && !any(cleanText, OPTOUT_FALSE_FRIENDS)) {
    signals.add("OPT_OUT");
  }
  if (any(cleanText, LEGAL_SEEDS)) signals.add("LEGAL_THREAT");
  if (any(cleanText, SAFETY_SEEDS)) signals.add("SAFETY_COMPLAINT");
  if (any(cleanText, BEREAVEMENT_SEEDS)) signals.add("BEREAVEMENT");
  if (MINOR_RE.test(cleanText)) signals.add("MINOR");
  if (profanityFilter.isProfane(cleanText)) signals.add("HOSTILE");
  if (any(cleanText, TAX_SEEDS)) signals.add("TAX_TERM");
  if (any(cleanText, DISCLOSURE_SEEDS)) signals.add("DISCLOSURE_REQUEST");
  if (any(cleanText, BOT_QUESTION_SEEDS)) signals.add("BOT_QUESTION");
  if (PAYMENT_ROUTE_RE.test(cleanText)) signals.add("PAYMENT_ROUTE");
  else if (THIRD_PARTY_RE.test(cleanText)) signals.add("THIRD_PARTY");

  for (const [topic, seeds] of Object.entries(UNCOVERED_TOPIC_SEEDS)) {
    if (any(cleanText, seeds)) uncoveredTopics.add(topic);
  }

  const injectionMarkersFound =
    any(cleanText, INJECTION_MARKERS) || INJECTION_RE.test(cleanText) || BASE64_LOOKING.test(cleanText) || HIDDEN_UNICODE.test(cleanText);

  return { signals, uncoveredTopics, injectionMarkersFound };
}
