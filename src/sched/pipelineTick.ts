// Wires the tested pipeline pieces (clean/classify/threadMatch/verify/
// reconcile/decide/applyActions, timers, outbox) against the real store and
// transport (PRD section 4, steps 2-7). This is the one module in M4 that
// trades some of those pieces' unit-level rigor for actually being wired
// together end to end; see README for the gaps this still leaves (ambiguous
// thread matches go to the operator rather than T06c; the LLM chain is
// wired by runTickOnce, or the rules-only fallback (8.4) when LLM_CHAIN=none;
// real IMAP roster-ingest-by-email isn't built, only the M1 CLI path).

import type { Clock } from "../clock.js";
import type { Transport } from "../mail/transport.js";
import { matchThread } from "../pipeline/threadMatch.js";
import { processMessage } from "../pipeline/processMessage.js";
import { applyActions } from "../pipeline/applyActions.js";
import { dueTimer, hardSlaDue, withinLateReplyWindow, type TimerConfig } from "./timers.js";
import { renderCreatorTemplate, renderT01, renderT07, renderT08, renderT08HoldClause, renderT09, renderT10, creatorSubject, formatDeadline, friendlyFirstName, insertBeforeSignoff, withAck, isTemplateWord, budgetFieldFor } from "../outbound/templates.js";
import { ACK_TEMPLATES, type AckResolver } from "../reading/ack.js";
import { renderEscalationBody, escalationSubject } from "../report/escalation.js";
import { parseManagerCommand } from "../pipeline/managerCommands.js";
import { verifyManagerCommandSender } from "../pipeline/verify.js";
import { CLOSED_TEXT, COMMAND_HELP_TEXT, CONFIRMED_CHANGE_TEXT, NEEDS_A_PERSON_TEXT, NOTHING_TO_LOCK_TEXT, operatorAlertSubject, renderOperatorAlertBody } from "../report/manager.js";
import { enqueueOutbox, flushOutboxOnce } from "../outbound/outbox.js";
import { renderSummaryBody, renderUpdateBody, type SummaryLine, type PublicStatus } from "../report/summary.js";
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
  /** When true, the creator and manager addresses of the invitation being sent are allowed in sandbox mode (the uploaded roster is the allowlist). */
  trustRoster?: boolean;
  operatorEmail: string;
  /** The process-wide kill switch (GLOWLEAF_HALT / `glowleaf halt`) — distinct from a single run's HALTED status. */
  globalHalt: boolean;
  sendQuotaStop: number;
  uploaders: string[];
}

/** A reply that was stored but never finished is taken up again, this many times in all. */
const MAX_ATTEMPTS = 3;
/** No new reply is started after this long, so a tick is never killed half-way through one. */
const PROCESS_BUDGET_MS = 30_000;

/**
 * The fee the creator is being asked to accept: the locked one if there is one, otherwise the standard fee until
 * the one counter at the best offer has gone out, and the best offer from then on, whatever the phase becomes.
 */
export function offerOnTable(row: any): number {
  return row.locked_fee ?? (row.counters_sent > 0 || row.phase === "COUNTERED" ? row.max_fee : row.standard_fee);
}

