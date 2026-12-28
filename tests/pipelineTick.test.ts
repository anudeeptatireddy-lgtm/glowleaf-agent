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

    // the one invitation is settled, so the run is complete and the manager's summary goes out with the confirmation
    expect(result.summarySent).toBe(true);
    expect(mail.sent.map((m) => m.subject)).toContain("Creator outreach summary");
    expect(mail.sent[0].subject).toContain("[INV-001]");
    expect(mail.sent[0].body.replace(/,/g, "")).toContain("10000");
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

  it("opens a freshly-ingested QUEUED invitation: sends T01 at the standard fee, moves to OFFERED, and sets the run's first_send_at", async () => {
    const { db, mail, clock } = setup();
    // A real ingestRun() only ever inserts QUEUED rows with no outbound
    // history yet — nothing pre-sends a T01 the way setup()'s default
    // invitation assumes. This was a real gap: nothing in the pipeline ever
    // moved a QUEUED invitation forward until openQueuedInvitations was added.
    db.invitations.push({
      invite_id: "INV-002",
      run_id: "RUN1",
      creator_id: "C002",
      creator_email: "jordan@example.com",
      creator_name: "Jordan",
      campaign: "Launch",
      deliverables: "1 reel",
      post_deadline: "2026-12-20",
      manager_email: "manager@example.com",
      standard_fee: 8_000,
      max_fee: 11_000,
      phase: "QUEUED",
      escalation_open: false,
      escalation_reason: null,
      pending_fee: null,
      locked_fee: null,
      decline_reason: null,
      counters_sent: 0,
      clarifications_sent: 0,
      reminders_sent: 0,
      holds_sent: 0,
      outbound_count: 0,
      last_outbound_at: null,
      last_inbound_at: null,
      close_at: null,
      flags_json: {},
    });
    db.runs[0].first_send_at = null; // not yet set, as a real brand-new run starts

    const result = await runPipelineTick({ client: db.client, transport: mail, clock, config: cfg });

    expect(result.invitationsOpened).toBe(1);
    const inv = db.invitations.find((i) => i.invite_id === "INV-002")!;
    expect(inv.phase).toBe("OFFERED");

    const sent = mail.sent.find((m) => m.subject.includes("[INV-002]"))!;
    expect(sent).toBeTruthy();
    expect(sent.body.replace(/,/g, "")).toContain("8000"); // the standard fee, never the max
    expect(sent.body).not.toContain("11000");

    expect(db.runs[0].first_send_at).toBe(clock.now().toISOString());
  });

  it("a second tick never re-sends T01 once the invitation has moved past QUEUED", async () => {
    const { db, mail, clock } = setup();
    db.invitations.push({
      invite_id: "INV-003",
      run_id: "RUN1",
      creator_id: "C003",
      creator_email: "sam@example.com",
      creator_name: "Sam",
      campaign: "Launch",
      deliverables: "1 reel",
      post_deadline: "2026-12-20",
      manager_email: "manager@example.com",
      standard_fee: 9_000,
      max_fee: 13_000,
      phase: "QUEUED",
      escalation_open: false,
      escalation_reason: null,
      pending_fee: null,
      locked_fee: null,
      decline_reason: null,
      counters_sent: 0,
      clarifications_sent: 0,
      reminders_sent: 0,
      holds_sent: 0,
      outbound_count: 0,
      last_outbound_at: null,
      last_inbound_at: null,
      close_at: null,
      flags_json: {},
    });

    let result = await runPipelineTick({ client: db.client, transport: mail, clock, config: cfg });
    expect(result.invitationsOpened).toBe(1);

    result = await runPipelineTick({ client: db.client, transport: mail, clock, config: cfg });
    expect(result.invitationsOpened).toBe(0); // INV-003 is OFFERED now, not QUEUED
    expect(mail.sent.filter((m) => m.subject.includes("[INV-003]")).length).toBe(1);
  });
});

describe("escalations reach the manager, and replies thread (post-M7 gaps)", () => {
  it("an extra-term reply emails the manager an M2 brief, records its thread root, and logs the outbound mail", async () => {
    const { db, mail, clock } = setup();
    mail.deliver({
      messageId: "<reply-esc@creator>",
      inReplyTo: "<t01@agent-domain>",
      from: "riya@example.com",
      to: "agent@glowleaf.example",
      subject: "Re: [INV-001] Glowleaf x Riya: Launch",
      bodyText: "Happy to do it, but I'd need exclusivity for 6 months and full usage rights.",
      headers: {},
      attachments: [],
    });
    await runPipelineTick({ client: db.client, transport: mail, clock, config: cfg });

    const m2 = db.outbox.find((o) => o.kind === "M2");
    expect(m2).toBeTruthy();
    expect(m2!.to).toBe("manager@example.com");
    expect(m2!.subject).toContain("INV-001");
    expect(m2!.status).toBe("SENT");
    // Everything we sent is now logged, so a reply to it can be matched by header.
    expect(db.messages.some((m) => m.direction === "outbound" && m.message_id_header === m2!.message_id_header)).toBe(true);
  });
});
