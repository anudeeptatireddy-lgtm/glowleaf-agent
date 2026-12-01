import type { VercelRequest, VercelResponse } from "@vercel/node";
import { sql } from "../src/store/db.js";
import { tick } from "../src/sched/tick.js";
import { SystemClock } from "../src/clock.js";
import { config } from "../src/config.js";

// Vercel's free Cron Jobs run at most once a day, which can't drive the
// 60/105/120-minute timers in PRD section 7.4. Instead an external free
// pinger (e.g. cron-job.org) calls this endpoint every minute. The shared
// secret stops anyone else from doing the same.
export default async function handler(req: VercelRequest, res: VercelResponse) {
  const key = (req.query.key as string) ?? req.headers["x-tick-secret"];
  if (!config.tickSecret || key !== config.tickSecret) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }

  const client = sql();
  const db = {
    query: (text: string, params: unknown[] = []) => client(text, params) as unknown as Promise<any[]>,
  };

  try {
    const result = await tick({
      clock: new SystemClock(),
      db,
      pingHeartbeat: async (url) => {
        await fetch(url, { method: "GET" });
      },
    });
    res.status(200).json(result);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
}