function toInvitationState(row: any, now: Date, lateReplyHours: number): InvitationState {
  const closed = row.phase === "DECLINED" || row.phase === "NO_RESPONSE";
  // Closed with no record of when counts as long ago, so the window is never open for ever.
  const windowShut = !row.close_at || !withinLateReplyWindow(new Date(row.close_at), now, { lateReplyHours });
  // A reopened invitation keeps the close it came from; once that window passes it is closed again.
  const lapsed = ["OFFERED", "CLARIFYING", "COUNTERED"].includes(row.phase) && Boolean(row.close_at) && windowShut && !row.escalation_open;
  const lateWindowClosed = closed ? windowShut : lapsed;
  return {
    phase: lapsed ? "NO_RESPONSE" : row.phase,
    standardFee: row.standard_fee,
    maxFee: row.max_fee,
    offerFee: offerOnTable(row),
    declineReason: row.decline_reason ?? null,
    lateWindowClosed,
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


function topicLabelFromReason(reason: string | null | undefined): string {
  // The label is spliced into the manager's command menu ("... is not possible") and the creator-facing
  // hold/decline notes, so a reason that is not a topic must not be read out as one.
  if (reason === "FEE_CHANGE_AFTER_CONFIRM") return "the fee change";
  if (reason === "DISPUTE") return "the change to the confirmed deal";
  if (reason === "UNVERIFIED_SENDER" || reason === "AGENT_ERROR") return "that";
  const t = (reason ?? "").split(":")[1] ?? reason ?? "that";
  return t.toLowerCase().replace(/_/g, " ") || "that";
}

function reasonInWords(reason: string): string {
  if (reason === "AGENT_ERROR") return "The agent hit an error reading this reply, so it did not respond.";
  if (reason === "FEE_CHANGE_AFTER_CONFIRM") return "The creator asked to change the fee after it was confirmed. Nothing was changed or sent.";
  if (reason === "DISPUTE") return "The creator wants to change or pull out of a confirmed deal. Nothing was changed or sent.";
  if (reason === "TAX_TERM") return "The creator raised a tax term (GST/TDS/net), which the brief does not cover.";
  if (reason === "INFO_REQUEST") return "The creator asked a question the agent is not allowed to answer.";
  if (reason.startsWith("EXTRA_TERM")) return `The creator raised an extra term (${topicLabelFromReason(reason)}) that needs your call.`;
  return `The reply needs a human decision (${reason.toLowerCase().replace(/[_:]/g, " ")}).`;
}

/** On a confirmed deal PROCEED may approve an extra ask or a question, never a withdrawal, dispute or safety matter. */
function proceedCanApprove(reason: string | null | undefined): boolean {
  return !reason || reason.startsWith("EXTRA_TERM") || reason === "TAX_TERM" || reason === "INFO_REQUEST";
}

/** Matters the manager must hear about even when an escalation is already open for something milder. */
const SERIOUS_REASONS = new Set(["DISPUTE", "FEE_CHANGE_AFTER_CONFIRM", "SAFETY", "LEGAL_OR_COMPLIANCE", "THIRD_PARTY", "PAYMENT_ROUTE"]);

/** Opens (at most one) OPEN escalation for an invitation and emails the manager the M2 brief, in a thread whose root we remember. */
async function openEscalationAndNotify(
  client: NeonClient,
  invRow: any,
  esc: { reason: string; urgent: boolean },
  creatorWords: string,
  alreadyTold: "nothing" | "a holding note" | "the offer restated",
  now: Date,
): Promise<void> {
  const ins = await client(
    `INSERT INTO escalations (invite_id, reason, urgent) VALUES ($1,$2,$3)
     ON CONFLICT (invite_id) WHERE status = 'OPEN' DO NOTHING RETURNING id`,
    [invRow.invite_id, esc.reason, esc.urgent],
  );
  let escalationId: number | undefined = ins[0]?.id;
  if (escalationId === undefined) {
    const [open] = await client(`SELECT id, reason, thread_root_message_id FROM escalations WHERE invite_id = $1 AND status = 'OPEN'`, [invRow.invite_id]);
    if (!open) return;
    const worse = SERIOUS_REASONS.has(esc.reason) && open.reason !== esc.reason;
    const raise = () => client(`UPDATE escalations SET reason = $2 WHERE invite_id = $1 AND status = 'OPEN' AND reason <> $2 RETURNING id`, [invRow.invite_id, esc.reason]);
    if (open.thread_root_message_id) {
      // Already open and briefed. A more serious matter is added to the same thread and replaces the reason on file
      // (7.5), in that order: a tick that dies between the two sends the notice again under the same key.
      if (!worse) return;
      await enqueueOutbox(client, {
        inviteId: invRow.invite_id,
        kind: "M7",
        to: invRow.manager_email,
        subject: `Re: ${escalationSubject(invRow.invite_id, false)}`,
        body: `Something new on this one. ${reasonInWords(esc.reason)}\nPlease read the creator's latest message before replying.`,
        idempotencyKey: `${invRow.invite_id}:M7:${open.id}:${esc.reason}`,
      });
      await raise();
      return;
    }
    // Opened, but the brief or its thread was never saved: carry on and send it, under the same key.
    if (worse) await raise();
    escalationId = open.id;
  }

  const position = offerOnTable(invRow);
  const sentAt = invRow.last_outbound_at
    ? new Date(invRow.last_outbound_at).toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true, timeZone: "Asia/Kolkata" })
    : "n/a";
  const body = renderEscalationBody({
    urgent: esc.urgent,
    name: invRow.creator_name,
    creatorId: invRow.creator_id,
    niche: "n/a",
    creatorEmail: invRow.creator_email,
    campaign: invRow.campaign,
    deliverables: invRow.deliverables,
    deadline: formatDeadline(invRow.post_deadline),
    standardFee: invRow.standard_fee,
    maxFee: invRow.max_fee,
    position,
    positionSentAt: sentAt,
    reasonInWords: reasonInWords(esc.reason),
    creatorWords,
    alreadyTold,
    pendingFee: invRow.pending_fee ?? null,
    topicLabel: topicLabelFromReason(esc.reason),
  });
  const { messageId } = await enqueueOutbox(client, {
    inviteId: invRow.invite_id,
    kind: "M2",
    to: invRow.manager_email,
    subject: escalationSubject(invRow.invite_id, false),
    body,
    idempotencyKey: `${invRow.invite_id}:M2:${escalationId}`,
  });
  await client(`UPDATE escalations SET thread_root_message_id = $2 WHERE id = $1`, [escalationId, messageId]);
}

type NeonClient = NeonLike;

/**
 * The message-ids a reply is "in reply to", widened through our own stored
 * mail. Only rows that are ours (outbound) or from the replying manager are
 * followed, so a creator's mail can never bridge a chain to an escalation.
 */
async function expandThreadIds(client: NeonClient, start: string[], managerFrom: string): Promise<string[]> {
  const seen = new Set(start);
  let frontier = [...start];
  for (let depth = 0; depth < 4 && frontier.length > 0; depth++) {
    const rows = await client(
      `SELECT in_reply_to, "references" FROM messages
        WHERE message_id_header = ANY($1::text[]) AND (direction = 'outbound' OR lower("from") = $2)`,
      [frontier, managerFrom],
    );
    const next: string[] = [];
    for (const r of rows) {
      for (const id of `${r.in_reply_to ?? ""} ${r.references ?? ""}`.match(/<[^<>\s]+>/g) ?? []) {
        if (!seen.has(id)) {
          seen.add(id);
          next.push(id);
        }
      }
    }
    frontier = next;
  }
  return [...seen];
}

/**
 * A reply from an invitation's manager inside its escalation thread (7.5, C13/C14):
 * PROCEED / DECLINE_EXTRA / DROP / HANDLE on the first line. Returns true when the
 * message was a manager message (acted on, refused or answered with help), so the
 * caller does not also treat it as creator mail.
 */
