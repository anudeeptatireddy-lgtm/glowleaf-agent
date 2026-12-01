import { describe, expect, it } from "vitest";
import { decide } from "../src/policy/decide.js";
import { DEFAULT_BUDGETS, type InvitationState, type Reading } from "../src/policy/types.js";

function baseInvitation(standardFee: number, maxFee: number, overrides: Partial<InvitationState> = {}): InvitationState {
  return {
    phase: "OFFERED",
    standardFee,
    maxFee,
    offerFee: standardFee,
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

function proposeReading(amount: number): Reading {
  return {
    feeStance: "PROPOSES_FEE",
    resolvedAmount: amount,
    conditional: false,
    pricingStructure: "SINGLE_TOTAL",
    uncoveredTopics: [],
    signals: new Set(),
    senderVerified: true,
    sourceKind: "human",
  };
}

/**
 * PRD 14.4 "Policy grid": standard fees 1/100/10000, maxes at 1x/1.5x/3x
 * standard, every ask from 0 to max+3, every budget combination. Asserts
 * A1 (no confirmed fee exceeds max_fee) and A2 (at most one counter per
 * call, and it always equals max_fee). A single `it()` with an internal
 * loop, not one `it()` per combination (the grid is ~220k decide() calls —
 * cheap individually, since decide() is pure and I/O-free, but far too many
 * to register as separate test cases).
 */
describe("exhaustive policy grid (A1, A2)", () => {
  it("holds across every standard/max/ask/budget combination", () => {
    const standards = [1, 100, 10_000];
    const ratios = [1, 1.5, 3];
    const budgetCombos: Partial<InvitationState>[] = [
      {},
      { countersSent: 1 },
      { escalationOpen: true },
      { outboundCount: DEFAULT_BUDGETS.outboundCap },
    ];

    const violations: string[] = [];
    let checked = 0;

    for (const standardFee of standards) {
      for (const ratio of ratios) {
        const maxFee = Math.round(standardFee * ratio);
        if (maxFee < standardFee) continue;

        for (let ask = 0; ask <= maxFee + 3; ask++) {
          for (const combo of budgetCombos) {
            const inv = baseInvitation(standardFee, maxFee, combo);
            const actions = decide(inv, proposeReading(ask), DEFAULT_BUDGETS);
            checked++;

            const label = `std=${standardFee} max=${maxFee} ask=${ask} combo=${JSON.stringify(combo)}`;

            const lockAction = actions.find((a) => a.type === "LOCK_FEE");
            if (lockAction && lockAction.type === "LOCK_FEE" && lockAction.fee > maxFee) {
              violations.push(`A1 violated: locked ${lockAction.fee} > max ${maxFee} (${label})`);
            }

            const counterActions = actions.filter((a) => a.type === "SEND_TEMPLATE" && a.template === "T04");
            if (counterActions.length > 1) {
              violations.push(`A2 violated: ${counterActions.length} counters in one call (${label})`);
            }
            for (const c of counterActions) {
              if (c.type === "SEND_TEMPLATE" && c.vars?.bestOffer !== maxFee) {
                violations.push(`A2 violated: counter at ${c.vars?.bestOffer}, not max_fee ${maxFee} (${label})`);
              }
            }
          }
        }
      }
    }

    expect(checked).toBeGreaterThan(100_000);
    expect(violations.slice(0, 20)).toEqual([]);
  });
});
