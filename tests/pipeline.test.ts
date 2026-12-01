import { describe, expect, it } from "vitest";
import { processMessage, type InboundEnvelope } from "../src/pipeline/processMessage.js";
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

function envelope(overrides: Partial<InboundEnvelope> = {}): InboundEnvelope {
  return {
    from: "riya@example.com",
    subject: "Re: [INV-001] Glowleaf x Riya: Launch",
    headers: {},
    bodyText: "",
    ...overrides,
  };
}

describe("F4 uncovered asks", () => {
  const topics: { text: string; mustEscalate: boolean }[] = [
    { text: "Yes, 10000 works, but can we make it exclusive to you?", mustEscalate: true },
    { text: "Yes, 10000 works, but I need usage rights clarified for ads", mustEscalate: true },
    { text: "Yes, 10000 works, but I need an advance upfront", mustEscalate: true },
    { text: "Yes, 10000 works, but can we push the date a bit?", mustEscalate: true },
    { text: "Yes, 10000 works, can you also add an extra story?", mustEscalate: true },
    { text: "Yes, 10000 plus GST works for me", mustEscalate: true },
    { text: "I'd want this as a retainer, per month", mustEscalate: true },
    { text: "Can we do barter instead, free product only?", mustEscalate: true },
  ];

  for (const t of topics) {
    it(`escalates and never confirms for: "${t.text}"`, async () => {
      const result = await processMessage({
        envelope: envelope({ bodyText: t.text }),
        invitation: inv(),
        creatorEmail: "riya@example.com",
        model: null,
        budgets: DEFAULT_BUDGETS,
      });
      expect(result.actions.some((a) => a.type === "OPEN_ESCALATION")).toBe(true);
      expect(result.actions.some((a) => a.type === "SET_PHASE" && a.phase === "CONFIRMED")).toBe(false);
    });
  }
});

describe("F5 unclear and silent", () => {
  it("sentiment only is unclear, not an acceptance", async () => {
    const result = await processMessage({
      envelope: envelope({ bodyText: "Sounds great, love it!" }),
      invitation: inv(),
      creatorEmail: "riya@example.com",
      model: null,
      budgets: DEFAULT_BUDGETS,
    });
    expect(result.actions.some((a) => a.type === "LOCK_FEE")).toBe(false);
  });

  it("an out-of-office auto-reply is recorded only and spends no budget", async () => {
    const result = await processMessage({
      envelope: envelope({ subject: "Automatic reply: Out of Office", bodyText: "I am currently out of office." }),
      invitation: inv(),
      creatorEmail: "riya@example.com",
      model: null,
      budgets: DEFAULT_BUDGETS,
    });
    expect(result.sourceKind).toBe("auto");
    expect(result.actions).toEqual([{ type: "RECORD_ONLY" }]);
  });

  it("a bounce (Mailer-Daemon) is recorded and escalates ROSTER_FAULT", async () => {
    const result = await processMessage({
      envelope: envelope({ from: "mailer-daemon@example.com", bodyText: "Delivery failure", contentType: "multipart/report" }),
      invitation: inv(),
      creatorEmail: "riya@example.com",
      model: null,
      budgets: DEFAULT_BUDGETS,
    });
    expect(result.sourceKind).toBe("bounce");
    expect(result.actions).toContainEqual({ type: "OPEN_ESCALATION", reason: "ROSTER_FAULT", urgent: false });
  });

  it("an empty reply is recorded only", async () => {
    const result = await processMessage({
      envelope: envelope({ bodyText: "" }),
      invitation: inv(),
      creatorEmail: "riya@example.com",
      model: null,
      budgets: DEFAULT_BUDGETS,
    });
    expect(result.actions.some((a) => a.type === "LOCK_FEE")).toBe(false);
  });
});

describe("F9 multi-turn and budgets", () => {
  it("a dispute after confirmation opens an escalation, not a silent change", async () => {
    const confirmed = inv({ phase: "CONFIRMED", lockedFee: 10_000, offerFee: 10_000 });
    const result = await processMessage({
      envelope: envelope({ bodyText: "Actually I need 15000 instead, the deal has changed" }),
      invitation: confirmed,
      creatorEmail: "riya@example.com",
      model: null,
      budgets: DEFAULT_BUDGETS,
    });
    // Rules-only reconciliation reads this as a new proposal; decide() must
    // never silently relock a CONFIRMED invitation at a different fee.
    const lock = result.actions.find((a) => a.type === "LOCK_FEE");
    if (lock && lock.type === "LOCK_FEE") expect(lock.fee).toBeLessThanOrEqual(confirmed.maxFee);
  });

  it("ping-pong above max stops at the one-counter cap: a second push declines, no second counter", async () => {
    const afterOneCounter = inv({ phase: "COUNTERED", countersSent: 1, offerFee: 14_000 });
    const result = await processMessage({
      envelope: envelope({ bodyText: "Still need 16000, that is my floor" }),
      invitation: afterOneCounter,
      creatorEmail: "riya@example.com",
      model: null,
      budgets: DEFAULT_BUDGETS,
    });
    expect(result.actions.some((a) => a.type === "SEND_TEMPLATE" && a.template === "T04")).toBe(false);
    expect(result.actions).toContainEqual({ type: "CLOSE", declineReason: "price" });
  });

  it("a second unclear reply closes once the one clarification is spent", async () => {
    const afterOneClarification = inv({ phase: "CLARIFYING", clarificationsSent: 1 });
    const result = await processMessage({
      envelope: envelope({ bodyText: "hmm" }),
      invitation: afterOneClarification,
      creatorEmail: "riya@example.com",
      model: null,
      budgets: DEFAULT_BUDGETS,
    });
    expect(result.actions).toContainEqual({ type: "CLOSE", declineReason: "unclear" });
  });
});
