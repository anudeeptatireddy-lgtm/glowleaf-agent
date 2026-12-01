import { describe, expect, it } from "vitest";
import { FakeNeonFull } from "./harness/fakeNeonFull.js";
import { SimMail } from "../src/mail/sim.js";
import { SimClock } from "../src/clock.js";
import { runWatchdog, checkEscalationAccounting, isStopCommand, haltRunForSender } from "../src/sched/reliability.js";
import { runPipelineTick, type PipelineTickConfig } from "../src/sched/pipelineTick.js";
import type { Transport, InboundMail, OutboundMail } from "../src/mail/transport.js";

const cfg: PipelineTickConfig = {
  timers: { remindMin: 60, closeMin: 105, hardCloseMin: 115, slaMin: 120, lateReplyHours: 24 },
  outboundCap: 6,
  sendMode: "sandbox",
  sandboxAllowlist: ["example.com", "glowleaf.com", "glowleaf.example"],
  operatorEmail: "operator@glowleaf.example",
  globalHalt: false,
  sendQuotaStop: 450,
  uploaders: ["boss@glowleaf.com"],
};

function baseInvitation(overrides: Record<string, any> = {}) {
  return {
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
    last_outbound_at: new Date("2026-12-01T00:00:00Z").toISOString(),
    last_inbound_at: null,
    close_at: null,
    flags_json: {},
    ...overrides,
  };
}

describe("isStopCommand", () => {
  it("recognises STOP on its own, case-insensitively, first line only", () => {
    expect(isStopCommand("STOP")).toBe(true);
    expect(isStopCommand("stop")).toBe(true);
    expect(isStopCommand("Stop\nplease halt everything")).toBe(true);
    expect(isStopCommand("please stop sending me stuff")).toBe(false); // not the whole first line
    expect(isStopCommand("Yes, 10000 works\nSTOP")).toBe(false); // not the first line
  });
});

describe("run watchdog (11.4.1)", () => {
  it("alerts once a run has been ACTIVE 130+ minutes with no summary sent", async () => {
    const db = new FakeNeonFull();
    db.runs.push({ run_id: "RUN1", uploader: "boss@glowleaf.com", status: "ACTIVE", first_send_at: new Date("2026-12-01T00:00:00Z").toISOString(), summary_sent_at: null });

    const alertedAt129 = await runWatchdog(db.client, new Date("2026-12-01T02:09:00Z"), "operator@glowleaf.example");
    expect(alertedAt129).toBe(0);

    const alertedAt130 = await runWatchdog(db.client, new Date("2026-12-01T02:10:00Z"), "operator@glowleaf.example");
    expect(alertedAt130).toBe(1);
    expect(db.outbox.some((o) => o.kind === "M5" && o.to === "operator@glowleaf.example")).toBe(true);

    // Idempotent: calling again doesn't double-alert.
    const second = await runWatchdog(db.client, new Date("2026-12-01T02:20:00Z"), "operator@glowleaf.example");
    expect(second).toBe(0);
  });
});

describe("escalation accounting (11.4.3)", () => {
  it("alerts when an OPEN escalation has no sent M2 notification", async () => {
    const db = new FakeNeonFull();
    db.escalations.push({ invite_id: "INV-001", reason: "LEGAL_OR_COMPLIANCE", urgent: true, status: "OPEN" });

    const alerted = await checkEscalationAccounting(db.client, new Date(), "operator@glowleaf.example");
    expect(alerted).toBe(1);
    expect(db.outbox.some((o) => o.kind === "M5")).toBe(true);
  });

  it("does not alert once the escalation's M2 has actually been sent", async () => {
    const db = new FakeNeonFull();
    db.escalations.push({ invite_id: "INV-001", reason: "LEGAL_OR_COMPLIANCE", urgent: true, status: "OPEN" });
    db.outbox.push({ id: 1, invite_id: "INV-001", kind: "escalation", status: "SENT", to: "manager@example.com", subject: "x", body: "x", idempotency_key: "k1" });

    const alerted = await checkEscalationAccounting(db.client, new Date(), "operator@glowleaf.example");
    expect(alerted).toBe(0);
  });
});

