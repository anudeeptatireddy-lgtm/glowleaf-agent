// Wires the tested pipeline pieces (clean/classify/threadMatch/verify/
// reconcile/decide/applyActions, timers, outbox) against the real store and
// transport (PRD section 4, steps 2-7). This is the one module in M4 that
// trades some of those pieces' unit-level rigor for actually being wired
// together end to end; see README for the gaps this still leaves (ambiguous
// thread matches are held, not yet resolved with T06c; LLM reading is not
// wired — every reply is read by the rules-only fallback, 8.4 — real IMAP
// roster-ingest-by-email isn't built, only the M1 CLI path).

import type { Clock } from "../clock.js";
import type { Transport } from "../mail/transport.js";
import { matchThread } from "../pipeline/threadMatch.js";
import { processMessage } from "../pipeline/processMessage.js";
import { applyActions } from "../pipeline/applyActions.js";
import { dueTimer, hardSlaDue, type TimerConfig } from "./timers.js";
import { renderCreatorTemplate, renderT01, renderT07, renderT08HoldClause } from "../outbound/templates.js";
import { enqueueOutbox, flushOutboxOnce } from "../outbound/outbox.js";
import { renderSummaryBody, type SummaryLine, type PublicStatus } from "../report/summary.js";
import { DEFAULT_BUDGETS, type InvitationState, type Phase, type TemplateId } from "../policy/types.js";
import type { GuardContext, InvitationSnapshot } from "../outbound/guard.js";
import type { ModelReading } from "../pipeline/reconcile.js";
import type { AmountCandidate } from "../amounts/parse.js";
import { cleanMessage } from "../mail/clean.js";
import { isStopCommand, haltRunForSender, runWatchdog, checkEscalationAccounting } from "./reliability.js";
import { HALT_SUBJECT, renderHaltBody } from "../report/manager.js";

export type ModelResolver = (cleanText: string, candidates: AmountCandidate[]) => Promise<ModelReading | null>;

export interface NeonLike {
  (text: string, params?: unknown[]): Promise<any[]>;
}

export interface PipelineTickConfig {
  timers: TimerConfig;
  outboundCap: number;
  sendMode: "live" | "sandbox" | "dry";
  sandboxAllowlist: string[];
  operatorEmail: string;
  /** The process-wide kill switch (GLOWLEAF_HALT / `glowleaf halt`) — distinct from a single run's HALTED status. */
  globalHalt: boolean;
  sendQuotaStop: number;
  uploaders: string[];
}

function toInvitationState(row: any): InvitationState {
  return {
    phase: row.phase,
    standardFee: row.standard_fee,
    maxFee: row.max_fee,
    offerFee: row.locked_fee ?? (row.phase === "COUNTERED" ? row.max_fee : row.standard_fee),
    lockedFee: row.locked_fee,
    pendingFee: row.pending_fee,
    escalationOpen: row.escalation_open,
    countersSent: row.counters_sent,
    clarificationsSent: row.clarifications_sent,
    remindersSent: row.reminders_sent,
    holdsSent: row.holds_sent,
    outboundCount: row.outbound_count,
    condolenceSent: Boolean(row.flags_json?.condolenceSent),
    calmCloseSent: Boolean(row.flags_json?.calmCloseSent),
  };
}

export interface ProcessInboundResult {
  processed: number;
  /** False when transport.fetchNew() itself threw — IMAP down (11.3): "timers keep running, but closing an invitation as NO_RESPONSE is suppressed... because silence cannot be trusted." */
  imapHealthy: boolean;
}

