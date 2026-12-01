import { describe, expect, it } from "vitest";
import { decide } from "../src/policy/decide.js";
import { DEFAULT_BUDGETS, type InvitationState, type Reading } from "../src/policy/types.js";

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

describe("security review fixes", () => {
  it("an unverified sender's hostile message escalates instead of closing the real invitation", () => {
    const actions = decide(inv(), reading({ senderVerified: false, signals: new Set(["HOSTILE"]) }), DEFAULT_BUDGETS);
    expect(actions).toEqual([{ type: "OPEN_ESCALATION", reason: "UNVERIFIED_SENDER", urgent: false }]);
  });

  it("an unverified sender's claimed safety threat escalates as UNVERIFIED_SENDER, not SAFETY", () => {
    const actions = decide(inv(), reading({ senderVerified: false, signals: new Set(["LEGAL_THREAT"]) }), DEFAULT_BUDGETS);
    expect(actions).toEqual([{ type: "OPEN_ESCALATION", reason: "UNVERIFIED_SENDER", urgent: false }]);
  });

  it("an unverified sender's opt-out still suppresses (8.1: opt-outs apply regardless of verification)", () => {
    const actions = decide(inv(), reading({ senderVerified: false, signals: new Set(["OPT_OUT"]) }), DEFAULT_BUDGETS);
    expect(actions.some((a) => a.type === "SUPPRESS")).toBe(true);
  });

  it("an auto-reply/bounce never locks a fee, even if fee stance was somehow set", () => {
    const bounce = decide(
      inv(),
      reading({ sourceKind: "bounce", feeStance: "AGREES_TO_OFFER", resolvedAmount: 10_000 }),
      DEFAULT_BUDGETS,
    );
    expect(bounce.some((a) => a.type === "LOCK_FEE")).toBe(false);
    expect(bounce).toContainEqual({ type: "OPEN_ESCALATION", reason: "ROSTER_FAULT", urgent: false });

    const autoReply = decide(
      inv(),
      reading({ sourceKind: "auto", feeStance: "PROPOSES_FEE", resolvedAmount: 20_000 }),
      DEFAULT_BUDGETS,
    );
    expect(autoReply).toEqual([{ type: "RECORD_ONLY" }]);
  });
});
