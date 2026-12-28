// The scheduler must not keep the database awake when there is nothing to do:
// doing so exhausted Neon's monthly compute and took the agent down.

import { describe, expect, it } from "vitest";
import { QUIET_MS, QuietGate, type Look } from "../src/sched/quiet.js";

const mark = { inboxNext: 10, sentNext: 5 };
const nothingNew: Look = async () => ({ mark, news: false });
const somethingNew: Look = async () => ({ mark, news: true });
const broken: Look = async () => {
  throw new Error("imap down");
};

function gate() {
  let t = 0;
  const g = new QuietGate(() => t);
  return { g, advance: (ms: number) => (t += ms) };
}

describe("quiet gate", () => {
  it("a fresh instance always runs a full tick", async () => {
    expect(await gate().g.canSkip(nothingNew)).toBe(false);
  });

  it("after an idle tick, skips while the mailbox has nothing new", async () => {
    const { g } = gate();
    g.settle(mark, false);
    expect(await g.canSkip(nothingNew)).toBe(true);
  });

  it("wakes for new mail", async () => {
    const { g } = gate();
    g.settle(mark, false);
    expect(await g.canSkip(somethingNew)).toBe(false);
  });

  it("wakes on its own after the quiet period, so nothing waits forever", async () => {
    const { g, advance } = gate();
    g.settle(mark, false);
    advance(QUIET_MS);
    expect(await g.canSkip(nothingNew)).toBe(false);
  });

  it("never goes quiet with work in flight, or with no mailbox mark", async () => {
    const { g } = gate();
    g.settle(mark, true);
    expect(await g.canSkip(nothingNew)).toBe(false);
    g.settle(null, false);
    expect(await g.canSkip(nothingNew)).toBe(false);
  });

  it("a mailbox it cannot read means a full tick, not silence", async () => {
    const { g } = gate();
    g.settle(mark, false);
    expect(await g.canSkip(broken)).toBe(false);
    expect(await g.mark(broken)).toBeNull();
  });

  it("the idle schedule stays well inside 100 compute-hours a month", () => {
    const wakeSeconds = 5 * 60; // the database stays up 5 minutes after its last query
    const hoursPerMonth = 730 * (wakeSeconds / (QUIET_MS / 1000)) * 0.25;
    expect(hoursPerMonth).toBeLessThan(50);
  });
});