/** Steps 3-4: fetch replies, dedupe, process each one, apply in one update. */
export async function processInbound(
  client: NeonLike,
  transport: Transport,
  now: Date,
  modelResolver?: ModelResolver,
): Promise<ProcessInboundResult> {
  let inbound;
  try {
    inbound = await transport.fetchNew();
  } catch {
    return { processed: 0, imapHealthy: false };
  }
  let processed = 0;

  for (const mail of inbound) {
    const inserted = await client(
      `INSERT INTO messages (direction, message_id_header, in_reply_to, "references", "from", "to", subject, received_at)
       VALUES ('inbound', $1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (message_id_header) DO NOTHING RETURNING id`,
      [mail.messageId, mail.inReplyTo ?? null, mail.references ?? null, mail.from, mail.to, mail.subject, now.toISOString()],
    );
    // The message row is durable (either just inserted, or already present
    // from an earlier attempt) either way, so it's always safe to let the
    // transport advance its own read cursor this far now — advancing any
    // later risks silently losing a message never durably stored (see
    // ImapSmtpTransport's doc comment); advancing here, regardless of how
    // far the rest of this loop body gets, never does.
    await transport.confirmProcessed?.(mail.cursorToken);

    if (inserted.length === 0) continue; // already seen this Message-ID (A10)

    // Kill switch (11.4): a STOP from an uploader or manager address halts
    // the run(s) it's tied to, checked before any thread matching — "in any
    // thread" (7.5) means this isn't limited to the creator-reply flow.
    let stoppedRunIds: string[] = [];
    try {
      const stopCheckText = cleanMessage({ bodyText: mail.bodyText });
      if (isStopCommand(stopCheckText)) {
        stoppedRunIds = await haltRunForSender(client, mail.from, now, mail.headers["authentication-results"]);
      }
    } catch {
      // cleanMessage fails closed on unparseable markup; a STOP that can't
      // even be read this way falls through to the normal per-message
      // AGENT_ERROR path below via thread matching, not silently ignored.
    }
    if (stoppedRunIds.length > 0) {
      await enqueueOutbox(client, {
        inviteId: null,
        kind: "halt",
        to: mail.from,
        subject: HALT_SUBJECT,
        body: renderHaltBody(mail.from, now.toISOString()),
        idempotencyKey: `${mail.messageId}:HALT`,
      });
      await client(`UPDATE messages SET processed_at = $2 WHERE message_id_header = $1`, [mail.messageId, now.toISOString()]);
      processed++;
      continue;
    }

    const outboundRows = await client(
      `SELECT message_id_header, invite_id FROM messages WHERE direction = 'outbound' AND invite_id IS NOT NULL`,
      [],
    );
    const outboundMessageIdToInvite = new Map<string, string>(outboundRows.map((r) => [r.message_id_header, r.invite_id]));

    const openRows = await client(
      `SELECT invite_id, campaign FROM invitations WHERE lower(creator_email) = $1 AND phase IN ('OFFERED','CLARIFYING','COUNTERED')`,
      [mail.from.toLowerCase()],
    );
    const openInvitationsForSender = new Map<string, string>(openRows.map((r) => [r.invite_id, r.campaign]));

    const match = matchThread(
      { inReplyTo: mail.inReplyTo, references: mail.references, subject: mail.subject, from: mail.from },
      { outboundMessageIdToInvite, openInvitationsForSender },
    );

    if (match.kind !== "matched") {
      // Ambiguous or no open invitation: recorded, not acted on further —
      // the T06c disambiguation path is a documented gap (see module header).
      await client(`UPDATE messages SET processed_at = $2 WHERE message_id_header = $1`, [mail.messageId, now.toISOString()]);
      continue;
    }

    const invRows = await client(`SELECT * FROM invitations WHERE invite_id = $1`, [match.inviteId]);
    if (invRows.length === 0) {
      // matchThread named an invite_id that doesn't actually exist — mark it
      // handled so it isn't refetched forever; nothing more to act on.
      await client(`UPDATE messages SET processed_at = $2 WHERE message_id_header = $1`, [mail.messageId, now.toISOString()]);
      continue;
    }
    const invRow = invRows[0];
    const invitation = toInvitationState(invRow);

    // Per-message isolation (11.3 "any unexpected exception during a
    // message: caught per message; the invitation escalates AGENT_ERROR;
    // the loop continues"). cleanMessage() fails closed (throws) on
    // unparseable markup rather than guessing, which this catches — a
    // simplified, escalate-on-first-failure version of the fuller
    // 3-attempts-then-quarantine design in 8.1 step 1.
    let applied: ReturnType<typeof applyActions>;
    try {
      const result = await processMessage({
        envelope: {
          from: mail.from,
          subject: mail.subject,
          headers: mail.headers,
          bodyText: mail.bodyText,
        },
        invitation,
        creatorEmail: invRow.creator_email,
        model: modelResolver ?? null, // rules-only fallback (8.4) when no provider chain is configured
        budgets: DEFAULT_BUDGETS,
      });
      applied = applyActions(invitation, result.actions);
    } catch {
      await client(`UPDATE invitations SET escalation_open = true, escalation_reason = 'AGENT_ERROR' WHERE invite_id = $1`, [match.inviteId]);
      await client(`UPDATE messages SET processed_at = $2, invite_id = $3, attempts = attempts + 1 WHERE message_id_header = $1`, [
        mail.messageId,
        now.toISOString(),
        match.inviteId,
      ]);
      continue;
    }

    // counters_sent/clarifications_sent/holds_sent are intentionally not
    // written here — they're bumped post-send in outbox.ts's markSent, once
    // the template they gate actually goes out (see its comment).
    await client(
      `UPDATE invitations SET
         phase = COALESCE($2, phase),
         locked_fee = COALESCE($3, locked_fee),
         pending_fee = COALESCE($4, pending_fee),
         escalation_open = COALESCE($5, escalation_open),
         escalation_reason = COALESCE($6, escalation_reason),
         decline_reason = COALESCE($7, decline_reason),
         last_inbound_at = $8,
         flags_json = flags_json || $9::jsonb
       WHERE invite_id = $1`,
      [
        match.inviteId,
        applied.patch.phase ?? null,
        applied.patch.lockedFee ?? null,
        applied.patch.pendingFee ?? null,
        applied.patch.escalationOpen ?? null,
        applied.patch.escalationReason ?? null,
        applied.patch.declineReason ?? null,
        now.toISOString(),
        JSON.stringify({
          ...(applied.patch.condolenceSent ? { condolenceSent: true } : {}),
          ...(applied.patch.calmCloseSent ? { calmCloseSent: true } : {}),
        }),
      ],
    );

    if (applied.suppress) {
      await client(`INSERT INTO suppression (email_norm, reason, source_message_id) VALUES ($1,'opt_out',$2) ON CONFLICT DO NOTHING`, [
        invRow.creator_email.toLowerCase(),
        mail.messageId,
      ]);
    }

    for (const esc of applied.escalationsOpened) {
      await client(
        `INSERT INTO escalations (invite_id, reason, urgent) VALUES ($1,$2,$3)
         ON CONFLICT (invite_id) WHERE status = 'OPEN' DO NOTHING`,
        [match.inviteId, esc.reason, esc.urgent],
      ).catch(() => undefined); // best-effort: a second open issue appends to the same thread (7.5), not modeled here yet
    }

    for (const instr of applied.outboxInstructions) {
      if (instr.template === "hold-clause-append") continue; // appended to the next real template, not sent alone here
      const vars = {
        firstName: invRow.creator_name,
        name: invRow.creator_name,
        campaign: invRow.campaign,
        deliverables: invRow.deliverables,
        deadline: invRow.post_deadline,
        inviteId: match.inviteId,
        ...instr.vars,
      };
      const rendered = renderCreatorTemplate(instr.template as TemplateId, vars as any);
      const n = (invRow[`${budgetKeyFor(instr.template as TemplateId)}_sent`] ?? 0) + 1;
      await enqueueOutbox(client, {
        inviteId: match.inviteId,
        kind: instr.template,
        to: invRow.creator_email,
        subject: rendered.subject,
        body: rendered.body,
        idempotencyKey: `${match.inviteId}:${instr.template}:${n}`,
      });
    }

    await client(`UPDATE messages SET processed_at = $2, invite_id = $3 WHERE message_id_header = $1`, [
      mail.messageId,
      now.toISOString(),
      match.inviteId,
    ]);
    processed++;
  }

  return { processed, imapHealthy: true };
}

