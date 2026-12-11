// Loud failure (PRD 11.4): three independent mechanisms back the
// "silence must mean nothing is wrong" invariant. The heartbeat ping is
// already in sched/tick.ts (M0); this module is the other two, plus the
// kill switch (11.4's last paragraph).

import { enqueueOutbox } from "../outbound/outbox.js";
import { operatorAlertSubject, renderOperatorAlertBody } from "../report/manager.js";
import { explicitAuthFailure } from "../pipeline/verify.js";

export interface NeonLike {
  (text: string, params?: unknown[]): Promise<any[]>;
}

const WATCHDOG_MINUTES = 130;

/** 11.4.1: a run ACTIVE for 130+ minutes with no summary sent raises an operator alert. */
export async function runWatchdog(client: NeonLike, now: Date, operatorEmail: string): Promise<number> {
  const runs = await client(
    `SELECT run_id, first_send_at FROM runs WHERE status = 'ACTIVE' AND first_send_at IS NOT NULL`,
    [],
  );
  let alerted = 0;
  for (const run of runs) {
    const minutesSince = (now.getTime() - new Date(run.first_send_at).getTime()) / 60_000;
    if (minutesSince < WATCHDOG_MINUTES) continue;

    const body = renderOperatorAlertBody({
      whatFailed: `Run ${run.run_id} has had no summary sent ${Math.round(minutesSince)} minutes after its first send`,
      since: run.first_send_at,
      affectedRunsAndInvitations: [run.run_id],
      whatAgentIsDoing: "Nothing automatic — this needs a human to look at the run.",
    });
    const { inserted } = await enqueueOutbox(client, {
      inviteId: null,
      kind: "M5",
      to: operatorEmail,
      subject: operatorAlertSubject("run watchdog"),
      body,
      idempotencyKey: `${run.run_id}:WATCHDOG`,
    });
    if (inserted) alerted++;
  }
  return alerted;
}

/** 11.4.3: every open escalation must have a sent M2 email or an open operator alert; a periodic check compares the two. */
export async function checkEscalationAccounting(client: NeonLike, now: Date, operatorEmail: string): Promise<number> {
  const openEscalations = await client(`SELECT invite_id, reason FROM escalations WHERE status = 'OPEN'`, []);
  let alerted = 0;

  for (const esc of openEscalations) {
    const sentM2 = await client(
      // SENT counts. PENDING/SENDING counts only briefly (the M2 may simply not
      // have been flushed yet); a row stuck in flight longer than the grace
      // window must raise the alert rather than hide a real failure.
      `SELECT 1 FROM outbox WHERE invite_id = $1 AND kind IN ('escalation','M2')
         AND (status = 'SENT' OR (status IN ('PENDING','SENDING') AND created_at > $2)) LIMIT 1`,
      [esc.invite_id, new Date(now.getTime() - 10 * 60_000).toISOString()],
    );
    if (sentM2.length > 0) continue;

    const body = renderOperatorAlertBody({
      whatFailed: `Escalation on ${esc.invite_id} (${esc.reason}) has no sent M2 notification`,
      since: now.toISOString(),
      affectedRunsAndInvitations: [esc.invite_id],
      whatAgentIsDoing: "Nothing automatic — the manager was never actually notified of this escalation.",
    });
    const { inserted } = await enqueueOutbox(client, {
      inviteId: null,
      kind: "M5",
      to: operatorEmail,
      subject: operatorAlertSubject("escalation accounting mismatch"),
      body,
      idempotencyKey: `${esc.invite_id}:ESCALATION_ACCOUNTING_MISMATCH`,
    });
    if (inserted) alerted++;
  }
  return alerted;
}

/** 11.4 kill switch: "a STOP email from an uploader or manager address" (any thread), or `glowleaf halt`, or GLOWLEAF_HALT=1. */
const STOP_RE = /^\s*stop\s*$/i;
export function isStopCommand(cleanText: string): boolean {
  return STOP_RE.test(cleanText.split("\n")[0] ?? "");
}

/**
 * Honours a STOP only from a sender whose address matches, the same
 * additive Authentication-Results check verifyCreatorSender/
 * verifyManagerCommandSender use (pipeline/verify.ts) — an explicit
 * spf=fail/dmarc=fail with no dkim=pass downgrades an otherwise-matching
 * sender, so a spoofed From can't halt a run as a denial-of-service.
 *
 * Deliberately not stricter than that (a security review raised requiring
 * a *positive* dkim=pass/dmarc=pass instead): that would make the kill
 * switch non-functional wherever no Authentication-Results header is
 * present at all — the common case on this plain Gmail IMAP/SMTP design
 * (13, C16), which has no DKIM/DMARC alignment infrastructure of its own —
 * and would contradict 7.5's explicit "a STOP in any thread... halts the
 * run": a deliberately broad, no-questions-asked safety net, not a
 * thread- or proof-scoped one. A spoofed STOP's worst case is also a
 * paused run an operator can resume, not a financial or data exposure, so
 * the same additive-only bar the rest of sender verification uses here is
 * the consistent choice, not a gap relative to it.
 */
export async function haltRunForSender(
  client: NeonLike,
  senderEmail: string,
  now: Date,
  authenticationResults?: string,
): Promise<string[]> {
  if (explicitAuthFailure(authenticationResults)) return [];

  const email = senderEmail.toLowerCase();
  const viaManager = await client(
    `SELECT DISTINCT i.run_id FROM invitations i JOIN runs r ON r.run_id = i.run_id
     WHERE lower(i.manager_email) = $1 AND r.status NOT IN ('SUMMARISED','HALTED')`,
    [email],
  );
  const viaUploader = await client(
    `SELECT run_id FROM runs WHERE lower(uploader) = $1 AND status NOT IN ('SUMMARISED','HALTED')`,
    [email],
  );
  const runIds = [...new Set([...viaManager, ...viaUploader].map((r) => r.run_id))];
  for (const runId of runIds) {
    await client(`UPDATE runs SET status = 'HALTED' WHERE run_id = $1 AND status NOT IN ('SUMMARISED','HALTED')`, [runId]);
  }
  return runIds;
}

export async function haltAllActiveRuns(client: NeonLike): Promise<string[]> {
  const rows = await client(`SELECT run_id FROM runs WHERE status = 'ACTIVE'`, []);
  for (const r of rows) {
    await client(`UPDATE runs SET status = 'HALTED' WHERE run_id = $1`, [r.run_id]);
  }
  return rows.map((r) => r.run_id);
}
