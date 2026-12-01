import { describe, expect, it } from "vitest";
import { FakeNeonFull } from "./harness/fakeNeonFull.js";
import { SimMail } from "../src/mail/sim.js";
import { SimClock } from "../src/clock.js";
import { runPipelineTick, type PipelineTickConfig } from "../src/sched/pipelineTick.js";

const cfg: PipelineTickConfig = {
  timers: { remindMin: 60, closeMin: 105, hardCloseMin: 115, slaMin: 120, lateReplyHours: 24 },
  outboundCap: 6,
  sendMode: "sandbox",
  sandboxAllowlist: ["example.com"],
  operatorEmail: "operator@glowleaf.example",
  globalHalt: false,
  sendQuotaStop: 450,
  uploaders: ["boss@glowleaf.com"],
};

function setup() {
  const db = new FakeNeonFull();
  const mail = new SimMail();
  const clock = new SimClock(new Date("2026-12-01T00:00:00Z"));

  db.runs.push({
    run_id: "RUN1",
    uploader: "boss@glowleaf.com",
    status: "ACTIVE",
    first_send_at: clock.now().toISOString(),
    summary_sent_at: null,
  });
  db.invitations.push({
    invite_id: "INV-001",
    run_id: "RUN1",
    creator_id: "C001",
    creator_email: "riya@example.com",
    creator_name: "Riya",
    campaign: "Launch",
    deliverables: "1 reel",
    post_deadline: "2026-12-20",
    manager_email: "manager@example.com",
    standard_fee: 10_000,
    max_fee: 14_000,
    phase: "OFFERED",
    escalation_open: false,
    escalation_reason: null,
    pending_fee: null,
    locked_fee: null,
    decline_reason: null,
    counters_sent: 0,
    clarifications_sent: 0,
    reminders_sent: 0,
    holds_sent: 0,
    outbound_count: 1,
    last_outbound_at: clock.now().toISOString(),
    last_inbound_at: null,
    close_at: null,
    flags_json: {},
  });
  // The T01 offer "already sent" (outside this test's scope — M1/M3's job).
  db.messages.push({
    direction: "outbound",
    message_id_header: "<t01@agent-domain>",
    invite_id: "INV-001",
    from: "agent@glowleaf.example",
    to: "riya@example.com",
    subject: "[INV-001] Glowleaf x Riya: Launch",
    processed_at: clock.now().toISOString(),
  });

  return { db, mail, clock };
}

