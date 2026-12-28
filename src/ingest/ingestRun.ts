import { createHash, randomBytes } from "node:crypto";
import { readWorkbook } from "./workbook.js";
import { validateWorkbook } from "./validate.js";
import { renderValidationReport } from "./report.js";
import { enqueueOutbox } from "../outbound/outbox.js";
import type { Issue, Note, RunPlan } from "./types.js";

export const M1_SUBJECT = "Roster file could not be processed: no emails sent";
export const DUPLICATE_SUBJECT = "Roster file already uploaded: nothing new sent";
export const OVERLAP_SUBJECT = "Roster rows already uploaded were ignored";

export interface NeonLike {
  (text: string, params?: unknown[]): Promise<any[]>;
  transaction: (fn: (txn: (text: string, params?: unknown[]) => Promise<any[]>) => Promise<any[]>[]) => Promise<any[][]>;
}

export interface IngestConfig {
  minLeadDays: number;
  feeHardMax: number;
  maxToStdRatio: number;
  maxInvitations: number;
  mailUser: string;
}

export type IngestOutcome =
  | { kind: "BLOCKED"; runId: string; issues: Issue[]; notes: Note[]; reportText: string }
  | { kind: "DUPLICATE"; runId: string }
  | { kind: "OVERLAP_ONLY"; ignoredInviteIds: string[] }
  | { kind: "ACCEPTED"; runId: string; acceptedInviteIds: string[]; ignoredInviteIds: string[]; notes: Note[] };

const TERMINAL_PHASES = ["CONFIRMED", "DECLINED", "NO_RESPONSE"];

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/** Not a strict ULID, but opaque, URL-safe and time-prefixed, which is all run_id needs to be. */
function generateRunId(now: Date): string {
  return `RUN${now.getTime().toString(36).toUpperCase()}${randomBytes(5).toString("hex").toUpperCase()}`;
}

export async function ingestRun(opts: {
  client: NeonLike;
  fileBuffer: Buffer;
  uploader: string;
  now: Date;
  config: IngestConfig;
}): Promise<IngestOutcome> {
  const { client, fileBuffer, uploader, now, config } = opts;
  const fileSha256 = sha256Hex(fileBuffer);

  const existing = await client(`SELECT run_id FROM runs WHERE file_sha256 = $1 AND status <> 'BLOCKED' LIMIT 1`, [
    fileSha256,
  ]);
  if (existing.length > 0) {
    const runId: string = existing[0].run_id;
    await notifyUploader(
      client,
      uploader,
      DUPLICATE_SUBJECT,
      `This file was already uploaded as run ${runId}. It was ignored: no new offer was queued.`,
      `${runId}:M1:DUPLICATE:${uploader}`,
    );
    return { kind: "DUPLICATE", runId };
  }

  const suppressionRows = await client(`SELECT email_norm FROM suppression`, []);
  const suppressedEmails = new Set<string>(suppressionRows.map((r) => r.email_norm));

  const result = readWorkbook(fileBuffer);
  const validated = validateWorkbook(result, {
    now,
    minLeadDays: config.minLeadDays,
    feeHardMax: config.feeHardMax,
    maxToStdRatio: config.maxToStdRatio,
    maxInvitations: config.maxInvitations,
    agentMailbox: config.mailUser.toLowerCase(),
    suppressedEmails,
  });

  if (validated.status === "BLOCKED") {
    return blockRun(client, fileSha256, uploader, validated.issues, validated.notes);
  }

  // Overlapping file (5.6.4): invite_ids that already exist anywhere are
  // ignored, whatever their content; only genuinely new ones are processed.
  const inviteIds = validated.plan.invitations.map((i) => i.inviteId);
  const existingIds =
    inviteIds.length > 0
      ? new Set(
          (await client(`SELECT invite_id FROM invitations WHERE lower(invite_id) = ANY($1)`, [
            inviteIds.map((id) => id.toLowerCase()),
          ])).map((r) => String(r.invite_id).toLowerCase()),
        )
      : new Set<string>();

  // V13's cross-run half: an earlier, non-terminal invitation for the same
  // creator + campaign blocks the whole upload, same as the intra-file case.
  // Checked on the new rows only, or a re-upload would conflict with itself.
  const crossRunIssues = await findCrossRunConflicts(client, {
    ...validated.plan,
    invitations: validated.plan.invitations.filter((i) => !existingIds.has(i.inviteId.toLowerCase())),
  });
  if (crossRunIssues.length > 0) {
    return blockRun(client, fileSha256, uploader, crossRunIssues, validated.notes);
  }

  const newInvitations = validated.plan.invitations.filter((i) => !existingIds.has(i.inviteId.toLowerCase()));
  const ignoredInviteIds = validated.plan.invitations
    .filter((i) => existingIds.has(i.inviteId.toLowerCase()))
    .map((i) => i.inviteId);

  // One notice per file and uploader, naming every ignored row (5.6.4).
  const noticeOverlap = (outcomeLine: string) =>
    notifyUploader(
      client,
      uploader,
      OVERLAP_SUBJECT,
      [
        "These rows were ignored, already in progress or finished under original terms:",
        ...ignoredInviteIds.map((id) => `- ${id}`),
        "",
        outcomeLine,
      ].join("\n"),
      `OVERLAP:${fileSha256}:${uploader}`,
    );

  if (newInvitations.length === 0) {
    if (ignoredInviteIds.length > 0) await noticeOverlap("The file held nothing new, so no offer was queued.");
    return { kind: "OVERLAP_ONLY", ignoredInviteIds };
  }

  const usedCreatorIds = new Set(newInvitations.map((i) => i.creatorId.toLowerCase()));
  const plan: RunPlan = {
    creators: validated.plan.creators.filter((c) => usedCreatorIds.has(c.creatorId.toLowerCase())),
    invitations: newInvitations,
  };

  const runId = generateRunId(now);
  await client.transaction((txn) => {
    const queries = [
      txn(
        `INSERT INTO runs (run_id, uploader, file_sha256, status, config_json) VALUES ($1, $2, $3, 'ACTIVE', $4)`,
        [runId, uploader, fileSha256, JSON.stringify({})],
      ),
    ];
    for (const inv of plan.invitations) {
      const creator = plan.creators.find((c) => c.creatorId.toLowerCase() === inv.creatorId.toLowerCase())!;
      queries.push(
        txn(
          `INSERT INTO invitations
             (invite_id, run_id, creator_id, creator_email, creator_name, campaign, deliverables,
              post_deadline, manager_email, standard_fee, max_fee, phase)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'QUEUED')`,
          [
            inv.inviteId,
            runId,
            inv.creatorId,
            creator.email,
            creator.name || "there",
            inv.campaign,
            inv.deliverables,
            inv.postDeadline,
            inv.managerEmail,
            creator.standardFee,
            creator.maxFee,
          ],
        ),
      );
    }
    return queries;
  });

  if (ignoredInviteIds.length > 0) {
    await noticeOverlap(`The other ${plan.invitations.length} invitation(s) were accepted as run ${runId}.`);
  }

  return { kind: "ACCEPTED", runId, acceptedInviteIds: plan.invitations.map((i) => i.inviteId), ignoredInviteIds, notes: validated.notes };
}