async function handleManagerMessage(client: NeonClient, mail: any, now: Date): Promise<boolean> {
  const escRows = await client(
    `SELECT e.id, e.invite_id, e.reason, e.status, e.thread_root_message_id, i.manager_email
       FROM escalations e JOIN invitations i ON i.invite_id = e.invite_id
      WHERE lower(i.manager_email) = $1`,
    [String(mail.from).toLowerCase()],
  );
  if (escRows.length === 0) return false;

  // A real mail client lists the whole chain in References, but some clients
  // (and the Gmail API) list only the message they answered. So the chain is
  // followed through messages WE stored from this thread (our own mail, and
  // this manager's earlier replies) until it reaches the root or runs out.
  const ids = await expandThreadIds(
    client,
    [mail.inReplyTo, ...String(mail.references ?? "").split(/\s+/)].filter(Boolean) as string[],
    String(mail.from).toLowerCase(),
  );
  const esc = escRows.find((e) => e.thread_root_message_id && ids.includes(e.thread_root_message_id));
  if (!esc) return false; // not inside an escalation thread: no authority from content alone
  // The manager already decided this one (or it was closed some other way). A repeated or late
  // command is not a creator message and must not open a fresh "unverified sender" escalation.
  if (esc.status !== "OPEN") return true;

  const ok = verifyManagerCommandSender({
    from: mail.from,
    managerEmail: esc.manager_email,
    threadRootMessageId: undefined,
    inReplyTo: mail.inReplyTo,
    references: ids.join(" "),
    escalationThreadRootMessageId: esc.thread_root_message_id,
    authenticationResults: mail.headers?.["authentication-results"],
  });
  if (!ok) return true; // spoofed or off-thread: ignored, recorded

  let text = "";
  try {
    text = cleanMessage({ bodyText: mail.bodyText });
  } catch {
    text = "";
  }
  const cmd = parseManagerCommand(text);
  if (!cmd) {
    await enqueueOutbox(client, {
      inviteId: esc.invite_id,
      kind: "M7",
      to: mail.from,
      subject: `Re: ${escalationSubject(esc.invite_id, false)}`,
      body: COMMAND_HELP_TEXT,
      idempotencyKey: `${mail.messageId}:M7`,
    });
    return true;
  }

  const invRows = await client(`SELECT * FROM invitations WHERE invite_id = $1`, [esc.invite_id]);
  const inv = invRows[0];
  if (!inv) return true;
  const topicLabel = topicLabelFromReason(esc.reason);
  const base = {
    firstName: inv.creator_name,
    name: inv.creator_name,
    campaign: inv.campaign,
    deliverables: inv.deliverables,
    deadline: formatDeadline(inv.post_deadline),
    inviteId: inv.invite_id,
    topicLabel,
  };
  const close = (decision: string) =>
    client(`UPDATE escalations SET status = 'CLOSED', decision = $2, decided_at = $3 WHERE id = $1`, [esc.id, decision, now.toISOString()]);

  if (cmd === "HANDLE") {
    // Status stays OPEN ("the status stays ESCALATED", 7.5): decision records it, and the guard stops creator mail.
    await client(`UPDATE escalations SET decision = 'HANDLE', decided_at = $2 WHERE id = $1`, [esc.id, now.toISOString()]);
  } else if (cmd === "DROP") {
    await client(
      `UPDATE invitations SET phase = 'DECLINED', decline_reason = 'MANAGER_DROP', escalation_open = false, close_at = $2 WHERE invite_id = $1`,
      [inv.invite_id, now.toISOString()],
    );
    await close("DROP");
  } else if (cmd === "DECLINE_EXTRA") {
    await client(`UPDATE invitations SET escalation_open = false, pending_fee = NULL WHERE invite_id = $1`, [inv.invite_id]);
    const r = renderT10({ ...base, offer: String(offerOnTable(inv)), confirmed: inv.phase === "CONFIRMED" } as any);
    await enqueueOutbox(client, { inviteId: inv.invite_id, kind: "T10", to: inv.creator_email, subject: r.subject, body: r.body, idempotencyKey: `${inv.invite_id}:T10:${esc.id}` });
    // Closed last: a tick that dies before this finds the escalation still open and applies the command again.
    await close("DECLINE_EXTRA");
  } else if (cmd === "PROCEED") {
    // One gate for both ways of confirming: never a closed invitation, and never over a matter that needs a person
    // (judged on the latest reason as well as the one the escalation opened with).
    const closed = inv.phase === "DECLINED" || inv.phase === "NO_RESPONSE";
    const approvable = !closed && proceedCanApprove(esc.reason) && proceedCanApprove(inv.escalation_reason);
    if (approvable && inv.phase === "CONFIRMED") {
      // The fee is already locked: PROCEED approves what they asked about, and the team follows up.
      await client(`UPDATE invitations SET escalation_open = false WHERE invite_id = $1`, [inv.invite_id]);
      const r = renderT09({ ...base, fee: String(inv.locked_fee) } as any);
      await enqueueOutbox(client, { inviteId: inv.invite_id, kind: "T09", to: inv.creator_email, subject: r.subject, body: r.body, idempotencyKey: `${inv.invite_id}:T09:${esc.id}` });
      await close("PROCEED");
    } else if (approvable && inv.pending_fee != null && inv.pending_fee <= inv.max_fee) {
      await client(
        `UPDATE invitations SET phase = 'CONFIRMED', locked_fee = pending_fee, pending_fee = NULL, escalation_open = false WHERE invite_id = $1`,
        [inv.invite_id],
      );
      await recordConfirmation(client, inv.invite_id, "manager", { message_id: mail.messageId, quote: firstChars(wellFormed(text), 500), fee: inv.pending_fee });
      const r = renderT09({ ...base, fee: String(inv.pending_fee) } as any);
      await enqueueOutbox(client, { inviteId: inv.invite_id, kind: "T09", to: inv.creator_email, subject: r.subject, body: r.body, idempotencyKey: `${inv.invite_id}:T09:${esc.id}` });
      await close("PROCEED");
    } else {
      // 7.5: PROCEED cannot act here. Say why and leave the escalation open, so the deal is not left looking
      // handled while nothing was sent.
      await enqueueOutbox(client, {
        inviteId: esc.invite_id,
        kind: "M7",
        to: mail.from,
        subject: `Re: ${escalationSubject(esc.invite_id, false)}`,
        body: closed ? CLOSED_TEXT : inv.phase === "CONFIRMED" ? CONFIRMED_CHANGE_TEXT : approvable ? NOTHING_TO_LOCK_TEXT : NEEDS_A_PERSON_TEXT,
        idempotencyKey: `${mail.messageId}:CANNOT_PROCEED`,
      });
    }
  }
  return true;
}

/** Postgres refuses half an emoji (a lone surrogate), in text and in jsonb. */
const wellFormed = (s: string) => s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
const firstChars = (s: string, n: number) => Array.from(s).slice(0, n).join("");

