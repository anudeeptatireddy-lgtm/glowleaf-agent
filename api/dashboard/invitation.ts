import type { VercelRequest, VercelResponse } from "@vercel/node";
import { dbClient } from "./_client.js";

// This endpoint has no login, so it shows only the agent's own creator mail: never what a creator or manager wrote.
// Full detail for one invitation: the row itself, its message thread
// (inbound + outbound, redacted analysis included), its outbox entries and
// any escalations — everything the dashboard's thread view shows.
export default async function handler(req: VercelRequest, res: VercelResponse) {
  const inviteId = typeof req.query.inviteId === "string" ? req.query.inviteId : undefined;
  if (!inviteId) {
    res.status(400).json({ error: "inviteId is required" });
    return;
  }
  const client = dbClient();
  try {
    const invRows = await client(`SELECT * FROM invitations WHERE invite_id = $1`, [inviteId]);
    if (invRows.length === 0) {
      res.status(404).json({ error: "not found" });
      return;
    }
    const messages = await client(
      `SELECT id, direction, message_id_header, in_reply_to, "from", "to", subject,
              received_at, CASE WHEN direction = 'outbound' AND lower("to") = lower($2) THEN clean_text END AS clean_text,
              source_kind, sender_verified, processed_at, analysis_json
         FROM messages WHERE invite_id = $1 ORDER BY received_at ASC`,
      [inviteId, invRows[0].creator_email],
    );
    const outbox = await client(
      `SELECT id, kind, "to", subject, status, attempts, sent_at, created_at
         FROM outbox WHERE invite_id = $1 ORDER BY created_at ASC`,
      [inviteId],
    );
    const escalations = await client(
      `SELECT id, reason, urgent, opened_at, status, decision, decided_at
         FROM escalations WHERE invite_id = $1 ORDER BY opened_at ASC`,
      [inviteId],
    );
    const events = await client(
      `SELECT id, at, actor, type, rule_id FROM events WHERE invite_id = $1 ORDER BY at ASC LIMIT 200`,
      [inviteId],
    );
    res.status(200).json({ invitation: invRows[0], messages, outbox, escalations, events });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
}
