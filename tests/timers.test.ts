import { describe, expect, it } from "vitest";
import { dueTimer, hardSlaDue, withinLateReplyWindow, type TimerConfig, type TimerInvitation } from "../src/sched/timers.js";

const cfg: TimerConfig = { remindMin: 60, closeMin: 105, hardCloseMin: 115, slaMin: 120, lateReplyHours: 24 };
const firstSend = new Date("2026-12-01T00:00:00Z");

function minutesAfter(base: Date, m: number): Date {
  return new Date(base.getTime() + m * 60_000);
}

function baseInv(overrides: Partial<TimerInvitation> = {}): TimerInvitation {
  return {
    phase: "OFFERED",
    escalationOpen: false,
    lastOutboundAt: firstSend,
    lastHumanInboundSinceOutboundAt: null,
    remindersSent: 0,
    ...overrides,
  };
}

describe("timers (7.4)", () => {
  it("fires the reminder at 60 minutes, once", () => {
    expect(dueTimer(baseInv(), minutesAfter(firstSend, 59), firstSend, cfg)).toBeNull();
    expect(dueTimer(baseInv(), minutesAfter(firstSend, 60), firstSend, cfg)).toBe("reminder");
    expect(dueTimer(baseInv({ remindersSent: 1 }), minutesAfter(firstSend, 70), firstSend, cfg)).toBeNull();
  });

  it("closes at 105 minutes since the last outbound", () => {
    expect(dueTimer(baseInv({ remindersSent: 1 }), minutesAfter(firstSend, 104), firstSend, cfg)).toBeNull();
    expect(dueTimer(baseInv({ remindersSent: 1 }), minutesAfter(firstSend, 105), firstSend, cfg)).toBe("close");
  });

  it("closes no later than 115 minutes after the run's first send, even if the outbound was recent", () => {
    const lateOutbound = minutesAfter(firstSend, 100);
    const inv = baseInv({ lastOutboundAt: lateOutbound, remindersSent: 1 });
    // Only 15 minutes since outbound (not yet 105m), but 115m since first send.
    expect(dueTimer(inv, minutesAfter(firstSend, 115), firstSend, cfg)).toBe("close");
  });

  it("never fires while an escalation is open", () => {
    expect(dueTimer(baseInv({ escalationOpen: true }), minutesAfter(firstSend, 200), firstSend, cfg)).toBeNull();
  });

  it("never fires once a human reply has landed since the last outbound", () => {
    const inv = baseInv({ lastHumanInboundSinceOutboundAt: minutesAfter(firstSend, 10) });
    expect(dueTimer(inv, minutesAfter(firstSend, 200), firstSend, cfg)).toBeNull();
  });

  it("the hard SLA is due at 120 minutes after the first send", () => {
    expect(hardSlaDue(firstSend, minutesAfter(firstSend, 119), cfg)).toBe(false);
    expect(hardSlaDue(firstSend, minutesAfter(firstSend, 120), cfg)).toBe(true);
  });

  it("the late-reply window is 24 hours after a close", () => {
    const closedAt = minutesAfter(firstSend, 115);
    expect(withinLateReplyWindow(closedAt, minutesAfter(closedAt, 23 * 60), cfg)).toBe(true);
    expect(withinLateReplyWindow(closedAt, minutesAfter(closedAt, 24 * 60 + 1), cfg)).toBe(false);
  });
});