async function queueReply(client: NeonLike, retried: boolean, row: Parameters<typeof enqueueOutbox>[1]): Promise<void> {
  const { inserted } = await enqueueOutbox(client, row);
  // The guard may have refused it while the invitation had not yet moved to match. It is checked again before sending.
  if (!inserted && retried) await client(`UPDATE outbox SET status = 'PENDING' WHERE idempotency_key = $1 AND status = 'BLOCKED'`, [row.idempotencyKey]);
}

/** PRD A8: every confirmation keeps the words and the message it rests on. */
async function recordConfirmation(client: NeonLike, inviteId: string, actor: "creator" | "manager", evidence: Record<string, unknown>): Promise<void> {
  await client(`INSERT INTO events (invite_id, actor, type, evidence_json) VALUES ($1,$2,'CONFIRMED',$3::jsonb)`, [
    inviteId,
    actor,
    JSON.stringify(evidence),
  ]);
}

export interface ProcessInboundResult {
  processed: number;
  /** Fetched replies left for the next tick because this one ran long. */
  deferred?: number;
  /** How many new emails the mailbox returned this tick (count only). */
  fetched?: number;
  /** Mail the safety sweep found that the UID cursor had never returned (spam-filed or skipped). */
  recovered?: number;
  sweep?: string[];
  /** Why the mailbox read failed (message only, never credentials), when imapHealthy is false. */
  imapError?: string;
  /** Coarse, non-sensitive category of the failure (safe to expose in the tick response). */
  imapErrorKind?: "auth" | "network" | "other";
  /** False when transport.fetchNew() itself threw — IMAP down (11.3): "timers keep running, but closing an invitation as NO_RESPONSE is suppressed... because silence cannot be trusted." */
  imapHealthy: boolean;
}

