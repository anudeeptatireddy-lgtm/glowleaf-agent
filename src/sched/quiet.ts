// Neon's free plan allows 100 compute-hours a month, and the database only goes
// to sleep after 5 minutes with no query. A ticker that queries every 30 s keeps
// it awake all month (about 180 hours); that used up the allowance and stopped
// the agent on 20 Dec 2026. So when nothing is in flight, a tick leaves the
// database alone and only looks at the mailbox.

import type { MailboxMark } from "../mail/imapSmtp.js";

/** The longest the database is left alone before a full tick checks it anyway. */
export const QUIET_MS = 20 * 60_000;

export type Look = (since?: MailboxMark) => Promise<{ mark: MailboxMark; news: boolean }>;

/** Lives as long as the warm function instance. A cold start simply runs one full tick. */
export class QuietGate {
  private state: { until: number; mark: MailboxMark } | null = null;

  constructor(private now: () => number = () => Date.now()) {}

  /** True when this tick has nothing to do, decided without touching the database. */
  async canSkip(look: Look): Promise<boolean> {
    if (!this.state || this.now() >= this.state.until) return false;
    try {
      return !(await look(this.state.mark)).news;
    } catch {
      return false; // can't see the mailbox: run the full tick, which reports why
    }
  }

  /** Taken before a full tick, so anything arriving while it runs wakes the next one. */
  async mark(look: Look): Promise<MailboxMark | null> {
    try {
      return (await look()).mark;
    } catch {
      return null;
    }
  }

  settle(mark: MailboxMark | null, busy: boolean): void {
    this.state = !busy && mark ? { until: this.now() + QUIET_MS, mark } : null;
  }
}

/** Anything a later tick must still do on its own, without new mail to prompt it. */
export const WORK_IN_FLIGHT_SQL = `
  SELECT 1 AS busy FROM runs WHERE status = 'ACTIVE' AND created_at > now() - interval '6 hours'
  UNION ALL
  SELECT 1 FROM outbox WHERE status IN ('PENDING','SENDING') AND created_at > now() - interval '6 hours'
  UNION ALL
  SELECT 1 FROM messages WHERE direction = 'inbound' AND processed_at IS NULL AND received_at > now() - interval '1 hour'
  LIMIT 1`;