/**
 * Step 1.5: open every freshly-ingested invitation still sitting in QUEUED
 * by sending its T01 offer at the standard fee (never the max — PRD 7.3/8.2
 * step 2). ingestRun() only inserts rows as QUEUED; nothing else in the
 * pipeline ever moved them to OFFERED or sent the opening message, so a real
 * upload sat inert forever until this was added — a gap invisible to every
 * test, which all seed their fixtures already in OFFERED. Also sets
 * runs.first_send_at the first time (nothing else in the codebase sets it
 * either, and fireDueTimers/maybeSendSummary/runWatchdog all gate on it
 * being non-null), so a real run's reminder/close timers and summary can
 * fire at all.
 */
async function openQueuedInvitations(client: NeonLike, now: Date, cfg: PipelineTickConfig): Promise<number> {
  const rows = await client(
    `SELECT i.* FROM invitations i JOIN runs r ON r.run_id = i.run_id
     WHERE i.phase = 'QUEUED' AND r.status = 'ACTIVE'`,
    [],
  );
  let opened = 0;
  for (const row of rows) {
    // Reply-by time: the close timer (cfg.timers.closeMin) is the real
    // deadline this system will actually honor, so that's what's quoted
    // rather than an arbitrary one. Asia/Kolkata matches the templates'
    // own hardcoded ₹ currency.
    const replyByAt = new Date(now.getTime() + cfg.timers.closeMin * 60_000);
    const rendered = renderT01({
      firstName: row.creator_name,
      name: row.creator_name,
      campaign: row.campaign,
      deliverables: row.deliverables,
      deadline: row.post_deadline,
      offer: String(row.standard_fee),
      replyBy: replyByAt.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: "Asia/Kolkata" }),
      inviteId: row.invite_id,
    });

    const updated = await client(`UPDATE invitations SET phase = 'OFFERED' WHERE invite_id = $1 AND phase = 'QUEUED' RETURNING invite_id`, [
      row.invite_id,
    ]);
    if (updated.length === 0) continue; // raced with something else; skip rather than double-send

    await enqueueOutbox(client, {
      inviteId: row.invite_id,
      kind: "T01",
      to: row.creator_email,
      subject: rendered.subject,
      body: rendered.body,
      idempotencyKey: `${row.invite_id}:T01`,
    });
    await client(`UPDATE runs SET first_send_at = COALESCE(first_send_at, $2) WHERE run_id = $1`, [row.run_id, now.toISOString()]);
    opened++;
  }
  return opened;
}