/** Steps 3-4: fetch replies, dedupe, process each one, apply in one update. */
export async function processInbound(
  client: NeonLike,
  transport: Transport,
  now: Date,
  modelResolver?: ModelResolver,
  operatorEmail?: string,
  ackResolver?: AckResolver,
  lateReplyHours = 24,
): Promise<ProcessInboundResult> {
  let inbound;
  try {
    inbound = await transport.fetchNew();
  } catch (err) {
    const e = err as { message?: string; responseText?: string; code?: string };
    const detail = [e.code, e.responseText, e.message].filter(Boolean).join(" | ").slice(0, 300);
    const lower = detail.toLowerCase();
    const imapErrorKind: "auth" | "network" | "other" =
      /auth|credential|password|login|invalid/.test(lower) ? "auth"
      : /econn|enotfound|etimedout|timeout|network|socket|eai_again/.test(lower) ? "network"
      : "other";
    return { processed: 0, imapHealthy: false, imapError: detail || "unknown mailbox error", imapErrorKind };
  }
  let processed = 0;
  let deferred = 0;
  const startedAt = Date.now();

  // The kill switch (11.4: a STOP from an uploader or manager, "in any thread") is applied across everything
  // fetched before anything else: it must not wait behind a long queue for a later tick.
  for (const mail of inbound) {
    try {
      if (!isStopCommand(cleanMessage({ bodyText: mail.bodyText }))) continue;
    } catch {
      continue; // unreadable: handled per message below
    }
    const done = await client(`SELECT 1 FROM messages WHERE message_id_header = $1 AND processed_at IS NOT NULL`, [mail.messageId]);
    if (done.length > 0) continue; // an old STOP read again must not halt a newer run
    // A confirmation already queued for this message proves it was applied, even if the tick died before saying so.
    const applied = await client(`SELECT 1 FROM outbox WHERE idempotency_key = $1`, [`${mail.messageId}:HALT`]);
    if (applied.length === 0) {
      if ((await haltRunForSender(client, mail.from, now, mail.headers["authentication-results"])).length === 0) continue;
      await enqueueOutbox(client, {
        inviteId: null,
        kind: "halt",
        to: mail.from,
        subject: HALT_SUBJECT,
        body: renderHaltBody(mail.from, now.toISOString()),
        idempotencyKey: `${mail.messageId}:HALT`,
      });
    }
    // Marked done at once, so the loop below only moves the cursor past it.
    await client(
      `INSERT INTO messages (direction, message_id_header, "from", "to", subject, received_at, processed_at)
       VALUES ('inbound', $1, $2, $3, $4, $5, $5)
       ON CONFLICT (message_id_header) DO UPDATE SET processed_at = $5`,
      [mail.messageId, mail.from, mail.to, mail.subject, now.toISOString()],
    );
    processed++;
  }

  for (const [index, mail] of inbound.entries()) {
    // What is left is not stored or marked read, so the next tick fetches it again.
    if (index > 0 && Date.now() - startedAt > PROCESS_BUDGET_MS) {
      deferred = inbound.length - index;
      break;
    }
    const inserted = await client(
      `INSERT INTO messages (direction, message_id_header, in_reply_to, "references", "from", "to", subject, received_at)
       VALUES ('inbound', $1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (message_id_header) DO NOTHING RETURNING id`,
      [mail.messageId, mail.inReplyTo ?? null, mail.references ?? null, mail.from, mail.to, mail.subject, now.toISOString()],
    );
    // The row holds no body, so the mailbox is the only copy of what they wrote. The read cursor therefore moves
    // past a message only once it is finished (`finished` below): a tick that dies part-way fetches it again.
    const finished = () => transport.confirmProcessed?.(mail.cursorToken);

    const retried = inserted.length === 0;
    let matchedBefore: string | undefined;
    if (retried) {
      // Seen before (A10). Only one that never finished (the tick died part-way) is taken up again.
      const again = await client(
        `UPDATE messages SET attempts = attempts + 1
          WHERE message_id_header = $1 AND direction = 'inbound' AND processed_at IS NULL AND attempts < $2 RETURNING id, invite_id`,
        [mail.messageId, MAX_ATTEMPTS],
      );
      if (again.length === 0) {
        const done = await client(`SELECT 1 FROM messages WHERE message_id_header = $1 AND processed_at IS NOT NULL`, [mail.messageId]);
        if (done.length === 0 && operatorEmail) {
          // Out of attempts: give up on it, but say so, or it vanishes without anyone knowing (PRD 8.1 step 1).
          await enqueueOutbox(client, {
            inviteId: null,
            kind: "M5",
            to: operatorEmail,
            subject: operatorAlertSubject("a reply could not be processed"),
            body: renderOperatorAlertBody({
              whatFailed: `A message from ${mail.from} failed ${MAX_ATTEMPTS} times and was set aside (subject: ${mail.subject})`,
              since: now.toISOString(),
              affectedRunsAndInvitations: [],
              whatAgentIsDoing: "Nothing automatic. Please read it in the mailbox and answer it by hand.",
            }),
            idempotencyKey: `${mail.messageId}:QUARANTINED`,
          });
          await client(`UPDATE messages SET processed_at = $2 WHERE message_id_header = $1`, [mail.messageId, now.toISOString()]);
        }
        await finished();
        continue;
      }
      matchedBefore = again[0].invite_id ?? undefined;
    }

    // A manager's PROCEED / DECLINE_EXTRA / DROP / HANDLE reply inside an escalation thread (7.5).
    try {
      if (await handleManagerMessage(client, mail, now)) {
        await client(`UPDATE messages SET processed_at = $2 WHERE message_id_header = $1`, [mail.messageId, now.toISOString()]);
        await finished();
        processed++;
        continue;
      }
    } catch {
      // The command was not applied. Leave it and what follows for the next tick rather than treating it as an
      // ordinary reply, which would mark it done and lose it.
      deferred = inbound.length - index;
      break;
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

    // Matched once: by a retry the first invitation may be closed, and a fresh match could land on another one.
    const match = matchedBefore
      ? { kind: "matched" as const, inviteId: matchedBefore }
      : matchThread(
          { inReplyTo: mail.inReplyTo, references: mail.references, subject: mail.subject, from: mail.from },
          { outboundMessageIdToInvite, openInvitationsForSender },
        );

    if (match.kind !== "matched") {
      // Ambiguous or no open invitation: recorded, not acted on. An ambiguous
      // one (several open invitations, no usable thread signal) is a real
      // creator waiting for an answer, so the operator is told rather than
      // the reply silently sitting in the table.
      if (match.kind === "ambiguous" && operatorEmail) {
        await enqueueOutbox(client, {
          inviteId: null,
          kind: "M5",
          to: operatorEmail,
          subject: operatorAlertSubject("ambiguous creator reply"),
          body: renderOperatorAlertBody({
            whatFailed: `A reply from ${mail.from} could not be tied to one invitation (subject: ${mail.subject})`,
            since: now.toISOString(),
            affectedRunsAndInvitations: match.candidateInviteIds,
            whatAgentIsDoing: "Nothing automatic: the reply was recorded but not answered. Please reply to the creator directly.",
          }),
          idempotencyKey: `${mail.messageId}:AMBIGUOUS`,
        });
      }
      await client(`UPDATE messages SET processed_at = $2 WHERE message_id_header = $1`, [mail.messageId, now.toISOString()]);
      await finished();
      continue;
    }

    const invRows = await client(`SELECT * FROM invitations WHERE invite_id = $1`, [match.inviteId]);
    if (invRows.length === 0) {
      // matchThread named an invite_id that doesn't actually exist — mark it
      // handled so it isn't refetched forever; nothing more to act on.
      await client(`UPDATE messages SET processed_at = $2 WHERE message_id_header = $1`, [mail.messageId, now.toISOString()]);
      await finished();
      continue;
    }
    const invRow = invRows[0];
    await client(`UPDATE messages SET invite_id = $2 WHERE message_id_header = $1`, [mail.messageId, match.inviteId]);
    const invitation = toInvitationState(invRow, now, lateReplyHours);

    // Per-message isolation (11.3 "any unexpected exception during a
    // message: caught per message; the invitation escalates AGENT_ERROR;
    // the loop continues"). cleanMessage() fails closed (throws) on
    // unparseable markup rather than guessing, which this catches — a
    // simplified, escalate-on-first-failure version of the fuller
    // 3-attempts-then-quarantine design in 8.1 step 1.
    let applied: ReturnType<typeof applyActions>;
    let cleanText = "";
    let humanVerified = false; // only a verified human sender's own words may be warmed up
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
        deliverables: String(invRow.deliverables ?? ""),
      });
      cleanText = wellFormed(result.cleanText);
      humanVerified = result.senderVerified && result.sourceKind === "human";
      applied = applyActions(invitation, result.actions);
    } catch {
      await client(`UPDATE invitations SET escalation_open = true, escalation_reason = 'AGENT_ERROR' WHERE invite_id = $1`, [match.inviteId]);
      await openEscalationAndNotify(client, invRow, { reason: "AGENT_ERROR", urgent: false }, "(the reply could not be read)", "nothing", now);
      await client(`UPDATE messages SET processed_at = $2, invite_id = $3, attempts = attempts + 1 WHERE message_id_header = $1`, [
        mail.messageId,
        now.toISOString(),
        match.inviteId,
      ]);
      await finished();
      continue;
    }

    const holdOnly = applied.outboxInstructions.some((i) => i.template === "hold-clause-append");
    const sendsRealTemplate = applied.outboxInstructions.some((i) => i.template !== "hold-clause-append");
    const alreadyTold = holdOnly ? "a holding note" : sendsRealTemplate ? "the offer restated" : "nothing";
    const freshInv = { ...invRow, ...(applied.patch.pendingFee != null ? { pending_fee: applied.patch.pendingFee } : {}) };
    for (const esc of applied.escalationsOpened) {
      await openEscalationAndNotify(client, freshInv, esc, cleanText, alreadyTold, now);
    }

    // The one personal sentence the model may add (layer 3). Asked for only when a template that replies to the
    // creator is going out; any failure, refusal or invalid answer just means the template goes out as written.
    let ack: string | null = null;
    if (ackResolver && humanVerified && applied.outboxInstructions.some((i) => ACK_TEMPLATES.has(String(i.template)))) {
      ack = await ackResolver(cleanText).catch(() => null);
    }

    for (const instr of applied.outboxInstructions) {
      if (instr.template === "hold-clause-append") {
        // A holding note on its own only when no other creator email carries it.
        if (sendsRealTemplate) continue;
        const topic = topicLabelFromReason(String((instr.vars as any)?.topic ?? ""));
        const n = (invRow.holds_sent ?? 0) + 1;
        const hold = renderT08({
          firstName: invRow.creator_name,
          name: invRow.creator_name,
          campaign: invRow.campaign,
          deliverables: invRow.deliverables,
          deadline: invRow.post_deadline,
          inviteId: match.inviteId,
          topicLabel: topic,
        } as any);
        await queueReply(client, retried, {
          inviteId: match.inviteId,
          kind: "T08",
          to: invRow.creator_email,
          subject: hold.subject,
          body: hold.body,
          idempotencyKey: `${match.inviteId}:T08:${n}`,
        });
        continue;
      }
      const vars = {
        firstName: invRow.creator_name,
        name: invRow.creator_name,
        campaign: invRow.campaign,
        deliverables: invRow.deliverables,
        deadline: invRow.post_deadline,
        inviteId: match.inviteId,
        // The fee currently on the table: what T06/T13/T14 restate to the creator.
        offer: String(offerOnTable(invRow)),
        confirmed: invRow.phase === "CONFIRMED",
        ...instr.vars,
      };
      const rendered = renderCreatorTemplate(instr.template as TemplateId, vars as any);
      if (ack && ACK_TEMPLATES.has(String(instr.template))) {
        rendered.body = withAck(rendered.body, ack);
        ack = null; // at most one per reply, even if several templates were queued
      }
      const holdInstr = applied.outboxInstructions.find((i) => i.template === "hold-clause-append");
      if (holdInstr) {
        const clause = renderT08HoldClause({
          topicLabel: topicLabelFromReason(String((holdInstr.vars as any)?.topic ?? "")),
          inviteId: match.inviteId,
        });
        rendered.body = insertBeforeSignoff(rendered.body, clause);
      }
      const n = (invRow[`${budgetKeyFor(instr.template as TemplateId)}_sent`] ?? 0) + 1;
      await queueReply(client, retried, {
        inviteId: match.inviteId,
        kind: instr.template,
        to: invRow.creator_email,
        subject: rendered.subject,
        body: rendered.body,
        // A budgeted template goes once per allowance. The others answer this message, so a later question of
        // the same kind is not swallowed as a duplicate of the first.
        idempotencyKey: budgetFieldFor(instr.template) === "none" ? `${match.inviteId}:${instr.template}:${mail.messageId}` : `${match.inviteId}:${instr.template}:${n}`,
      });
    }

    // Kept only for mail tied to an invitation: the mailbox also holds unrelated personal mail.
    await client(`UPDATE messages SET clean_text = $2 WHERE message_id_header = $1`, [mail.messageId, cleanText]);
    if (applied.patch.phase === "CONFIRMED" && invRow.phase !== "CONFIRMED") {
      await recordConfirmation(client, match.inviteId, "creator", {
        message_id: mail.messageId,
        quote: firstChars(cleanText, 500),
        fee: applied.patch.lockedFee ?? null,
      });
    }
    // counters_sent/clarifications_sent/holds_sent are intentionally not
    // written here — they're bumped post-send in outbox.ts's markSent, once
    // the template they gate actually goes out (see its comment).
    await client(
      `UPDATE invitations SET
         phase = COALESCE($2, phase),
         locked_fee = COALESCE($3, locked_fee),
         pending_fee = CASE WHEN $2 = 'DECLINED' OR $10::boolean THEN NULL ELSE COALESCE($4, pending_fee) END,
         escalation_open = COALESCE($5, escalation_open),
         escalation_reason = COALESCE($6, escalation_reason),
         decline_reason = COALESCE($7, decline_reason),
         last_inbound_at = $8,
         flags_json = flags_json || $9::jsonb,
         close_at = CASE WHEN $2 = 'DECLINED' THEN COALESCE(close_at, $8) WHEN $2 = 'CONFIRMED' THEN NULL ELSE close_at END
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
          ...(() => {
            const t04 = applied.outboxInstructions.find((i) => i.template === "T04");
            const ask = Number((t04?.vars as { ask?: unknown } | undefined)?.ask);
            return Number.isFinite(ask) && ask > 0 ? { creatorAsk: ask } : {};
          })(),
        }),
        applied.patch.clearPendingFee === true,
      ],
    );

    if (applied.suppress) {
      await client(`INSERT INTO suppression (email_norm, reason, source_message_id) VALUES ($1,'opt_out',$2) ON CONFLICT DO NOTHING`, [
        invRow.creator_email.toLowerCase(),
        mail.messageId,
      ]);
    }

    await client(`UPDATE messages SET processed_at = $2, invite_id = $3 WHERE message_id_header = $1`, [
      mail.messageId,
      now.toISOString(),
      match.inviteId,
    ]);
    await finished();
    processed++;
  }

  return { processed, deferred, imapHealthy: true, fetched: inbound.length, recovered: inbound.filter((m) => m.recoveredFrom).length, sweep: transport.sweepLog };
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

    // Queue first: if anything fails after this, the row is still QUEUED and the next tick tries again (the
    // idempotency key stops a second copy). The other way round left an OFFERED creator who was never emailed.
    await enqueueOutbox(client, {
      inviteId: row.invite_id,
      kind: "T01",
      to: row.creator_email,
      subject: rendered.subject,
      body: rendered.body,
      idempotencyKey: `${row.invite_id}:T01`,
    });
    await client(`UPDATE runs SET first_send_at = COALESCE(first_send_at, $2) WHERE run_id = $1`, [row.run_id, now.toISOString()]);
    const updated = await client(`UPDATE invitations SET phase = 'OFFERED' WHERE invite_id = $1 AND phase = 'QUEUED' RETURNING invite_id`, [
      row.invite_id,
    ]);
    if (updated.length > 0) opened++;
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
        offer: String(offerOnTable(row)),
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
      await client(`UPDATE invitations SET phase = 'NO_RESPONSE', close_at = COALESCE(close_at, $2) WHERE invite_id = $1`, [row.invite_id, now.toISOString()]);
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

function summaryLineFor(row: any): SummaryLine {
  return { inviteId: row.invite_id, status: publicStatusFor(row), fee: row.escalation_open ? null : row.phase === "CONFIRMED" ? row.locked_fee : null };
}

/** What the manager was last told about this invitation, so a later change can be noticed. */
async function rememberReported(client: NeonLike, line: SummaryLine): Promise<void> {
  await client(`UPDATE invitations SET flags_json = flags_json || $2::jsonb WHERE invite_id = $1`, [
    line.inviteId,
    JSON.stringify({ reported: `${line.status}|${line.fee ?? "-"}` }),
  ]);
}

/** Who hears about a run's lines: each manager about their own invitations, the uploader about all of them. */
function reportRecipients(rows: any[], lines: SummaryLine[], uploader: string): { to: string; lines: SummaryLine[] }[] {
  const managerOf = (r: Record<string, any>) => String(r.manager_email ?? "").trim().toLowerCase();
  const own = String(uploader).trim().toLowerCase();
  const managers = [...new Set(rows.map(managerOf).filter(Boolean))].filter((m) => m !== own);
  return [...managers.map((m) => ({ to: m, lines: lines.filter((_, i) => managerOf(rows[i]) === m) })), { to: String(uploader), lines }];
}

/** M4: a summary already sent is never edited; lines that changed since (a late reply, a manager decision) go out as an update. */
export async function sendSummaryUpdates(client: NeonLike, now: Date): Promise<number> {
  const rows = await client(
    `SELECT i.invite_id, i.phase, i.locked_fee, i.escalation_open, i.manager_email, i.flags_json, r.run_id, r.uploader
       FROM invitations i JOIN runs r ON r.run_id = i.run_id
      WHERE r.status = 'SUMMARISED' ORDER BY r.run_id, i.invite_id`,
    [],
  );
  const changed = rows.filter((r) => {
    const reported = r.flags_json?.reported;
    const line = summaryLineFor(r);
    return reported !== undefined && reported !== `${line.status}|${line.fee ?? "-"}`;
  });
  for (const runId of new Set(changed.map((r) => r.run_id))) {
    const mine = changed.filter((r) => r.run_id === runId);
    const lines = mine.map(summaryLineFor);
    for (const mail of reportRecipients(mine, lines, mine[0].uploader)) {
      await client(
        `INSERT INTO outbox (invite_id, kind, "to", subject, body, idempotency_key, status)
         VALUES (NULL, 'update', $1, 'Creator outreach update', $2, $3, 'PENDING')
         ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
        [mail.to, renderUpdateBody(mail.lines), `${runId}:UPDATE:${now.toISOString()}:${mail.to}`],
      );
    }
    for (const line of lines) await rememberReported(client, line);
  }
  return changed.length;
}

