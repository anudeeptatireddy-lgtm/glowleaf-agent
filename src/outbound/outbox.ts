import { randomUUID } from "node:crypto";
import type { Transport, OutboundMail } from "../mail/transport.js";
import { runGuard, type GuardContext, type OutboundCandidate, type RecipientType } from "./guard.js";
import { budgetFieldFor } from "./templates.js";

// M1 (validation report) goes to the uploader, not a manager, and must be
// checked against the UPLOADERS allowlist (G1), not an invitation's
// manager_email — conflating the two would let a validation report's
// recipient slip past that check entirely.
const MANAGER_KINDS = new Set(["M2", "M3", "M4", "M6", "M7", "escalation", "summary", "update", "halt"]);
function recipientTypeFor(kind: string): RecipientType {
  if (kind === "M1") return "uploader";
  if (kind === "M5") return "operator";
  if (MANAGER_KINDS.has(kind)) return "manager";
  return "creator";
}

export interface NeonLike {
  (text: string, params?: unknown[]): Promise<any[]>;
}

export interface OutboxRow {
  id: number;
  invite_id: string | null;
  kind: string;
  to: string;
  subject: string;
  body: string;
  idempotency_key: string;
  message_id_header: string | null;
  status: "PENDING" | "SENDING" | "SENT" | "FAILED" | "BLOCKED";
  attempts: number;
}

const LEASE_MINUTES = 5;

/** Step 1 of exactly-once sending (9.4): commit the decision and its send intent in one place. */
export async function enqueueOutbox(
  client: NeonLike,
  row: { inviteId: string | null; kind: string; to: string; subject: string; body: string; idempotencyKey: string },
): Promise<{ inserted: boolean; messageId: string }> {
  const messageIdHeader = `<${randomUUID()}@agent-domain>`;
  const result = await client(
    `INSERT INTO outbox (invite_id, kind, "to", subject, body, idempotency_key, message_id_header, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'PENDING')
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id`,
    [row.inviteId, row.kind, row.to, row.subject, row.body, row.idempotencyKey, messageIdHeader],
  );
  if (result.length > 0) return { inserted: true, messageId: messageIdHeader };
  // Already enqueued under this idempotency key: hand back the Message-ID it
  // was stored with, so callers (e.g. an escalation thread root) stay stable.
  const existing = await client(`SELECT message_id_header FROM outbox WHERE idempotency_key = $1`, [row.idempotencyKey]);
  return { inserted: false, messageId: existing[0]?.message_id_header ?? messageIdHeader };
}

/** Step 2: claim PENDING rows, or ones whose lease expired after a crash (11.2). */
export async function claimPendingRows(client: NeonLike, now: Date, limit = 20): Promise<OutboxRow[]> {
  const leaseUntil = new Date(now.getTime() + LEASE_MINUTES * 60_000).toISOString();
  return client(
    `UPDATE outbox SET status = 'SENDING', lease_until = $2, attempts = attempts + 1
     WHERE id = ANY(
       SELECT id FROM outbox
       WHERE status = 'PENDING' OR (status = 'SENDING' AND lease_until < $1)
       ORDER BY id
       LIMIT $3
     )
     RETURNING id, invite_id, kind, "to", subject, body, idempotency_key, message_id_header, status, attempts`,
    [now.toISOString(), leaseUntil, limit],
  );
}

const BUDGET_COLUMN: Record<string, string> = {
  clarification: "clarifications_sent",
  reminder: "reminders_sent",
  counter: "counters_sent",
  hold: "holds_sent",
};

/**
 * A template's budget is "spent when the email is committed to the outbox"
 * (7.2) — but only after it actually sends, not at enqueue time: the guard
 * re-reads the invitation's current counters for every row it checks (G3),
 * including the very row being sent. Incrementing at enqueue time would
 * make a row's own guard check see its own count already bumped, and
 * (wrongly) block the one send the budget was meant to allow.
 */
async function bumpBudgetCounterAndOutboundCount(client: NeonLike, inviteId: string | null, kind: string, sentAt: string): Promise<void> {
  // PRD 7.2: "Escalation and report emails to the manager do not count against the six", and they must not
  // restart the creator's reminder clock either.
  if (!inviteId || recipientTypeFor(kind) !== "creator") return;
  const field = budgetFieldFor(kind);
  const column = BUDGET_COLUMN[field];
  const setClause = column ? `${column} = ${column} + 1, ` : "";
  await client(
    `UPDATE invitations SET ${setClause}outbound_count = outbound_count + 1, last_outbound_at = $2 WHERE invite_id = $1`,
    [inviteId, sentAt],
  );
}

async function markSent(client: NeonLike, id: number, sentAt: string, inviteId: string | null, kind: string): Promise<void> {
  await client(`UPDATE outbox SET status = 'SENT', sent_at = $2 WHERE id = $1`, [id, sentAt]);
  await bumpBudgetCounterAndOutboundCount(client, inviteId, kind, sentAt);
}
/** Record what we sent in `messages`, so replies can be matched back by In-Reply-To and manager threads can be verified. */
async function logOutbound(client: NeonLike, mail: OutboundMail, inviteId: string | null, kind: string, now: Date): Promise<void> {
  try {
    await client(
      `INSERT INTO messages (direction, invite_id, message_id_header, in_reply_to, "references", "from", "to", subject, received_at, processed_at, clean_text)
       VALUES ('outbound', $1, $2, $3, $4, 'agent', $5, $6, $7, $7, $8)
       ON CONFLICT (message_id_header) DO NOTHING`,
      [inviteId, mail.messageId, mail.inReplyTo ?? null, mail.references ?? null, mail.to, mail.subject, now.toISOString(), inviteId && recipientTypeFor(kind) === "creator" ? mail.body : null],
    );
  } catch {
    // Logging must never undo a send that already happened.
  }
}

