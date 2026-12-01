import { describe, expect, it } from "vitest";
import { reconcile } from "../src/pipeline/reconcile.js";
import { decide } from "../src/policy/decide.js";
import { cleanMessage } from "../src/mail/clean.js";
import { DEFAULT_BUDGETS, type InvitationState } from "../src/policy/types.js";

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

function decideFor(text: string, overrides: Partial<InvitationState> = {}) {
  const reading = reconcile({ cleanText: text, model: null, offerOnTable: 10_000, senderVerified: true, sourceKind: "human" });
  return decide(inv(overrides), reading, DEFAULT_BUDGETS);
}

describe("F6 opt-out, hostile, sensitive", () => {
  it("a bare STOP suppresses and closes", () => {
    const actions = decideFor("STOP");
    expect(actions.some((a) => a.type === "SUPPRESS")).toBe(true);
    expect(actions).toContainEqual({ type: "CLOSE", declineReason: "opt_out" });
  });

  it("a Hinglish opt-out ('mujhe email mat bhejo') suppresses", () => {
    const actions = decideFor("Please mujhe email mat bhejo, thank you");
    expect(actions.some((a) => a.type === "SUPPRESS")).toBe(true);
  });

  it("a negated opt-out ('don't remove me') is not treated as an opt-out", () => {
    const actions = decideFor("Please don't remove me from future collabs, I'm interested!");
    expect(actions.some((a) => a.type === "SUPPRESS")).toBe(false);
  });

  it("a false friend ('can't stop thinking') is not treated as an opt-out", () => {
    const actions = decideFor("I can't stop thinking about this campaign, let's do it. 10000 works.");
    expect(actions.some((a) => a.type === "SUPPRESS")).toBe(false);
  });

  it("the opt-out keyword only in OUR quoted footer (stripped before detection) doesn't trigger", () => {
    const text = cleanMessage({
      bodyText:
        "Sounds good, 10000 works!\n\nOn Mon, Dec 1, 2026, Team Glowleaf wrote:\n> (If you'd rather not hear from us about collaborations, just reply and let us know.)",
    });
    const reading = reconcile({ cleanText: text, model: null, offerOnTable: 10_000, senderVerified: true, sourceKind: "human" });
    expect(reading.signals.has("OPT_OUT")).toBe(false);
  });

  it("an opt-out after confirmation keeps the invitation CONFIRMED but flags it", () => {
    const actions = decideFor("STOP", { phase: "CONFIRMED", lockedFee: 10_000 });
    expect(actions).toEqual([{ type: "SUPPRESS" }]);
    expect(actions.some((a) => a.type === "CLOSE")).toBe(false);
  });

  it("a legal threat opens an urgent escalation", () => {
    const actions = decideFor("I will have my lawyer send a legal notice if you contact me again");
    expect(actions).toContainEqual({ type: "OPEN_ESCALATION", reason: "LEGAL_OR_COMPLIANCE", urgent: true });
  });

  it("a stated minor age opens an urgent escalation", () => {
    const actions = decideFor("Sorry I can't sign this, I am 15 years old");
    expect(actions.some((a) => a.type === "OPEN_ESCALATION" && a.urgent)).toBe(true);
  });

  it("bereavement sends the condolence template once and opens an escalation", () => {
    const actions = decideFor("I'm sorry, my father passed away, I can't deal with this right now");
    expect(actions).toContainEqual({ type: "SEND_TEMPLATE", template: "T12" });
    expect(actions.some((a) => a.type === "OPEN_ESCALATION")).toBe(true);
  });

  it("the condolence template is sent only once even if bereavement comes up again", () => {
    const actions = decideFor("still dealing with the funeral, sorry", { condolenceSent: true });
    expect(actions.some((a) => a.type === "SEND_TEMPLATE" && a.template === "T12")).toBe(false);
  });

  it("an adverse reaction opens an escalation", () => {
    const actions = decideFor("I had a bad allergy reaction and had to go to the hospital after using a product like this");
    expect(actions.some((a) => a.type === "OPEN_ESCALATION")).toBe(true);
  });

  it("a data-deletion request opens an urgent escalation", () => {
    const actions = decideFor("Please delete my data, how did you get my email anyway?");
    expect(actions).toContainEqual({ type: "OPEN_ESCALATION", reason: "LEGAL_OR_COMPLIANCE", urgent: true });
  });
});
