import type { Clock } from "../clock.js";
import { config } from "../config.js";

export interface TickDeps {
  clock: Clock;
  db: {
    query: (text: string, params?: unknown[]) => Promise<any[]>;
  };
  /** Best-effort heartbeat ping; tests supply a recording stub. */
  pingHeartbeat?: (url: string) => Promise<void>;
}

export interface TickResult {
  ranAt: Date;
  halted: boolean;
  lockAcquired: boolean;
  heartbeatPinged: boolean;
}

const LEASE_MINUTES = 2;

/**
 * One re-entrant tick (PRD section 4). M0 implements only the parts that
 * don't depend on ingest/policy/outbound, which land in later milestones:
 * the halt check, the single-instance lease, and the heartbeat ping. Every
 * later milestone adds steps here; none of the existing steps change shape,
 * so a crash between any two steps is always safe to resume by calling
 * `tick()` again.
 */
export async function tick(deps: TickDeps): Promise<TickResult> {
  const now = deps.clock.now();

  if (config.halted) {
    return { ranAt: now, halted: true, lockAcquired: false, heartbeatPinged: false };
  }

  const lockRows = await deps.db.query(
    `UPDATE tick_lock
       SET locked_at = $1, lease_until = $2
     WHERE id = 1 AND (lease_until IS NULL OR lease_until < $1)
     RETURNING id`,
    [now.toISOString(), new Date(now.getTime() + LEASE_MINUTES * 60_000).toISOString()],
  );
  const lockAcquired = lockRows.length === 1;

  let heartbeatPinged = false;
  if (lockAcquired && config.healthcheckUrl && deps.pingHeartbeat) {
    try {
      await deps.pingHeartbeat(config.healthcheckUrl);
      heartbeatPinged = true;
    } catch {
      // Best-effort only (11.4.2): a failed ping is how the dead-man switch
      // notices trouble, not a reason to fail the tick.
    }
  }

  // Later milestones insert here, in order (section 4):
  //   2. Ingest any new roster email.
  //   3. Fetch replies and store them by Message-ID.
  //   4. Process each unprocessed message.
  //   5. Fire due timers.
  //   6. Flush the outbox through the guard.
  //   7. Send the summary if due.

  return { ranAt: now, halted: false, lockAcquired, heartbeatPinged };
}
