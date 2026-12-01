// Timers (PRD 7.4). Evaluated from wall-clock time on every tick, so
// downtime delays them but never skips them (4).

import type { Phase } from "../policy/types.js";

const AWAITING_PHASES: Phase[] = ["OFFERED", "CLARIFYING", "COUNTERED"];

export interface TimerConfig {
  remindMin: number;
  closeMin: number;
  hardCloseMin: number;
  slaMin: number;
  lateReplyHours: number;
}

export interface TimerInvitation {
  phase: Phase;
  escalationOpen: boolean;
  lastOutboundAt: Date | null;
  /** Null unless a *human* reply (not an out-of-office) arrived after lastOutboundAt (7.4: "An out-of-office reply is not a human reply"). */
  lastHumanInboundSinceOutboundAt: Date | null;
  remindersSent: number;
}

export type TimerAction = "reminder" | "close" | null;

/** Which, if any, of the reminder/close timers is due for this invitation right now. */
export function dueTimer(inv: TimerInvitation, now: Date, runFirstSendAt: Date, cfg: TimerConfig): TimerAction {
  if (!AWAITING_PHASES.includes(inv.phase)) return null;
  if (inv.escalationOpen) return null; // "suspends the reminder and close timers" (7.4)
  if (inv.lastHumanInboundSinceOutboundAt) return null; // already replied since the last outbound
  if (!inv.lastOutboundAt) return null;

  const minutesSinceOutbound = (now.getTime() - inv.lastOutboundAt.getTime()) / 60_000;
  const minutesSinceFirstSend = (now.getTime() - runFirstSendAt.getTime()) / 60_000;

  if (minutesSinceOutbound >= cfg.closeMin || minutesSinceFirstSend >= cfg.hardCloseMin) {
    return "close";
  }
  if (inv.remindersSent === 0 && minutesSinceOutbound >= cfg.remindMin) {
    return "reminder";
  }
  return null;
}

/** 120 minutes after the run's first send: close anything still awaiting, then send the summary. */
export function hardSlaDue(runFirstSendAt: Date, now: Date, cfg: Pick<TimerConfig, "slaMin">): boolean {
  return (now.getTime() - runFirstSendAt.getTime()) / 60_000 >= cfg.slaMin;
}

/** A reply within this window of a close reopens the invitation (C10); after it, only a notification. */
export function withinLateReplyWindow(closedAt: Date, now: Date, cfg: Pick<TimerConfig, "lateReplyHours">): boolean {
  return (now.getTime() - closedAt.getTime()) / 3_600_000 < cfg.lateReplyHours;
}
