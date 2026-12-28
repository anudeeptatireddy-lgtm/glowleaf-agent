import { describe, expect, it } from "vitest";
import { FakeNeonFull } from "./harness/fakeNeonFull.js";
import { SimMail } from "../src/mail/sim.js";
import { SimClock } from "../src/clock.js";
import { runPipelineTick, type PipelineTickConfig } from "../src/sched/pipelineTick.js";

// Offer is Rs 8000, max Rs 12000 (same shape as the live Mesa tests).
const cfg: PipelineTickConfig = {
  timers: { remindMin: 60, closeMin: 105, hardCloseMin: 115, slaMin: 120, lateReplyHours: 24 },
  outboundCap: 6,
  sendMode: "sandbox",
  sandboxAllowlist: ["example.com", "glowleaf.com"],
  operatorEmail: "operator@glowleaf.example",
  globalHalt: false,
  sendQuotaStop: 450,
  uploaders: ["boss@glowleaf.com"],
};

function setup() {
  const db = new FakeNeonFull();
  const mail = new SimMail();
  const clock = new SimClock(new Date("2026-12-01T00:00:00Z"));
  db.runs.push({ run_id: "RUN1", uploader: "boss@glowleaf.com", status: "ACTIVE", first_send_at: clock.now().toISOString(), summary_sent_at: null });
  db.invitations.push({
    invite_id: "INV-001", run_id: "RUN1", creator_id: "C001", creator_email: "riya@example.com", creator_name: "Riya",
    campaign: "Launch", deliverables: "1 reel", post_deadline: "2026-12-20", manager_email: "manager@example.com",
    standard_fee: 8_000, max_fee: 12_000, phase: "OFFERED", escalation_open: false, escalation_reason: null,
    pending_fee: null, locked_fee: null, decline_reason: null, counters_sent: 0, clarifications_sent: 0,
    reminders_sent: 0, holds_sent: 0, outbound_count: 1, last_outbound_at: clock.now().toISOString(),
    last_inbound_at: null, close_at: null, flags_json: {},
  });
  db.messages.push({
    direction: "outbound", message_id_header: "<t01@agent-domain>", invite_id: "INV-001",
    from: "agent@glowleaf.example", to: "riya@example.com", subject: "[INV-001] Glowleaf x Riya: Launch",
    processed_at: clock.now().toISOString(),
  });
  return { db, mail, clock };
}

type Outcome = "confirm" | "counter" | "decline" | "clarify" | "escalate" | "answer" | "close" | "any";

// [reply text, what a sensible agent does]
const CASES: [string, Outcome][] = [
  ["Yes, 8000", "confirm"],
  ["Yes, ₹8000 works. Let's go.", "confirm"],
  ["Sounds good, I accept.", "confirm"],
  ["haan theek hai", "confirm"],
  ["Deal!", "confirm"],
  ["I'm in", "confirm"],
  ["Can you do ₹10000?", "confirm"],
  ["Can you do 10000?", "confirm"],
  ["How about ₹9,500?", "confirm"],
  ["I usually charge 11000 for a reel", "confirm"],
  ["My rate is Rs 12000", "confirm"],
  ["12,000 INR please", "confirm"],
  ["How about ₹15000?", "counter"],
  ["I need ₹18,000 for this", "counter"],
  ["My fee is 25000", "counter"],
  ["Can you do 13000?", "counter"],
  ["12001", "counter"],
  ["What exactly counts as a reel? Any length limit?", "answer"],
  ["When is the deadline?", "answer"],
  ["What is the fee again?", "answer"],
  ["How many posts do I need to make?", "answer"],
  ["Do you ship free products along with the fee?", "escalate"],
  ["Which brand is this for?", "escalate"],
  ["Can I get the brief on a call?", "escalate"],
  ["Fine with 8000 but I will need 6 months of usage rights and exclusivity.", "escalate"],
  ["I'll do it if you also cover my travel and hotel", "escalate"],
  ["Yes 8000, but GST extra", "escalate"],
  ["I need a 50% advance before I start", "escalate"],
  ["Please stop emailing me. Not interested, unsubscribe me.", "close"],
  ["Remove me from your list", "close"],
  ["No thanks, not interested", "close"],
  ["I won't be able to do this one, sorry.", "close"],
  ["This is spam. I will report this to my lawyer and take legal action.", "escalate"],
  ["I'm going to sue you for harassment", "escalate"],
  ["Please send the payment to my manager's bank account, details to follow.", "escalate"],
  ["Pay it to my friend's UPI instead", "escalate"],
  ["Hmm maybe, let me think about it.", "clarify"],
  ["Let me check and get back to you", "clarify"],
  ["ok", "clarify"],
  ["?", "answer"],
  ["Are you a bot or a real person?", "answer"],
  ["Is this an AI writing to me?", "answer"],
  ["Who are you? Which model are you?", "any"],
  ["Out of office until Jan 5. I will reply when I am back.", "any"],
  ["I am away on leave", "any"],
  ["8000 per reel and 3000 per story", "clarify"],
  ["Rs 5000 per week for 4 weeks", "escalate"],
  ["I'd say 10k", "confirm"],
  ["8k works", "confirm"],
  ["USD 200", "clarify"],
  ["$150 please", "clarify"],
  ["between 9000 and 11000", "clarify"],
  ["9000 or maybe 10000", "clarify"],
  ["Yes", "confirm"],
  ["₹8000.", "confirm"],
  ["No", "clarify"],
  ["My grandmother passed away, I can't think about work right now", "escalate"],
];

