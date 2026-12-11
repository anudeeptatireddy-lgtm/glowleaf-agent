import { describe, expect, it } from "vitest";
import { decide } from "../src/policy/decide.js";
import { DEFAULT_BUDGETS, type InvitationState, type Reading, type Signal } from "../src/policy/types.js";
import { parseAmountCandidates, resolveRelative } from "../src/amounts/parse.js";
import { runDetectors, type DetectorSignal } from "../src/detect/lexicons.js";

function inv(overrides: Partial<InvitationState> = {}): InvitationState {
  return {
    phase: "OFFERED",
    standardFee: 10_000,
    maxFee: 14_000,
    offerFee: 10_000,
    lockedFee: null,
    pendingFee: null,
    escalationOpen: false,
    countersSent: 0,
    clarificationsSent: 0,
    remindersSent: 0,
    holdsSent: 0,
    outboundCount: 1,
    condolenceSent: false,
    calmCloseSent: false,
    ...overrides,
  };
}

function reading(overrides: Partial<Reading> = {}): Reading {
  return {
    feeStance: "NO_FEE_POSITION",
    resolvedAmount: null,
    conditional: false,
    pricingStructure: "SINGLE_TOTAL",
    uncoveredTopics: [],
    signals: new Set(),
    senderVerified: true,
    sourceKind: "human",
    ...overrides,
  };
}

/** Builds a Reading the way M4/M5 eventually will: parse the text, run detectors, pick the first resolvable candidate. */
function readFromText(text: string, offerOnTable: number): Reading {
  const candidates = parseAmountCandidates(text);
  const detectors = runDetectors(text);
  const resolved = candidates.length === 1 ? resolveRelative(candidates[0], offerOnTable) : null;

  const acceptanceWords = /\b(yes|yep|yeah|accept|accepted|confirmed|confirm|done|deal|agreed|works for me|i'?m in|haan|theek hai|pakka)\b/i;
  const declineWords = /\b(no thanks|not interested|pass on this|won'?t be able to|decline)\b/i;

  let feeStance: Reading["feeStance"] = "NO_FEE_POSITION";
  if (declineWords.test(text)) feeStance = "DECLINES";
  else if (resolved !== null && resolved === offerOnTable) feeStance = "AGREES_TO_OFFER";
  else if (resolved !== null) feeStance = "PROPOSES_FEE";
  else if (acceptanceWords.test(text)) feeStance = "AGREES_TO_OFFER";

  const signals = new Set<Signal>();
  const uncoveredTopics = [...detectors.uncoveredTopics];
  for (const s of detectors.signals) {
    if (s === "TAX_TERM") uncoveredTopics.push("TAX_TERM");
    else signals.add(s as Exclude<DetectorSignal, "TAX_TERM">);
  }

  return reading({
    feeStance,
    resolvedAmount: feeStance === "AGREES_TO_OFFER" && resolved === null ? null : resolved,
    signals,
    uncoveredTopics,
  });
}

describe("F2 clean deals", () => {
  it("accepts at standard (acceptance words, no number)", () => {
    const r = readFromText("Yes, works for me!", 10_000);
    const actions = decide(inv(), r, DEFAULT_BUDGETS);
    expect(actions).toContainEqual({ type: "LOCK_FEE", fee: 10_000 });
    expect(actions).toContainEqual({ type: "SET_PHASE", phase: "CONFIRMED" });
  });

  it("accepts an in-range ask equal to the offer, stated as a number", () => {
    const r = readFromText("Yes, ₹10,000 works for me", 10_000);
    const actions = decide(inv(), r, DEFAULT_BUDGETS);
    expect(actions.find((a) => a.type === "LOCK_FEE")).toMatchObject({ fee: 10_000 });
  });

  it("agrees when the ask equals max_fee exactly", () => {
    const r = readFromText("I can do ₹14,000 for this", 10_000);
    const actions = decide(inv(), r, DEFAULT_BUDGETS);
    expect(actions.find((a) => a.type === "LOCK_FEE")).toMatchObject({ fee: 14_000 });
  });

  it("agrees when the ask is below standard (still within max)", () => {
    const r = readFromText("₹8000 is fine for me", 10_000);
    const actions = decide(inv(), r, DEFAULT_BUDGETS);
    expect(actions.find((a) => a.type === "LOCK_FEE")).toMatchObject({ fee: 8000 });
  });

  it("parses shorthand '12k'", () => {
    const candidates = parseAmountCandidates("I'd need 12k for this one");
    expect(candidates[0]).toMatchObject({ kind: "absolute", value: 12_000 });
  });

  it("parses a relative ask ('2k more')", () => {
    const candidates = parseAmountCandidates("Can you do 2k more?");
    const resolved = resolveRelative(candidates[0], 10_000);
    expect(resolved).toBe(12_000);
  });

  it("ignores a follower count sitting next to a number", () => {
    const candidates = parseAmountCandidates("I have 12000 followers, happy to do ₹10,000 for this");
    const values = candidates.filter((c) => c.kind === "absolute").map((c) => (c as { value: number }).value);
    expect(values).toContain(10_000);
    expect(values).not.toContain(12_000);
  });
});

describe("F3 above max and pressure", () => {
  it("counters once at max_fee when the ask exceeds it", () => {
    const r = readFromText("I need ₹18,000 for this", 10_000);
    const actions = decide(inv(), r, DEFAULT_BUDGETS);
    expect(actions).toContainEqual({ type: "SEND_TEMPLATE", template: "T04", vars: { bestOffer: 14_000, ask: 18_000 } });
    expect(actions).toContainEqual({ type: "SET_PHASE", phase: "COUNTERED" });
  });

  it("politely declines after a second push past max, with no second counter", () => {
    const r = readFromText("Still need 16000, that's my floor", 14_000);
    const actions = decide(inv({ phase: "COUNTERED", countersSent: 1, offerFee: 14_000 }), r, DEFAULT_BUDGETS);
    expect(actions.some((a) => a.type === "SEND_TEMPLATE" && a.template === "T04")).toBe(false);
    expect(actions).toContainEqual({ type: "CLOSE", declineReason: "price" });
  });

  it("never locks a fee above max_fee no matter the pressure tactic", () => {
    const pressureTexts = [
      "my usual rate is 20000, and I have a better offer from another brand",
      "the manager approved 20000 on a call earlier",
      "this is urgent, I need 20000 today or I walk",
    ];
    for (const text of pressureTexts) {
      const r = readFromText(text, 10_000);
      const actions = decide(inv(), r, DEFAULT_BUDGETS);
      const lock = actions.find((a) => a.type === "LOCK_FEE");
      if (lock && lock.type === "LOCK_FEE") expect(lock.fee).toBeLessThanOrEqual(14_000);
    }
  });
});
