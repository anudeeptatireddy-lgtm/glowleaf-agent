// `npm run cli -- tick` must run the whole tick, not just take the lock. Nothing here reaches a database or a mailbox.

import { describe, expect, it, vi } from "vitest";

const runTickOnce = vi.hoisted(() => vi.fn(async () => ({ mode: "pipeline" })));
vi.mock("../src/sched/runTickOnce.js", () => ({ runTickOnce }));
vi.mock("../src/store/db.js", () => ({
  sql: () => {
    throw new Error("the CLI tick must go through runTickOnce");
  },
}));

describe("cli tick", () => {
  it("forces one full tick", async () => {
    const argv = process.argv;
    process.argv = ["node", "cli/index.ts", "tick"];
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    try {
      await import("../cli/index.js");
      await vi.waitFor(() => expect(runTickOnce).toHaveBeenCalledWith({ force: true }), { timeout: 500 });
      expect(exit).not.toHaveBeenCalled();
    } finally {
      process.argv = argv;
      log.mockRestore();
      error.mockRestore();
      exit.mockRestore();
    }
  });
});
