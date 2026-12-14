// The summary is the manager's mail: it must reach the roster's manager_email, not only the uploader.
// (Found in the Mesa evaluation: "no Creator outreach summary reached the manager" - it had gone to the uploader.)

import { describe, expect, it } from "vitest";
import { addInvitation, cfg, tick, world } from "./harness/edgeKit.js";

async function pastSla(w: ReturnType<typeof world>, config = cfg) {
  w.clock.advanceMinutes(125);
  await tick(w, config);
}

const summaries = (w: ReturnType<typeof world>) => w.mail.sent.filter((m) => m.subject === "Creator outreach summary");
const summaryTo = (w: ReturnType<typeof world>, to: string) => summaries(w).filter((m) => m.to === to);

describe("who gets the Creator outreach summary", () => {
  it("the roster's manager gets it, and the uploader keeps a full copy", async () => {
    const w = world();
    addInvitation(w, { invite_id: "INV-A", manager_email: "squad_1@example.com" });
    await pastSla(w);
    expect(summaryTo(w, "squad_1@example.com")).toHaveLength(1);
    expect(summaryTo(w, "boss@glowleaf.com")).toHaveLength(1);
    expect(summaries(w)).toHaveLength(2);
  });

  it("once per run: later ticks add nothing", async () => {
    const w = world();
    addInvitation(w, { manager_email: "squad_1@example.com" });
    await pastSla(w);
    const n = summaries(w).length;
    await pastSla(w);
    expect(summaries(w)).toHaveLength(n);
  });

  it("with two managers, each sees only their own invitations; the uploader sees all", async () => {
    const w = world();
    addInvitation(w, { invite_id: "INV-A", manager_email: "m1@example.com" });
    addInvitation(w, { invite_id: "INV-B", manager_email: "m2@example.com" });
    await pastSla(w);
    await pastSla(w);
    const m1 = summaryTo(w, "m1@example.com");
    const m2 = summaryTo(w, "m2@example.com");
    expect(m1).toHaveLength(1);
    expect(m2).toHaveLength(1);
    expect(m1[0].body).toContain("INV-A");
    expect(m1[0].body).not.toContain("INV-B");
    expect(m2[0].body).toContain("INV-B");
    expect(m2[0].body).not.toContain("INV-A");
    const all = summaryTo(w, "boss@glowleaf.com");
    expect(all).toHaveLength(1);
    expect(all[0].body).toMatch(/INV-A[^\n]*\nINV-B/);
  });

  it("when the uploader is also the manager, they get one full summary, not two", async () => {
    const w = world();
    addInvitation(w, { invite_id: "INV-A", manager_email: "boss@glowleaf.com" });
    addInvitation(w, { invite_id: "INV-B", manager_email: "boss@glowleaf.com" });
    await pastSla(w);
    expect(summaries(w)).toHaveLength(1);
    expect(summaries(w)[0].body).toMatch(/INV-A[^\n]*\nINV-B/);
  });

  it("a manager outside the sandbox allowlist is reached when the roster is trusted", async () => {
    const w = world();
    addInvitation(w, { manager_email: "squad_1@pg27.mesaschool.co" });
    await pastSla(w, { ...cfg, trustRoster: true });
    expect(summaryTo(w, "squad_1@pg27.mesaschool.co")).toHaveLength(1);
    expect(w.db.outbox.filter((o: any) => o.status === "BLOCKED")).toHaveLength(0);
  });

  it("without roster trust the same outside manager is still held back by the sandbox", async () => {
    const w = world();
    addInvitation(w, { manager_email: "squad_1@pg27.mesaschool.co" });
    await pastSla(w, cfg);
    expect(summaryTo(w, "squad_1@pg27.mesaschool.co")).toHaveLength(0);
  });

  it("dry mode never reaches an outside manager, trusted roster or not", async () => {
    const w = world();
    addInvitation(w, { manager_email: "squad_1@pg27.mesaschool.co" });
    await pastSla(w, { ...cfg, sendMode: "dry", trustRoster: true });
    expect(summaryTo(w, "squad_1@pg27.mesaschool.co")).toHaveLength(0);
  });
});