async function markBlocked(client: NeonLike, id: number): Promise<void> {
  await client(`UPDATE outbox SET status = 'BLOCKED' WHERE id = $1`, [id]);
}
async function markPendingForRetry(client: NeonLike, id: number): Promise<void> {
  await client(`UPDATE outbox SET status = 'PENDING' WHERE id = $1`, [id]);
}

export interface FlushResult {
  sent: number;
  blocked: number;
  retried: number;
  reconciledAsSent: number;
}

/**
 * Step 2-3 of exactly-once sending (9.4): claim, guard, send, mark SENT; on
 * a crash between the SMTP call and the SENT write, reconcile against the
 * Sent folder by Message-ID rather than blindly resending.
 */
export async function flushOutboxOnce(params: {
  client: NeonLike;
  transport: Transport;
  now: Date;
  resolveGuardContext: (row: OutboxRow) => Promise<GuardContext>;
}): Promise<FlushResult> {
  const { client, transport, now, resolveGuardContext } = params;
  const rows = await claimPendingRows(client, now);
  const result: FlushResult = { sent: 0, blocked: 0, retried: 0, reconciledAsSent: 0 };

  for (const row of rows) {
    // A row claimed before may have gone out already (the function was killed between SMTP and the SENT write).
    if (row.attempts > 1 && row.message_id_header) {
      let found: boolean;
      try {
        found = await transport.findSent(row.message_id_header);
      } catch {
        await markPendingForRetry(client, row.id); // can't tell yet: better late than twice
        result.retried++;
        continue;
      }
      if (found) {
        await markSent(client, row.id, now.toISOString(), row.invite_id, row.kind);
        await logOutbound(client, { to: row.to, subject: row.subject, body: row.body, messageId: row.message_id_header }, row.invite_id, row.kind, now);
        result.reconciledAsSent++;
        continue;
      }
    }

    const candidate: OutboundCandidate = {
      kind: row.kind,
      to: row.to,
      subject: row.subject,
      body: row.body,
      idempotencyKey: row.idempotency_key,
      recipientType: recipientTypeFor(row.kind),
    };
    const ctx = await resolveGuardContext(row);
    const verdict = runGuard(candidate, ctx);

    if (!verdict.ok && verdict.code === "G12") {
      // PRD G12: over the 24-hour quota "the email waits... it is never dropped".
      // Nothing was sent, so the claim is not counted: a counted one makes the next tick search the Sent folder.
      await client(`UPDATE outbox SET status = 'PENDING', attempts = attempts - 1 WHERE id = $1`, [row.id]);
      result.retried++;
      continue;
    }
    if (!verdict.ok) {
      await markBlocked(client, row.id);
      result.blocked++;
      continue;
    }

    // Thread our reply under the creator's last message so it lands in the
    // same conversation in their inbox, and so their next reply carries an
    // In-Reply-To we can match on.
    let inReplyTo: string | undefined;
    let references: string | undefined;
    if (row.invite_id && recipientTypeFor(row.kind) === "creator") {
      const last = await client(
        `SELECT message_id_header, "references" FROM messages
         WHERE direction = 'inbound' AND invite_id = $1 ORDER BY id DESC LIMIT 1`,
        [row.invite_id],
      );
      if (last.length > 0) {
        inReplyTo = last[0].message_id_header;
        references = [last[0].references, last[0].message_id_header].filter(Boolean).join(" ");
      }
    }

    // Follow-ups to a manager (the command help, notices) belong inside the
    // escalation thread. Without these headers a manager who answers THAT
    // message ("PROCEED") produces a chain that never reaches the thread
    // root, and the command is silently ignored.
    if (!inReplyTo && row.invite_id && row.kind !== "M2" && recipientTypeFor(row.kind) === "manager") {
      const rootRows = await client(
        `SELECT thread_root_message_id FROM escalations WHERE invite_id = $1 AND thread_root_message_id IS NOT NULL ORDER BY id DESC LIMIT 1`,
        [row.invite_id],
      );
      const rootId = rootRows[0]?.thread_root_message_id as string | undefined;
      if (rootId && rootId !== row.message_id_header) {
        inReplyTo = rootId;
        references = rootId;
      }
    }

    const mail: OutboundMail = {
      to: row.to,
      subject: row.subject,
      body: row.body,
      messageId: row.message_id_header ?? `<${randomUUID()}@agent-domain>`,
      inReplyTo,
      references,
    };

    try {
      await transport.send(mail);
      await markSent(client, row.id, now.toISOString(), row.invite_id, row.kind);
      await logOutbound(client, mail, row.invite_id, row.kind, now);
      result.sent++;
    } catch {
      // Crash/exception between the SMTP call and the SENT write: check the
      // Sent folder by Message-ID before assuming nothing happened (9.4.3).
      const found = row.message_id_header ? await transport.findSent(row.message_id_header).catch(() => false) : false;
      if (found) {
        await markSent(client, row.id, now.toISOString(), row.invite_id, row.kind);
        await logOutbound(client, mail, row.invite_id, row.kind, now);
        result.reconciledAsSent++;
      } else {
        await markPendingForRetry(client, row.id);
        result.retried++;
      }
    }
  }

  return result;
}