/** "M1" is the outbox kind that goes to the uploader. A notice that fails to queue must not fail the upload. */
async function notifyUploader(client: NeonLike, uploader: string, subject: string, body: string, idempotencyKey: string) {
  try {
    await enqueueOutbox(client, { inviteId: null, kind: "M1", to: uploader, subject, body, idempotencyKey });
  } catch (err) {
    console.warn("[ingest] uploader notice not queued:", (err as Error).message);
  }
}

async function blockRun(client: NeonLike, fileSha256: string, uploader: string, issues: Issue[], notes: Note[]): Promise<IngestOutcome> {
  const reportText = renderValidationReport(issues, notes);
  const runId = generateRunId(new Date());
  await client(
    `INSERT INTO runs (run_id, uploader, file_sha256, status, config_json) VALUES ($1, $2, $3, 'BLOCKED', $4)`,
    [runId, uploader, fileSha256, JSON.stringify({ reportText, issueCount: issues.length })],
  );
  // M1 validation report: one reply to the uploader, enqueued through the
  // same exactly-once outbox every other message goes through (9.4).
  await enqueueOutbox(client, {
    inviteId: null,
    kind: "M1",
    to: uploader,
    subject: M1_SUBJECT,
    body: reportText,
    idempotencyKey: `${runId}:M1`,
  });
  return { kind: "BLOCKED", runId, issues, notes, reportText };
}

async function findCrossRunConflicts(client: NeonLike, plan: RunPlan): Promise<Issue[]> {
  const issues: Issue[] = [];
  for (const inv of plan.invitations) {
    const rows = await client(
      `SELECT invite_id FROM invitations
         WHERE lower(creator_id) = $1 AND lower(campaign) = $2 AND phase NOT IN ('CONFIRMED','DECLINED','NO_RESPONSE')
           AND run_id NOT IN (SELECT run_id FROM runs WHERE status = 'HALTED')
         LIMIT 1`,
      [inv.creatorId.toLowerCase(), inv.campaign.toLowerCase()],
    );
    if (rows.length > 0) {
      issues.push({
        code: "V13",
        sheet: "Invitations",
        row: null,
        column: "campaign",
        value: inv.campaign,
        problem: `an earlier invitation (${rows[0].invite_id}) for this creator and campaign is still in progress`,
        fix: "Wait for the earlier invitation to resolve before re-inviting, or remove this row.",
      });
    }
  }
  return issues;
}
