// The one place that wires a real Neon client + real/sim transport into a
// single tick (lock -> pipeline -> outbox flush). Shared by api/tick.ts (the
// pinger-driven path, secret-gated) and api/dashboard/tick.ts (an operator
// clicking "Run tick now" from the dashboard) so there is exactly one
// implementation of what a tick does, not two that can drift apart.

import { sql } from "../store/db.js";
import { tick } from "./tick.js";
import { runPipelineTick, type PipelineTickConfig } from "./pipelineTick.js";
import { SystemClock } from "../clock.js";
import { config } from "../config.js";
import { ImapSmtpTransport, lookAtMailbox, type MailboxMark } from "../mail/imapSmtp.js";
import { QuietGate, WORK_IN_FLIGHT_SQL, type Look } from "./quiet.js";
import { buildChainFromConfig } from "../reading/buildChain.js";
import { makeModelResolver } from "../reading/resolver.js";
import { drainLlmDiagnostics } from "../reading/chain.js";
import { makeAckResolver } from "../reading/ack.js";
import { quotaSnapshots, type QuotaSnapshot } from "../reading/quota.js";
import { NeonReadingCache } from "../reading/cache.js";

const gate = new QuietGate();

/** `force` runs a full tick whatever the quiet gate says (an upload, the dashboard button). */
export async function runTickOnce(opts: { force?: boolean } = {}): Promise<Record<string, unknown>> {
  const mailConfigured =
    config.mailBackend === "imap_smtp" && config.mailUser && config.mailAppPassword && config.imapHost && config.smtpHost;
  const mailCfg = { imapHost: config.imapHost, smtpHost: config.smtpHost, user: config.mailUser, appPassword: config.mailAppPassword };
  const look: Look = (since?: MailboxMark) => lookAtMailbox(mailCfg, since);

  if (mailConfigured && !opts.force && (await gate.canSkip(look))) return { mode: "quiet" };
  const mark = mailConfigured ? await gate.mark(look) : null;

  const neonClient = sql();
  const client = (text: string, params: unknown[] = []) => neonClient(text, params) as unknown as Promise<any[]>;

  const db = { query: (text: string, params: unknown[] = []) => client(text, params) as unknown as Promise<any[]> };
  const lockResult = await tick({
    clock: new SystemClock(),
    db,
    pingHeartbeat: async (url) => {
      await fetch(url, { method: "GET" });
    },
  });

  // Matches api/tick.ts's original behavior exactly: without a real mailbox
  // configured, a tick is lock+heartbeat only. It must NEVER fall back to a
  // fake transport here — SimMail's send() doesn't deliver anything, and the
  // outbox would still mark rows SENT, silently losing real notifications.
  if (lockResult.halted || !lockResult.lockAcquired || !mailConfigured) {
    if (lockResult.lockAcquired) await client(`UPDATE tick_lock SET lease_until = NULL WHERE id = 1`, []).catch(() => undefined);
    return { mode: mailConfigured ? "pipeline" : "heartbeat-only", ...lockResult };
  }

  try {
    return await runLocked();
  } finally {
    // Release the single-instance lease as soon as this tick is done. Without
    // this the 2-minute lease blocks every other tick for 2 minutes, which
    // turns a 30-second ticker into a 2-minute reply delay.
    await client(`UPDATE tick_lock SET lease_until = NULL WHERE id = 1`, []).catch(() => undefined);
  }

  async function runLocked(): Promise<Record<string, unknown>> {
  const transport = new ImapSmtpTransport(client, { ...mailCfg, commandFrom: config.uploaders });

  const chain = buildChainFromConfig();
  const baseResolver = chain.length > 0 ? makeModelResolver(chain, new NeonReadingCache(client), config.llmTimeoutS * 1000) : undefined;
  // A dead or revoked model key is silent by design (the rules-only reader takes over), so count how often
  // that happened this tick. Counts, plus the provider's short failure reason (status line / error class); never text or a key.
  const llm: { providers: number; readings: number; fallbacks: number; errors?: string[]; quota?: QuotaSnapshot[] } = { providers: chain.length, readings: 0, fallbacks: 0 };
  let lastReadingFromModel = false;
  const modelResolver: typeof baseResolver = baseResolver
    ? async (cleanText, candidates) => {
        const reading = await baseResolver(cleanText, candidates);
        lastReadingFromModel = reading !== null;
        if (reading) llm.readings += 1;
        else llm.fallbacks += 1;
        return reading;
      }
    : undefined;
  // The personal touch is only attempted when the model just read this very message: a model that is down or
  // misconfigured is not asked a second time per reply. Messages are processed one at a time, so the flag is current.
  const baseAck = chain.length > 0 ? makeAckResolver(chain, config.llmTimeoutS * 1000) : undefined;
  const ackResolver = baseAck ? async (cleanText: string) => (lastReadingFromModel ? baseAck(cleanText) : null) : undefined;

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
    trustRoster: config.trustRoster,
    operatorEmail: config.operatorEmail,
    globalHalt: config.halted,
    sendQuotaStop: config.sendQuotaStop,
    uploaders: config.uploaders,
  };

  const result = await runPipelineTick({ client, transport, clock: new SystemClock(), config: pipelineConfig, modelResolver, ackResolver });
  const errors = drainLlmDiagnostics();
  if (errors.length > 0) llm.errors = errors;
  const quota = quotaSnapshots();
  if (llm.readings + llm.fallbacks > 0 || llm.errors) console.log("[tick] model:", JSON.stringify({ providers: llm.providers, readings: llm.readings, fallbacks: llm.fallbacks, errors: llm.errors }));
  if (quota.length > 0) llm.quota = quota; // remaining free requests/tokens and when they reset, as the provider reports them

  // A mail backlog, or anything still waiting on a timer or a retry, keeps the ticker at full speed.
  const busy = transport.behind || Number(result.messagesDeferred) > 0 || (await client(WORK_IN_FLIGHT_SQL).then((rows) => rows.length > 0, () => true));
  gate.settle(mark, busy);
  return { mode: mailConfigured ? "pipeline" : "pipeline-simmail", sendMode: config.sendMode, rosterTrusted: config.trustRoster && config.sendMode === "sandbox", ...result, llm };
  }
}
