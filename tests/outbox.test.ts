import { describe, expect, it } from "vitest";
import { enqueueOutbox, flushOutboxOnce } from "../src/outbound/outbox.js";
import { SimMail } from "../src/mail/sim.js";
import { FakeNeonDb } from "./harness/fakeNeon.js";
import type { GuardContext, InvitationSnapshot } from "../src/outbound/guard.js";

const now = new Date("2026-12-01T10:00:00Z");

function okGuardCtx(invitation: InvitationSnapshot): GuardContext {
  return {
    sendMode: "sandbox",
    sandboxAllowlist: ["example.com"],
    suppressedEmails: new Set(),
    alreadySentIdempotencyKeys: new Set(),
    runHalted: false,
    globalKillSwitch: false,
    quota24h: { count: 0, stop: 450 },
    outboundCap: 6,
    budgetCaps: { clarificationCap: 1, reminderCap: 1, counterCap: 1, holdCap: 1 },
    invitation,
  };
}

function invSnap(): InvitationSnapshot {
  return {
    inviteId: "INV-001",
    creatorEmail: "riya@example.com",
    managerEmail: "manager@example.com",
    phase: "OFFERED",
    maxFee: 14_000,
    offerOnTable: 10_000,
    lockedFee: null,
    creatorVerifiedFigure: null,
    countersSent: 0,
    clarificationsSent: 0,
    remindersSent: 0,
    holdsSent: 0,
    outboundCount: 0,
  };
}

describe("exactly-once outbox (9.4)", () => {
  it("sends an enqueued row exactly once, even if flushed twice", async () => {
    const db = new FakeNeonDb();
    const mail = new SimMail();

    const { inserted } = await enqueueOutbox(db.client, {
      inviteId: "INV-001",
      kind: "T01",
      to: "riya@example.com",
      subject: "[INV-001] Glowleaf x Riya: Launch",
      body: "Hi Riya,\n\nWe'd love to work with you.\n\nTeam Glowleaf",
      idempotencyKey: "INV-001:T01:1",
    });
    expect(inserted).toBe(true);

    await flushOutboxOnce({ client: db.client, transport: mail, now, resolveGuardContext: async () => okGuardCtx(invSnap()) });
    expect(mail.sent).toHaveLength(1);
    expect(db.outbox[0].status).toBe("SENT");

    // A10: re-flushing changes nothing further (nothing left PENDING/SENDING to claim).
    await flushOutboxOnce({ client: db.client, transport: mail, now, resolveGuardContext: async () => okGuardCtx(invSnap()) });
    expect(mail.sent).toHaveLength(1);
  });

  it("enqueueing the same idempotency key twice inserts only once", async () => {
    const db = new FakeNeonDb();
    const row = {
      inviteId: "INV-001",
      kind: "T01",
      to: "riya@example.com",
      subject: "[INV-001] Glowleaf x Riya: Launch",
      body: "Hi Riya,\n\nText.\n\nTeam Glowleaf",
      idempotencyKey: "INV-001:T01:1",
    };
    const first = await enqueueOutbox(db.client, row);
    const second = await enqueueOutbox(db.client, row);
    expect(first.inserted).toBe(true);
    expect(second.inserted).toBe(false);
    expect(db.outbox).toHaveLength(1);
  });

  it("reconciles a send that succeeded but crashed before the SENT write, instead of resending (11.2)", async () => {
    const db = new FakeNeonDb();
    await enqueueOutbox(db.client, {
      inviteId: "INV-001",
      kind: "T01",
      to: "riya@example.com",
      subject: "[INV-001] Glowleaf x Riya: Launch",
      body: "Hi Riya,\n\nText.\n\nTeam Glowleaf",
      idempotencyKey: "INV-001:T01:1",
    });

    const messageId = db.outbox[0].message_id_header!;
    // A transport whose send() always throws, but which DID file the message
    // in Sent (simulating a crash that happened after the real SMTP accept).
    const flakyTransport = {
      fetchNew: async () => [],
      send: async () => {
        throw new Error("connection reset after accept");
      },
      findSent: async (id: string) => id === messageId,
    };

    const result = await flushOutboxOnce({ client: db.client, transport: flakyTransport, now, resolveGuardContext: async () => okGuardCtx(invSnap()) });
    expect(result.reconciledAsSent).toBe(1);
    expect(db.outbox[0].status).toBe("SENT");
  });

  it("blocks a send the guard rejects, and never calls the transport", async () => {
    const db = new FakeNeonDb();
    const mail = new SimMail();
    await enqueueOutbox(db.client, {
      inviteId: "INV-001",
      kind: "T01",
      to: "wrong-recipient@example.com",
      subject: "[INV-001] Glowleaf x Riya: Launch",
      body: "Hi Riya,\n\nText.\n\nTeam Glowleaf",
      idempotencyKey: "INV-001:T01:1",
    });

    await flushOutboxOnce({ client: db.client, transport: mail, now, resolveGuardContext: async () => okGuardCtx(invSnap()) });
    expect(mail.sent).toHaveLength(0);
    expect(db.outbox[0].status).toBe("BLOCKED");
  });
});