function budgetKeyFor(template: TemplateId): string {
  // T07 (reminder) isn't part of TemplateId — renderT07 is a dedicated
  // function (templates.ts), handled directly in fireDueTimers, not here.
  if (template.startsWith("T06")) return "clarifications";
  if (template === "T04") return "counters";
  if (template === "T08") return "holds";
  return "clarifications";
}

/** Step 5: fire due reminder/close timers for every awaiting invitation. */
export async function fireDueTimers(
  client: NeonLike,
  now: Date,
  cfg: PipelineTickConfig,
  imapHealthy: boolean,
): Promise<{ reminders: number; closes: number }> {
  const rows = await client(
    `SELECT i.*, r.first_send_at FROM invitations i JOIN runs r ON r.run_id = i.run_id
     WHERE i.phase IN ('OFFERED','CLARIFYING','COUNTERED') AND i.escalation_open = false AND r.status = 'ACTIVE'`,
    [],
  );
  let reminders = 0;
  let closes = 0;

  for (const row of rows) {
    const lastHumanInbound =
      row.last_inbound_at && row.last_outbound_at && new Date(row.last_inbound_at) > new Date(row.last_outbound_at)
        ? new Date(row.last_inbound_at)
        : null;

    const due = dueTimer(
      {
        phase: row.phase,
        escalationOpen: row.escalation_open,
        lastOutboundAt: row.last_outbound_at ? new Date(row.last_outbound_at) : null,
        lastHumanInboundSinceOutboundAt: lastHumanInbound,
        remindersSent: row.reminders_sent,
      },
      now,
      new Date(row.first_send_at),
      cfg.timers,
    );

    if (due === "reminder") {
      const rendered = renderT07({
        firstName: row.creator_name,
        name: row.creator_name,
        campaign: row.campaign,
        deliverables: row.deliverables,
        deadline: row.post_deadline,
        offer: String(row.locked_fee ?? row.standard_fee),
        inviteId: row.invite_id,
      });
      await enqueueOutbox(client, {
        inviteId: row.invite_id,
        kind: "T07",
        to: row.creator_email,
        subject: rendered.subject,
        body: rendered.body,
        idempotencyKey: `${row.invite_id}:T07:1`,
      });
      // reminders_sent is bumped post-send (outbox.ts's markSent), not here —
      // see its comment: incrementing before the guard re-reads the
      // invitation would make this very send's own budget check see itself
      // as already spent.
      reminders++;
    } else if (due === "close" && imapHealthy) {
      // 11.3: while inbound polling has been failing, a reply may simply not
      // have arrived yet — closing as NO_RESPONSE here would trust silence
      // that isn't trustworthy.
      await client(`UPDATE invitations SET phase = 'NO_RESPONSE', close_at = $2 WHERE invite_id = $1`, [row.invite_id, now.toISOString()]);
      closes++;
    }
  }

  return { reminders, closes };
}