/** Step 7: once the run is complete or the hard SLA is reached, close anything still awaiting, then send the summary once. */
export async function maybeSendSummary(client: NeonLike, now: Date, cfg: Pick<TimerConfig, "slaMin">): Promise<boolean> {
  const runs = await client(`SELECT * FROM runs WHERE status = 'ACTIVE' AND first_send_at IS NOT NULL`, []);
  let sent = false;

  for (const run of runs) {
    // PRD 4.7: "if the run is complete or the SLA is reached". Complete means everyone has a final answer;
    // an open escalation is still waiting for the manager, so it takes the deadline.
    if (!hardSlaDue(new Date(run.first_send_at), now, cfg)) {
      const states = await client(`SELECT phase, escalation_open FROM invitations WHERE run_id = $1`, [run.run_id]);
      const complete = states.length > 0 && states.every((s) => !s.escalation_open && ["CONFIRMED", "DECLINED", "NO_RESPONSE"].includes(s.phase));
      if (!complete) continue;
    }

    await client(
      `UPDATE invitations SET phase = 'NO_RESPONSE', close_at = COALESCE(close_at, $2)
       WHERE run_id = $1 AND phase IN ('OFFERED','CLARIFYING','COUNTERED') AND escalation_open = false`,
      [run.run_id, now.toISOString()],
    );

    const invRows = await client(`SELECT invite_id, phase, locked_fee, escalation_open, manager_email FROM invitations WHERE run_id = $1 ORDER BY invite_id`, [
      run.run_id,
    ]);
    const lines: SummaryLine[] = invRows.map(summaryLineFor);

    // The summary is the manager's mail (PRD 5.2: "The manager receives ... M3 Summary"), so each manager named in the
    // roster gets one, listing only the invitations they manage (one manager's creators and fees are not another's
    // business). The uploader keeps the full run record, as before.
    const mails = reportRecipients(invRows, lines, run.uploader).map((mail) => ({
      to: mail.to,
      // Managers are keyed by address; the uploader's full copy keeps the plain per-run key.
      key: mail.to === String(run.uploader) ? `${run.run_id}:SUMMARY` : `${run.run_id}:SUMMARY:${mail.to}`,
      body: renderSummaryBody(mail.lines),
    }));

    // Recorded before queueing and never overwritten: if this tick dies, the retry must not note newer results than
    // the queued email holds. Anything that changed in between then goes out as an update.
    for (const line of lines) {
      await client(`UPDATE invitations SET flags_json = flags_json || $2::jsonb WHERE invite_id = $1 AND flags_json->>'reported' IS NULL`, [
        line.inviteId,
        JSON.stringify({ reported: `${line.status}|${line.fee ?? "-"}` }),
      ]);
    }
    for (const mail of mails) {
      await client(
        `INSERT INTO outbox (invite_id, kind, "to", subject, body, idempotency_key, status)
         VALUES (NULL, 'summary', $1, 'Creator outreach summary', $2, $3, 'PENDING')
         ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
        [mail.to, mail.body, mail.key],
      );
    }
    // Marked even when every row already existed: an earlier tick queued them and died before getting here.
    await client(`UPDATE runs SET status = 'SUMMARISED', summary_sent_at = $2 WHERE run_id = $1`, [run.run_id, now.toISOString()]);
    sent = true;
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
  outboxBlocked: number;
  imapHealthy: boolean;
  /** Fetched replies this tick ran out of time for. */
  messagesDeferred?: number;
  mailFetched: number;
  mailRecovered: number;
  sweep?: string[];
  imapErrorKind?: "auth" | "network" | "other";
}

export async function runPipelineTick(params: {
  client: NeonLike;
  transport: Transport;
  clock: Clock;
  config: PipelineTickConfig;
  /** The LLM chain's resolver (src/reading, M5). Omit to force the rules-only fallback (e.g. in tests). */
  modelResolver?: ModelResolver;
  /** Optional one-sentence personal touch from the model (src/reading/ack.ts). Omit for template-only mail. */
  ackResolver?: AckResolver;
}): Promise<PipelineTickResult> {
  const { client, transport, clock, config, modelResolver, ackResolver } = params;
  const now = clock.now();

  const invitationsOpened = await openQueuedInvitations(client, now, config);
  const { processed: messagesProcessed, deferred, imapHealthy, imapError, imapErrorKind, fetched, recovered, sweep } = await processInbound(client, transport, now, modelResolver, config.operatorEmail, ackResolver, config.timers.lateReplyHours);
  if (!imapHealthy && config.operatorEmail) {
    // Reading the mailbox failed: replies may be sitting unseen. Tell the
    // operator (at most once an hour) instead of failing silently (11.3).
    await enqueueOutbox(client, {
      inviteId: null,
      kind: "M5",
      to: config.operatorEmail,
      subject: operatorAlertSubject("mailbox unreachable"),
      body: renderOperatorAlertBody({
        whatFailed: `The agent could not read the mailbox (IMAP), so creator replies may not be getting answered. Reason: ${imapError ?? "unknown"}`,
        since: now.toISOString(),
        affectedRunsAndInvitations: [],
        whatAgentIsDoing: "Retrying every tick. Closing invitations as NO_RESPONSE is paused until the mailbox is readable.",
      }),
      idempotencyKey: `IMAP_DOWN:${now.toISOString().slice(0, 13)}`,
    }).catch(() => undefined);
  }
  // While replies are still waiting to be read, silence is not yet evidence: hold the closes back (as for 11.3).
  const caughtUp = imapHealthy && !deferred && !transport.behind;
  const { reminders, closes } = await fireDueTimers(client, now, config, caughtUp);
  // The summary closes whoever is still awaiting, so it waits for the same thing the closes do.
  const summarySent = caughtUp ? await maybeSendSummary(client, now, config.timers) : false;
  await sendSummaryUpdates(client, now);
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
    outboxBlocked: flush.blocked,
    imapHealthy,
    messagesDeferred: deferred ?? 0,
    mailFetched: fetched ?? 0,
    mailRecovered: recovered ?? 0,
    ...(sweep && sweep.length > 0 ? { sweep } : {}),
    ...(imapErrorKind ? { imapErrorKind } : {}),
  };
}

async function buildGuardContext(client: NeonLike, row: { invite_id: string | null; kind: string; to?: string; idempotency_key?: string }, now: Date, config: PipelineTickConfig): Promise<GuardContext> {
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
        offerOnTable: offerOnTable(r),
        lockedFee: r.locked_fee,
        creatorVerifiedFigure: typeof r.flags_json?.creatorAsk === "number" ? r.flags_json.creatorAsk : null,
        countersSent: r.counters_sent,
        clarificationsSent: r.clarifications_sent,
        remindersSent: r.reminders_sent,
        holdsSent: r.holds_sent,
        outboundCount: r.outbound_count,
        // The greeting uses the creator's first name ("Max Verma" -> "Max"), which is roster text too.
        rosterText: [r.creator_name, friendlyFirstName(r.creator_name), r.campaign, r.deliverables].filter((x): x is string => typeof x === "string"),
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
        .filter((id) => id.toLowerCase() !== ownCampaign && id.toLowerCase() !== ownCreatorName)
        .filter((id) => !isTemplateWord(id));
    }
  }

  const sentRows = await client(`SELECT idempotency_key, sent_at FROM outbox WHERE status = 'SENT'`, []);
  const last24h = sentRows.filter((r) => r.sent_at && now.getTime() - new Date(r.sent_at).getTime() < 24 * 3_600_000);

  // Uploaded roster addresses may receive mail without being pre-listed. G1 has already pinned a creator/manager
  // recipient to this invitation's own addresses, so this widens nothing beyond "the people the uploader named".
  // Sandbox mode only: "dry" must stay dry, so it never gains recipients from a roster.
  // The run-level summary has no single invitation to read its recipient from, so its run's own managers count.
  let runManagers: string[] = [];
  if (config.trustRoster && config.sendMode === "sandbox" && !row.invite_id && (row.kind === "summary" || row.kind === "update") && row.idempotency_key) {
    const runId = row.idempotency_key.split(":")[0];
    runManagers = (await client(`SELECT manager_email FROM invitations WHERE run_id = $1`, [runId])).map((r) => String(r.manager_email ?? "")).filter(Boolean);
  }
  // A STOP confirmation goes back to the person who sent the STOP, who was checked to be allowed to send it.
  if (config.trustRoster && config.sendMode === "sandbox" && !row.invite_id && row.kind === "halt" && row.to) runManagers = [row.to];
  const rosterAllowed = config.trustRoster && config.sendMode === "sandbox"
    ? [invitation?.creatorEmail, invitation?.managerEmail, ...runManagers, ...config.uploaders, config.operatorEmail].filter((e): e is string => Boolean(e))
    : [];

  return {
    sendMode: config.sendMode,
    sandboxAllowlist: [...config.sandboxAllowlist, ...rosterAllowed],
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
