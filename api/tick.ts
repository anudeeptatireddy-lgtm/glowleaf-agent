import type { VercelRequest, VercelResponse } from "@vercel/node";
import { sql } from "../src/store/db.js";
import { tick } from "../src/sched/tick.js";
import { runPipelineTick, type PipelineTickConfig } from "../src/sched/pipelineTick.js";
import { SystemClock } from "../src/clock.js";
import { config } from "../src/config.js";
import { ImapSmtpTransport } from "../src/mail/imapSmtp.js";
import { buildChainFromConfig } from "../src/reading/buildChain.js";
import { makeModelResolver } from "../src/reading/resolver.js";
import { NeonReadingCache } from "../src/reading/cache.js";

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

  const neonClient = sql();
  const client = (text: string, params: unknown[] = []) => neonClient(text, params) as unknown as Promise<any[]>;

  try {
    // Always go through tick() first: it's the single-instance lock + halt
    // check + heartbeat (M0). Only a tick that actually acquired the lock
    // (and isn't halted) goes on to run the full pipeline below — skipping
    // this for the real-transport path would mean two overlapping pinger
    // requests could run the pipeline concurrently with no lock at all.
    const db = { query: (text: string, params: unknown[] = []) => client(text, params) as unknown as Promise<any[]> };
    const lockResult = await tick({
      clock: new SystemClock(),
      db,
      pingHeartbeat: async (url) => {
        await fetch(url, { method: "GET" });
      },
    });

    const mailConfigured =
      config.mailBackend === "imap_smtp" && config.mailUser && config.mailAppPassword && config.imapHost && config.smtpHost;

    if (lockResult.halted || !lockResult.lockAcquired || !mailConfigured) {
      res.status(200).json({ mode: mailConfigured ? "pipeline" : "heartbeat-only", ...lockResult });
      return;
    }

    const transport = new ImapSmtpTransport(client, {
      imapHost: config.imapHost,
      smtpHost: config.smtpHost,
      user: config.mailUser,
      appPassword: config.mailAppPassword,
    });

    const chain = buildChainFromConfig();
    const modelResolver = chain.length > 0 ? makeModelResolver(chain, new NeonReadingCache(client), config.llmTimeoutS * 1000) : undefined;

    const pipelineConfig: PipelineTickConfig = {
      timers: {
        remindMin: config.remindMin,
        closeMin: config.closeMin,
        hardCloseMin: config.hardCloseMin,
        slaMin: config.slaMin,
        lateReplyHours: config.lateReplyHours,
      },
      outboundCap: config.outboundCap,
      sendMode: config.sendMode,
      sandboxAllowlist: config.sandboxAllowlist,
      operatorEmail: config.operatorEmail,
      globalHalt: config.halted,
      sendQuotaStop: config.sendQuotaStop,
      uploaders: config.uploaders,
    };

    const result = await runPipelineTick({ client, transport, clock: new SystemClock(), config: pipelineConfig, modelResolver });
    res.status(200).json({ mode: "pipeline", ...result });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
}