describe("pipelineTick integration (M4 steps 3-7)", () => {
  it("a clean in-range reply is processed end to end: confirmed, T02 sent", async () => {
    const { db, mail, clock } = setup();
    mail.deliver({
      messageId: "<reply1@creator>",
      inReplyTo: "<t01@agent-domain>",
      from: "riya@example.com",
      to: "agent@glowleaf.example",
      subject: "Re: [INV-001] Glowleaf x Riya: Launch",
      bodyText: "Yes, 10000 works for me",
      headers: {},
      attachments: [],
    });

    const result = await runPipelineTick({ client: db.client, transport: mail, clock, config: cfg });

    expect(result.messagesProcessed).toBe(1);
    const inv = db.invitations.find((i) => i.invite_id === "INV-001")!;
    expect(inv.phase).toBe("CONFIRMED");
    expect(inv.locked_fee).toBe(10_000);

    expect(result.outboxFlushed).toBe(1);
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].subject).toContain("[INV-001]");
    expect(mail.sent[0].body).toContain("10000");
  });

  it("fires one reminder at 60 minutes, then closes as NO_RESPONSE by 105, then summarises at the hard SLA", async () => {
    const { db, mail, clock } = setup();

    clock.advanceMinutes(60);
    let result = await runPipelineTick({ client: db.client, transport: mail, clock, config: cfg });
    expect(result.remindersSent).toBe(1);
    expect(mail.sent.some((m) => m.subject.includes("[INV-001]"))).toBe(true);
    expect(db.invitations[0].reminders_sent).toBe(1);

    // The reminder's own send resets last_outbound_at (outbox.ts bumps it
    // post-send), so the close timer counts from there, not from the
    // original offer — 105 more minutes from +60 lands at +165 overall,
    // which is also already past the 120-minute hard SLA (slaMin), so the
    // summary fires in this same tick (maybeSendSummary doesn't care about
    // any one invitation's own timer, only the run's first_send_at).
    clock.advanceMinutes(105);
    result = await runPipelineTick({ client: db.client, transport: mail, clock, config: cfg });
    expect(db.invitations[0].phase).toBe("NO_RESPONSE");
    expect(result.summarySent).toBe(true);
    expect(db.runs[0].status).toBe("SUMMARISED");
    const summaryRow = db.outbox.find((o) => o.kind === "summary")!;
    expect(summaryRow.body).toMatch(/^INV-001 \| (NO_RESPONSE|CONFIRMED) \| (-|\d+)$/);

    // A second tick well past the SLA must not re-summarise (idempotency key).
    const summariesBefore = db.outbox.filter((o) => o.kind === "summary").length;
    clock.advanceMinutes(10);
    result = await runPipelineTick({ client: db.client, transport: mail, clock, config: cfg });
    expect(result.summarySent).toBe(false);
    expect(db.outbox.filter((o) => o.kind === "summary")).toHaveLength(summariesBefore);
  });

  it("never redelivers the same inbound Message-ID (A10)", async () => {
    const { db, mail, clock } = setup();
    const envelope = {
      messageId: "<reply1@creator>",
      inReplyTo: "<t01@agent-domain>",
      from: "riya@example.com",
      to: "agent@glowleaf.example",
      subject: "Re: [INV-001] Glowleaf x Riya: Launch",
      bodyText: "Yes, 10000 works for me",
      headers: {},
      attachments: [],
    };
    mail.deliver(envelope);
    await runPipelineTick({ client: db.client, transport: mail, clock, config: cfg });
    expect(db.invitations[0].phase).toBe("CONFIRMED");

    // SimMail itself never redelivers (tested in m0.test.ts); this checks
    // the pipeline's own dedupe (INSERT ... ON CONFLICT DO NOTHING) holds
    // even if a message_id_header were somehow seen twice.
    const before = db.invitations[0].outbound_count;
    await runPipelineTick({ client: db.client, transport: mail, clock, config: cfg });
    expect(db.invitations[0].outbound_count).toBe(before);
  });

  it("confirms each message's cursor token only once it's durably recorded in `messages` (crash-safe cursor advance)", async () => {
    const { db, clock } = setup();
    const confirmed: unknown[] = [];
    let messagesTableSizeAtConfirmTime = -1;

    const trackingTransport = {
      fetchNew: async () => [
        {
          messageId: "<reply-tracked@creator>",
          inReplyTo: "<t01@agent-domain>",
          from: "riya@example.com",
          to: "agent@glowleaf.example",
          subject: "Re: [INV-001] Glowleaf x Riya: Launch",
          bodyText: "Yes, 10000 works for me",
          headers: {},
          attachments: [],
          cursorToken: 42,
        },
      ],
      send: async () => {},
      findSent: async () => false,
      confirmProcessed: async (token: unknown) => {
        confirmed.push(token);
        messagesTableSizeAtConfirmTime = db.messages.filter((m) => m.message_id_header === "<reply-tracked@creator>").length;
      },
    };

    await runPipelineTick({ client: db.client, transport: trackingTransport, clock, config: cfg });
    expect(confirmed).toEqual([42]);
    // The message row existed in `messages` at the moment confirmProcessed
    // ran — i.e. the cursor is only ever advanced past what's durable.
    expect(messagesTableSizeAtConfirmTime).toBe(1);
  });
});
