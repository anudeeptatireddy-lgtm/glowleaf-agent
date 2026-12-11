// Shared scaffolding for the edge-case suites: a fake DB + sim mailbox + clock,
// invitation factories, and reply helpers. Offer is Rs 8000 / max Rs 12000 by
// default, the same shape as the live Mesa tests.

import { FakeNeonFull } from "./fakeNeonFull.js";
import { SimMail } from "../../src/mail/sim.js";
import { SimClock } from "../../src/clock.js";
import { runPipelineTick, type PipelineTickConfig } from "../../src/sched/pipelineTick.js";

export const cfg: PipelineTickConfig = {
  timers: { remindMin: 60, closeMin: 105, hardCloseMin: 115, slaMin: 120, lateReplyHours: 24 },
  outboundCap: 6,
  sendMode: "sandbox",
  sandboxAllowlist: ["example.com", "glowleaf.example", "glowleaf.com"],
  operatorEmail: "operator@glowleaf.example",
  globalHalt: false,
  sendQuotaStop: 450,
  uploaders: ["boss@glowleaf.com"],
};

export function world() {
  const db = new FakeNeonFull();
  const mail = new SimMail();
  const clock = new SimClock(new Date("2026-12-01T00:00:00Z"));
  db.runs.push({ run_id: "RUN1", uploader: "boss@glowleaf.com", status: "ACTIVE", first_send_at: null, summary_sent_at: null });
  return { db, mail, clock };
}

export type World = ReturnType<typeof world>;

let seq = 0;

/** Adds an invitation. phase "QUEUED" => the next tick opens it (sends T01); anything else is treated as already offered. */
export function addInvitation(w: World, o: Record<string, unknown> = {}) {
  seq += 1;
  const id = (o.invite_id as string) ?? `INV-${String(seq).padStart(3, "0")}`;
  const phase = (o.phase as string) ?? "OFFERED";
  const queued = phase === "QUEUED";
  const row = {
    invite_id: id, run_id: "RUN1", creator_id: `C${seq}`, creator_email: `creator${seq}@example.com`, creator_name: "Riya",
    campaign: "Launch", deliverables: "1 reel", post_deadline: "2026-12-20", manager_email: "manager@example.com",
    standard_fee: 8_000, max_fee: 12_000, phase, escalation_open: false, escalation_reason: null,
    pending_fee: null, locked_fee: null, decline_reason: null, counters_sent: 0, clarifications_sent: 0,
    reminders_sent: 0, holds_sent: 0, outbound_count: queued ? 0 : 1,
    last_outbound_at: queued ? null : w.clock.now().toISOString(), last_inbound_at: null, close_at: null, flags_json: {},
    ...o,
  } as any;
  w.db.invitations.push(row);
  if (!queued && !w.db.runs[0].first_send_at) w.db.runs[0].first_send_at = w.clock.now().toISOString();
  if (!queued) {
    w.db.messages.push({
      direction: "outbound", message_id_header: `<t01-${id}@agent-domain>`, invite_id: id,
      from: "agent@glowleaf.example", to: row.creator_email, subject: `[${id}] Glowleaf x ${row.creator_name}: ${row.campaign}`,
      processed_at: w.clock.now().toISOString(),
    });
  }
  return row;
}

let mid = 0;

/** A creator reply threaded onto the invitation's offer. */
export function reply(w: World, inv: any, bodyText: string, o: Record<string, unknown> = {}) {
  mid += 1;
  w.mail.deliver({
    messageId: `<r${mid}@creator>`, inReplyTo: `<t01-${inv.invite_id}@agent-domain>`, from: inv.creator_email, to: "agent@glowleaf.example",
    subject: `Re: [${inv.invite_id}] Glowleaf x ${inv.creator_name}: ${inv.campaign}`, bodyText, headers: {}, attachments: [], ...o,
  } as any);
}

export const tick = (w: World, config: PipelineTickConfig = cfg) =>
  runPipelineTick({ client: w.db.client, transport: w.mail, clock: w.clock, config });

export const outboxOf = (w: World, inviteId: string) => w.db.outbox.filter((o: any) => o.invite_id === inviteId);
export const sentTo = (w: World, email: string) => w.mail.sent.filter((m) => m.to.includes(email));
export const blocked = (w: World) => w.db.outbox.filter((o: any) => o.status === "BLOCKED");
