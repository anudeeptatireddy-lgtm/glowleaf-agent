import type { VercelRequest, VercelResponse } from "@vercel/node";
import { config } from "../src/config.js";
import { runTickOnce } from "../src/sched/runTickOnce.js";

// Vercel's free Cron Jobs run at most once a day, which can't drive the
// 60/105/120-minute timers in PRD section 7.4. Instead an external free
// pinger (e.g. cron-job.org) calls this endpoint every minute. The shared
// secret stops anyone else from doing the same.
export default async function handler(req: VercelRequest, res: VercelResponse) {
  const key = (req.query.key as string) ?? req.headers["x-tick-secret"];
  // Vercel's own daily cron (a free backstop if the GitHub Actions ticker ever
  // stalls) authenticates with `Authorization: Bearer $CRON_SECRET`.
  const cronSecret = process.env.CRON_SECRET;
  const viaCron = !!cronSecret && req.headers.authorization === `Bearer ${cronSecret}`;
  if (!viaCron && (!config.tickSecret || key !== config.tickSecret)) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }

  try {
    const result = await runTickOnce();
    res.status(200).json(result);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
}
