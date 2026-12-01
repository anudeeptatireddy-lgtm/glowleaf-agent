import type { VercelRequest, VercelResponse } from "@vercel/node";
import { dbClient } from "./_client.js";

// Invitations for one run, for the dashboard's run-detail view.
export default async function handler(req: VercelRequest, res: VercelResponse) {
  const runId = typeof req.query.runId === "string" ? req.query.runId : undefined;
  if (!runId) {
    res.status(400).json({ error: "runId is required" });
    return;
  }
  const client = dbClient();
  try {
    const invitations = await client(
      `SELECT invite_id, creator_id, creator_email, creator_name, campaign, deliverables,
              post_deadline, manager_email, standard_fee, max_fee, phase,
              escalation_open, escalation_reason, pending_fee, locked_fee, decline_reason,
              counters_sent, clarifications_sent, reminders_sent, holds_sent, outbound_count,
              last_outbound_at, last_inbound_at, close_at, created_at
         FROM invitations WHERE run_id = $1 ORDER BY created_at ASC`,
      [runId],
    );
    res.status(200).json({ invitations });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
}
