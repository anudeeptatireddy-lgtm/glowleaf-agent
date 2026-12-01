import type { VercelRequest, VercelResponse } from "@vercel/node";
import { dbClient } from "./_client.js";

// Most recent outbox entries across all runs, for the dashboard's activity
// feed. PENDING/SENDING first (what's about to go out or is stuck), then the
// most recently sent/failed.
export default async function handler(_req: VercelRequest, res: VercelResponse) {
  const client = dbClient();
  try {
    const rows = await client(
      `SELECT id, invite_id, kind, "to", subject, status, attempts, sent_at, created_at
         FROM outbox
         ORDER BY (status IN ('PENDING','SENDING')) DESC, created_at DESC
         LIMIT 100`,
    );
    res.status(200).json({ outbox: rows });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
}