function publicStatusFor(row: any): PublicStatus {
  if (row.escalation_open) return "ESCALATED";
  if (row.phase === "CONFIRMED") return "CONFIRMED";
  if (row.phase === "DECLINED") return "DECLINED";
  return "NO_RESPONSE";
}

/** Step 7: once the hard SLA is reached, close anything still awaiting, then send the summary once. */
export async function maybeSendSummary(client: NeonLike, now: Date, cfg: Pick<TimerConfig, "slaMin">): Promise<boolean> {
  const runs = await client(`SELECT * FROM runs WHERE status = 'ACTIVE' AND first_send_at IS NOT NULL`, []);
  let sent = false;

  for (const run of runs) {
    if (!hardSlaDue(new Date(run.first_send_at), now, cfg)) continue;

    await client(
      `UPDATE invitations SET phase = 'NO_RESPONSE', close_at = $2
       WHERE run_id = $1 AND phase IN ('OFFERED','CLARIFYING','COUNTERED') AND escalation_open = false`,
      [run.run_id, now.toISOString()],
    );

    const invRows = await client(`SELECT invite_id, phase, locked_fee, escalation_open FROM invitations WHERE run_id = $1 ORDER BY invite_id`, [
      run.run_id,
    ]);
    const lines: SummaryLine[] = invRows.map((r) => ({
      inviteId: r.invite_id,
      status: publicStatusFor(r),
      fee: r.escalation_open ? null : r.phase === "CONFIRMED" ? r.locked_fee : null,
    }));
    const body = renderSummaryBody(lines);

    const inserted = await client(
      `INSERT INTO outbox (invite_id, kind, "to", subject, body, idempotency_key, status)
       VALUES (NULL, 'summary', $1, 'Creator outreach summary', $2, $3, 'PENDING')
       ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
      [run.uploader, body, `${run.run_id}:SUMMARY`],
    );
    if (inserted.length > 0) {
      await client(`UPDATE runs SET status = 'SUMMARISED', summary_sent_at = $2 WHERE run_id = $1`, [run.run_id, now.toISOString()]);
      sent = true;
    }
  }

  return sent;
}

export interface PipelineTickResult {
  invitationsOpened: number;
  messagesProcessed: number;
  remindersSent: number;
  closesApplied: number;
  summarySent: boolean;
  outboxFlushed: number;
}

export async function runPipelineTick(params: {
  client: NeonLike;
  transport: Transport;
  clock: Clock;
  config: PipelineTickConfig;
  /** The LLM chain's resolver (src/reading, M5). Omit to force the rules-only fallback (e.g. in tests). */
  modelResolver?: ModelResolver;
}): Promise<PipelineTickResult> {
  const { client, transport, clock, config, modelResolver } = params;
  const now = clock.now();

  const invitationsOpened = await openQueuedInvitations(client, now, config);
  const { processed: messagesProcessed, imapHealthy } = await processInbound(client, transport, now, modelResolver);
  const { reminders, closes } = await fireDueTimers(client, now, config, imapHealthy);
  const summarySent = await maybeSendSummary(client, now, config.timers);
  await runWatchdog(client, now, config.operatorEmail);
  await checkEscalationAccounting(client, now, config.operatorEmail);

  const flush = await flushOutboxOnce({
    client,
    transport,
    now,
    resolveGuardContext: async (row) => buildGuardContext(client, row, now, config),
  });

  return {
    invitationsOpened,
    messagesProcessed,
    remindersSent: reminders,
    closesApplied: closes,
    summarySent,
    outboxFlushed: flush.sent + flush.reconciledAsSent,
  };
}

async function buildGuardContext(client: NeonLike, row: { invite_id: string | null; kind: string }, now: Date, config: PipelineTickConfig): Promise<GuardContext> {
  let invitation: InvitationSnapshot | undefined;
  let runHalted = false;
  let isHandledEscalation = false;
  let otherInvitationIdentifiers: string[] = [];

  if (row.invite_id) {
    const rows = await client(`SELECT * FROM invitations WHERE invite_id = $1`, [row.invite_id]);
    if (rows.length > 0) {
      const r = rows[0];
      invitation = {
        inviteId: r.invite_id,
        creatorEmail: r.creator_email,
        managerEmail: r.manager_email,
        phase: r.phase as Phase,
        maxFee: r.max_fee,
        offerOnTable: r.locked_fee ?? (r.phase === "COUNTERED" ? r.max_fee : r.standard_fee),
        lockedFee: r.locked_fee,
        creatorVerifiedFigure: null,
        countersSent: r.counters_sent,
        clarificationsSent: r.clarifications_sent,
        remindersSent: r.reminders_sent,
        holdsSent: r.holds_sent,
        outboundCount: r.outbound_count,
      };

      const runRows = await client(`SELECT status FROM runs WHERE run_id = $1`, [r.run_id]);
      runHalted = runRows.length > 0 && runRows[0].status === "HALTED";

      // HANDLE leaves the escalation's status as OPEN ("the status stays
      // ESCALATED", 7.5) — it's `decision`, not `status`, that records it.
      const escRows = await client(`SELECT decision FROM escalations WHERE invite_id = $1 AND decision = 'HANDLE' LIMIT 1`, [row.invite_id]);
      isHandledEscalation = escRows.length > 0;

      const otherRows = await client(`SELECT creator_name, campaign FROM invitations WHERE run_id = $1 AND invite_id <> $2`, [
        r.run_id,
        row.invite_id,
      ]);
      // An identifier that happens to equal THIS invitation's own campaign
      // or creator name isn't a leak of someone else's data — it's the
      // ordinary case of one campaign inviting many creators (every
      // invitation in that run legitimately shares the campaign name, and
      // every message legitimately names its own creator). Without this
      // exclusion, G14 would block literally every message in any run with
      // more than one invitation under the same campaign — the common case,
      // not an edge case.
      const ownCampaign = String(r.campaign ?? "").toLowerCase();
      const ownCreatorName = String(r.creator_name ?? "").toLowerCase();
      otherInvitationIdentifiers = otherRows
        .flatMap((o) => [o.creator_name, o.campaign])
        .filter((id): id is string => Boolean(id))
        .filter((id) => id.toLowerCase() !== ownCampaign && id.toLowerCase() !== ownCreatorName);
    }
  }

  const sentRows = await client(`SELECT idempotency_key, sent_at FROM outbox WHERE status = 'SENT'`, []);
  const last24h = sentRows.filter((r) => r.sent_at && now.getTime() - new Date(r.sent_at).getTime() < 24 * 3_600_000);

  return {
    sendMode: config.sendMode,
    sandboxAllowlist: config.sandboxAllowlist,
    suppressedEmails: new Set((await client(`SELECT email_norm FROM suppression`, [])).map((r) => r.email_norm)),
    alreadySentIdempotencyKeys: new Set(sentRows.map((r) => r.idempotency_key)),
    runHalted,
    globalKillSwitch: config.globalHalt,
    quota24h: { count: last24h.length, stop: config.sendQuotaStop },
    outboundCap: config.outboundCap,
    budgetCaps: { clarificationCap: 1, reminderCap: 1, counterCap: 1, holdCap: 1 },
    invitation,
    isHandledEscalation,
    otherInvitationIdentifiers,
    allowedUploaders: config.uploaders,
    operatorEmail: config.operatorEmail,
  };
}
