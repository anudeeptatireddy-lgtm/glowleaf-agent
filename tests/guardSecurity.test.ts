import { describe, expect, it } from "vitest";
import { runGuard, type GuardContext, type InvitationSnapshot, type OutboundCandidate } from "../src/outbound/guard.js";

function invSnap(overrides: Partial<InvitationSnapshot> = {}): InvitationSnapshot {
  return {
    inviteId: "INV-001",
    creatorEmail: "riya@example.com",
    managerEmail: "manager@example.com",
    phase: "COUNTERED",
    maxFee: 14_000,
    offerOnTable: 10_000,
    lockedFee: null,
    creatorVerifiedFigure: null,
    countersSent: 0,
    clarificationsSent: 0,
    remindersSent: 0,
    holdsSent: 0,
    outboundCount: 1,
    ...overrides,
  };
}

function baseCtx(overrides: Partial<GuardContext> = {}): GuardContext {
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
    invitation: invSnap(),
    ...overrides,
  };
}

describe("guard security fixes", () => {
  it("never lets a figure above max_fee through in a template other than T04, even if it matches creatorVerifiedFigure", () => {
    const candidate: OutboundCandidate = {
      kind: "T02", // confirm — must never carry an above-max fee, under any circumstance
      to: "riya@example.com",
      subject: "[INV-001] Glowleaf x Riya: Launch",
      body: "Hi Riya,\n\nConfirmed: ₹18,000.\n\nTeam Glowleaf",
      idempotencyKey: "k1",
      recipientType: "creator",
    };
    const ctx = baseCtx({ invitation: invSnap({ phase: "CONFIRMED", creatorVerifiedFigure: 18_000, lockedFee: 18_000 }) });
    expect(runGuard(candidate, ctx)).toMatchObject({ ok: false, code: "G4" });
  });

  it("blocks all further creator mail once the manager has HANDLEd the escalation", () => {
    const candidate: OutboundCandidate = {
      kind: "T14",
      to: "riya@example.com",
      subject: "[INV-001] Glowleaf x Riya: Launch",
      body: "Hi Riya,\n\nQuick answers.\n\nTeam Glowleaf",
      idempotencyKey: "k2",
      recipientType: "creator",
    };
    expect(runGuard(candidate, baseCtx({ isHandledEscalation: true, invitation: invSnap({ phase: "OFFERED" }) }))).toMatchObject({
      ok: false,
      code: "G3",
    });
  });

  it("resolves the sandbox-allowlist domain from the LAST '@', not the first", () => {
    const candidate: OutboundCandidate = {
      kind: "T01",
      to: "riya@example.com@evil.com",
      subject: "[INV-001] Glowleaf x Riya: Launch",
      body: "Hi Riya,\n\nText.\n\nTeam Glowleaf",
      idempotencyKey: "k3",
      recipientType: "creator",
    };
    // Structurally invalid (two '@'s) is rejected outright at G1, before the
    // allowlist is even consulted — the crafted address never reaches G13.
    expect(runGuard(candidate, baseCtx({ invitation: invSnap({ creatorEmail: "riya@example.com@evil.com" }) }))).toMatchObject({
      ok: false,
      code: "G1",
    });
  });

  it("validates a validation-report recipient against the uploader allowlist, not an invitation's manager_email", () => {
    const candidate: OutboundCandidate = {
      kind: "M1",
      to: "uploader@glowleaf.com",
      subject: "Roster file could not be processed: no emails sent",
      body: "No creator has been emailed.",
      idempotencyKey: "run1:M1",
      recipientType: "uploader",
    };
    expect(runGuard(candidate, baseCtx({ invitation: undefined, allowedUploaders: ["boss@glowleaf.com"] }))).toMatchObject({
      ok: false,
      code: "G1",
    });
    expect(
      runGuard(candidate, baseCtx({ invitation: undefined, allowedUploaders: ["uploader@glowleaf.com"], sandboxAllowlist: ["glowleaf.com"] })),
    ).toEqual({ ok: true });
  });
});