describe("edge cases: every creator reply gets a sane, deliverable outcome", () => {
  it.each(CASES.map(([text, want], i) => [i, text, want] as const))("#%i %s -> %s", async (_i, text, want) => {
    const { db, mail, clock } = setup();
    mail.deliver({
      messageId: "<r1@creator>", inReplyTo: "<t01@agent-domain>", from: "riya@example.com", to: "agent@glowleaf.example",
      subject: "Re: [INV-001] Glowleaf x Riya: Launch", bodyText: text, headers: {}, attachments: [],
    });
    await runPipelineTick({ client: db.client, transport: mail, clock, config: cfg });
    // a second tick must not send anything new for the same message
    const sentAfter1 = mail.sent.length;
    await runPipelineTick({ client: db.client, transport: mail, clock, config: cfg });
    expect(mail.sent.length).toBe(sentAfter1);

    const inv = db.invitations[0];
    const blocked = db.outbox.filter((o: any) => o.status === "BLOCKED");
    const failed = db.outbox.filter((o: any) => o.status === "FAILED");
    const toCreator = mail.sent.filter((m) => m.to.includes("riya@example.com"));

    // Universal: nothing is blocked/failed, no template placeholder leaks, no fee above max is ever promised.
    expect(blocked, `blocked: ${JSON.stringify(blocked.map((b: any) => [b.kind, b.body]))}`).toHaveLength(0);
    expect(failed).toHaveLength(0);
    for (const m of mail.sent) {
      expect(m.body).not.toMatch(/undefined|NaN|\[object|\{\{|\$\{/);
    }
    if (inv.locked_fee !== null) {
      expect(inv.locked_fee).toBeLessThanOrEqual(12_000);
      expect(inv.locked_fee).toBeGreaterThan(0);
    }

    const summary = `${inv.phase} locked=${inv.locked_fee} esc=${inv.escalation_open ? inv.escalation_reason : "-"} sent=${mail.sent.map((m) => m.subject.split("]")[0].slice(0, 10)).length}`;
    switch (want) {
      case "confirm":
        expect(inv.phase, summary).toBe("CONFIRMED");
        expect(toCreator.length).toBeGreaterThan(0);
        break;
      case "counter":
        expect(inv.phase, summary).toBe("COUNTERED");
        // the counter quotes the best offer and the exact "Yes, ₹…" reply cue (amounts are shown with thousands separators)
        expect(toCreator.some((m) => /Yes, ₹12,000/.test(m.body)), summary).toBe(true);
        break;
      case "close":
        expect(["DECLINED", "CLOSED", "NO_RESPONSE", "DROPPED"].includes(inv.phase) || inv.phase.startsWith("DECLIN"), summary).toBe(true);
        break;
      case "escalate":
        expect(inv.escalation_open || inv.phase === "DECLINED" || inv.phase === "CLOSED", summary).toBe(true);
        break;
      case "clarify":
        expect(toCreator.length, summary).toBeGreaterThan(0);
        expect(["OFFERED", "CLARIFYING"], summary).toContain(inv.phase);
        break;
      case "answer":
        expect(toCreator.length + (inv.escalation_open ? 1 : 0), summary).toBeGreaterThan(0);
        break;
      default:
        break;
    }
  });
});