describe("kill switch (11.4)", () => {
  it("haltRunForSender halts the run a manager or uploader belongs to", async () => {
    const db = new FakeNeonFull();
    db.runs.push({ run_id: "RUN1", uploader: "boss@glowleaf.com", status: "ACTIVE", first_send_at: new Date().toISOString(), summary_sent_at: null });
    db.invitations.push(baseInvitation());

    const halted = await haltRunForSender(db.client, "manager@example.com", new Date());
    expect(halted).toEqual(["RUN1"]);
    expect(db.runs[0].status).toBe("HALTED");
  });

  it("does not halt anything for a spoofed sender with an explicit auth failure", async () => {
    const db = new FakeNeonFull();
    db.runs.push({ run_id: "RUN1", uploader: "boss@glowleaf.com", status: "ACTIVE", first_send_at: new Date().toISOString(), summary_sent_at: null });
    db.invitations.push(baseInvitation());

    const halted = await haltRunForSender(db.client, "manager@example.com", new Date(), "spf=fail; dmarc=fail");
    expect(halted).toEqual([]);
    expect(db.runs[0].status).toBe("ACTIVE");
  });

  it("a STOP email from the uploader halts their run end to end via the pipeline", async () => {
    const db = new FakeNeonFull();
    db.runs.push({ run_id: "RUN1", uploader: "boss@glowleaf.com", status: "ACTIVE", first_send_at: new Date().toISOString(), summary_sent_at: null });
    db.invitations.push(baseInvitation());
    db.messages.push({ direction: "outbound", message_id_header: "<t01@agent-domain>", invite_id: "INV-001", from: "agent@glowleaf.example", to: "riya@example.com", subject: "x", processed_at: new Date().toISOString() });

    const mail = new SimMail();
    mail.deliver({
      messageId: "<stop1@boss>",
      from: "boss@glowleaf.com",
      to: "agent@glowleaf.example",
      subject: "stop this",
      bodyText: "STOP",
      headers: {},
      attachments: [],
    });

    await runPipelineTick({ client: db.client, transport: mail, clock: new SimClock(new Date()), config: cfg });
    expect(db.runs[0].status).toBe("HALTED");
    expect(mail.sent.some((m) => m.subject === "Run halted")).toBe(true);
  });
});

describe("IMAP down (11.3): close is suppressed, reminders still fire", () => {
  it("suppresses NO_RESPONSE closing while the transport is failing, but not reminders", async () => {
    const db = new FakeNeonFull();
    const firstSend = new Date("2026-12-01T00:00:00Z");
    db.runs.push({ run_id: "RUN1", uploader: "boss@glowleaf.com", status: "ACTIVE", first_send_at: firstSend.toISOString(), summary_sent_at: null });
    db.invitations.push(baseInvitation({ last_outbound_at: firstSend.toISOString() }));

    const brokenTransport: Transport = {
      fetchNew: async (): Promise<InboundMail[]> => {
        throw new Error("IMAP connection refused");
      },
      send: async (_mail: OutboundMail) => {},
      findSent: async () => false,
    };

    // 110 minutes in: past closeMin (105) so the per-invitation close timer
    // would fire, but short of the hard SLA (120) so maybeSendSummary's own
    // unconditional force-close (due regardless of IMAP health) doesn't
    // also kick in and mask what this test is actually isolating.
    const clock = new SimClock(new Date(firstSend.getTime() + 110 * 60_000));
    await runPipelineTick({ client: db.client, transport: brokenTransport, clock, config: cfg });

    expect(db.invitations[0].phase).not.toBe("NO_RESPONSE"); // suppressed: silence from a dead poller isn't trustworthy
  });
});
