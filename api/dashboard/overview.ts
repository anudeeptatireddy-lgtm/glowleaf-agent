import type { VercelRequest, VercelResponse } from "@vercel/node";
import { dbClient } from "./_client.js";

// Read-only summary for the dashboard's home view: every run plus a count of
// its invitations by phase, newest run first.
export default async function handler(_req: VercelRequest, res: VercelResponse) {
  const client = dbClient();
  try {
    const runs = await client(
      `SELECT run_id, uploader, status, first_send_at, summary_sent_at, created_at
         FROM runs ORDER BY created_at DESC LIMIT 50`,
    );
    const counts = await client(
      `SELECT run_id, phase, count(*)::int AS n FROM invitations GROUP BY run_id, phase`,
    );
    const byRun: Record<string, Record<string, number>> = {};
    for (const row of counts) {
      byRun[row.run_id] ??= {};
      byRun[row.run_id][row.phase] = row.n;
    }
    res.status(200).json({
      runs: runs.map((r) => ({ ...r, phaseCounts: byRun[r.run_id] ?? {} })),
    });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
}
