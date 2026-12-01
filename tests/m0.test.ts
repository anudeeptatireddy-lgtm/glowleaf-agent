import { describe, expect, it } from "vitest";
import path from "node:path";
import { tick } from "../src/sched/tick.js";
import { SimClock } from "../src/clock.js";
import { SimMail } from "../src/mail/sim.js";
import { loadScenario, parseOffsetMinutes } from "./harness/scenario.js";
import { FakeTickLockDb } from "./harness/fakeDb.js";

describe("M0 skeleton", () => {
  it("runs the trivial scenario, advancing the injected clock per step", async () => {
    const scenario = loadScenario(path.join(import.meta.dirname, "scenarios/m0-trivial.yaml"));
    const clock = new SimClock();
    const db = new FakeTickLockDb();

    let lastOffset = 0;
    for (const step of scenario.script) {
      const offset = parseOffsetMinutes(step.at);
      clock.advanceMinutes(offset - lastOffset);
      lastOffset = offset;

      const result = await tick({ clock, db });
      expect(result.halted).toBe(false);
    }
  });

  it("is safe to resume after a simulated kill: a second tick with the lock already held does no extra work", async () => {
    const clock = new SimClock();
    const db = new FakeTickLockDb();

    const first = await tick({ clock, db });
    expect(first.lockAcquired).toBe(true);

    // Simulate the process dying mid-tick and another invocation starting
    // immediately (11.2 "two agent processes started"): the lease is still
    // held, so the second call must not acquire it.
    const second = await tick({ clock, db });
    expect(second.lockAcquired).toBe(false);

    // After the lease window passes, a resumed tick acquires it again.
    clock.advanceMinutes(3);
    const third = await tick({ clock, db });
    expect(third.lockAcquired).toBe(true);
  });

  it("SimMail records sends and never redelivers an already-seen Message-ID", async () => {
    const mail = new SimMail();
    mail.deliver({
      messageId: "<m1@example.com>",
      from: "creator@example.com",
      to: "agent@example.com",
      subject: "hi",
      bodyText: "hello",
      headers: {},
      attachments: [],
    });

    const firstFetch = await mail.fetchNew();
    expect(firstFetch).toHaveLength(1);

    const secondFetch = await mail.fetchNew();
    expect(secondFetch).toHaveLength(0);
  });
});
