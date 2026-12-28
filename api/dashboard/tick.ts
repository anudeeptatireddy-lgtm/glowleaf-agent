import type { VercelRequest, VercelResponse } from "@vercel/node";
import { runTickOnce } from "../../src/sched/runTickOnce.js";

// "Run tick now" button. Shares the exact same tick implementation as the
// pinger-driven /api/tick (src/sched/runTickOnce.ts) — this is not a second
// code path, just a second caller of the one that exists.
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "POST only" });
    return;
  }
  try {
    const result = await runTickOnce({ force: true });
    res.status(200).json(result);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
}
