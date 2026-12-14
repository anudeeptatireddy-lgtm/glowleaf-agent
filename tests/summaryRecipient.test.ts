// The summary is the manager's mail: it must reach the roster's manager_email, not the uploader.
// (Found in the Mesa evaluation: "no Creator outreach summary reached the manager" - it had gone to the uploader.)

import { describe, expect, it } from "vitest";
import { addInvitation, cfg, sentTo, tick, world } from "./harness/edgeKit.js";

async function pastSla(w: ReturnType<typeof world>, config = cfg) {
  w.clock.advanceMinutes(125);
  await tick(w, config);
}

const summaries = (w: ReturnType<typeof world>) => w.mail.sent.filter((m) => m.subject === "Creator outreach summary");

describe("who gets the Creator outreach summary", () => {
  it("the roster's manager gets it, and the uploader does not", async () => {
    const w = world();
    addInvitation(w, { manager_email: "squad_1@example.com" });
    await pastSla(w);
    expect(summaries(w).map((m) => m.to)).toEqual(["squad_1@example.com"]);
    expect(sentTo(w, "boss@glowleaf.com").filter((m) => m.subject === "Creator outreach summary")).toHaveLength(0);
  });

  it("once per run: later ticks add nothing", async () => {
    const w = world();
    addInvitation(w, { manager_email: "squad_1@example.com" });
    await pastSla(w);
    await pastSla(w);
    expect(summaries(w)).toHaveLength(1);
  });

  it("a run with two managers sends each of them one full summary", async () => {
    const w = world();
    addInvitation(w, { invite_id: "INV-A", manager_email: "m1@example.com" });
    addInvitation(w, { invite_id: "INV-B", manager_email: "m2@example.com" });
    await pastSla(w);
    await pastSla(w);
    const got = summaries(w);
    expect(got.map((m) => m.to).sort()).toEqual(["m1@example.com", "m2@example.com"]);
    for (const m of got) expect(m.body).toMatch(/INV-A[^\n]*\nINV-B/);
  });

  it("a manager outside the sandbox allowlist is reached when the roster is trusted", async () => {
    const w = world();
    addInvitation(w, { manager_email: "squad_1@pg27.mesaschool.co" });
    await pastSla(w, { ...cfg, trustRoster: true });
    expect(summaries(w).map((m) => m.to)).toEqual(["squad_1@pg27.mesaschool.co"]);
    expect(w.db.outbox.filter((o: any) => o.status === "BLOCKED")).toHaveLength(0);
  });

  it("without roster trust the same outside manager is still held back by the sandbox", async () => {
    const w = world();
    addInvitation(w, { manager_email: "squad_1@pg27.mesaschool.co" });
    await pastSla(w, cfg);
    expect(summaries(w)).toHaveLength(0);
  });

  it("dry mode never reaches an outside manager, trusted roster or not", async () => {
    const w = world();
    addInvitation(w, { manager_email: "squad_1@pg27.mesaschool.co" });
    await pastSla(w, { ...cfg, sendMode: "dry", trustRoster: true });
    expect(summaries(w)).toHaveLength(0);
  });
});
