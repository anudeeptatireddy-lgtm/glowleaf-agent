import { describe, expect, it } from "vitest";
import { runGuard, type GuardContext, type InvitationSnapshot, type OutboundCandidate } from "../src/outbound/guard.js";
import { renderCreatorTemplate, renderT01 } from "../src/outbound/templates.js";

function invSnap(overrides: Partial<InvitationSnapshot> = {}): InvitationSnapshot {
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

function okCandidate(overrides: Partial<OutboundCandidate> = {}): OutboundCandidate {
  const t01 = renderT01({
    firstName: "Riya",
    campaign: "Glowleaf Launch",
    deliverables: "1 reel",
    deadline: "20 December 2026",
    offer: "10,000",
    replyBy: "4:30 pm",
    inviteId: "INV-001",
    name: "Riya",
  });
  return {
    kind: "T01",
    to: "riya@example.com",
    subject: t01.subject,
    body: t01.body,
    idempotencyKey: "INV-001:T01:1",
    recipientType: "creator",
    ...overrides,
  };
}

describe("last-gate send guard (9.2)", () => {
  it("allows a correctly rendered, in-budget creator email", () => {
    expect(runGuard(okCandidate(), baseCtx())).toEqual({ ok: true });
  });

  it("G1: blocks a wrong recipient", () => {
    const v = runGuard(okCandidate({ to: "someone-else@example.com" }), baseCtx());
    expect(v).toMatchObject({ ok: false, code: "G1" });
  });

  it("G1: blocks multiple recipients", () => {
    const v = runGuard(okCandidate({ to: "riya@example.com,other@example.com" }), baseCtx());
    expect(v).toMatchObject({ ok: false, code: "G1" });
  });

  it("G2: blocks a suppressed recipient", () => {
    const v = runGuard(okCandidate(), baseCtx({ suppressedEmails: new Set(["riya@example.com"]) }));
    expect(v).toMatchObject({ ok: false, code: "G2" });
  });

  it("G3: blocks a template outside its allowed phase", () => {
    const candidate: OutboundCandidate = {
      kind: "T05",
      to: "riya@example.com",
      subject: "[INV-001] Glowleaf x Riya: Launch",
      body: "Hi Riya,\n\nThank you.\n\nTeam Glowleaf",
      idempotencyKey: "INV-001:T05:1",
      recipientType: "creator",
    };
    const v = runGuard(candidate, baseCtx({ invitation: invSnap({ phase: "OFFERED" }) })); // T05 only valid from COUNTERED
    expect(v).toMatchObject({ ok: false, code: "G3" });
  });

  it("G3: blocks a second clarification once the budget is spent", () => {
    const candidate = renderCreatorTemplate("T06", {
      firstName: "Riya",
      campaign: "Launch",
      deliverables: "1 reel",
      deadline: "20 December 2026",
      offer: "10,000",
      inviteId: "INV-001",
      name: "Riya",
    });
    const v = runGuard(
      { kind: "T06", to: "riya@example.com", subject: candidate.subject, body: candidate.body, idempotencyKey: "k", recipientType: "creator" },
      baseCtx({ invitation: invSnap({ clarificationsSent: 1 }) }),
    );
    expect(v).toMatchObject({ ok: false, code: "G3" });
  });

  it("G3: blocks once the six-email outbound cap is reached", () => {
    const v = runGuard(okCandidate(), baseCtx({ invitation: invSnap({ outboundCount: 6 }) }));
    expect(v).toMatchObject({ ok: false, code: "G3" });
  });

  it("G4: blocks max_fee leaking into a template that isn't T04/T05", () => {
    const v = runGuard(okCandidate({ body: "Hi Riya,\n\nOur approved figure is ₹14,000.\n\nTeam Glowleaf" }), baseCtx());
    expect(v).toMatchObject({ ok: false, code: "G4" });
  });

  it("G4: allows max_fee inside T04 (the counter)", () => {
    const t04 = renderCreatorTemplate("T04", {
      firstName: "Riya",
      campaign: "Launch",
      deliverables: "1 reel",
      deadline: "20 December 2026",
      ask: "18,000",
      bestOffer: "14,000",
      inviteId: "INV-001",
      name: "Riya",
    });
    const candidate: OutboundCandidate = { kind: "T04", to: "riya@example.com", subject: t04.subject, body: t04.body, idempotencyKey: "k2", recipientType: "creator" };
    expect(runGuard(candidate, baseCtx({ invitation: invSnap({ phase: "COUNTERED", creatorVerifiedFigure: 18_000 }) }))).toEqual({ ok: true });
  });

  it("G4: blocks an amount above max_fee even in T04", () => {
    const candidate: OutboundCandidate = {
      kind: "T04",
      to: "riya@example.com",
      subject: "[INV-001] Glowleaf x Riya: Launch",
      body: "Hi Riya,\n\nOur best offer is ₹20,000.\n\nTeam Glowleaf",
      idempotencyKey: "k3",
      recipientType: "creator",
    };
    expect(runGuard(candidate, baseCtx({ invitation: invSnap({ phase: "COUNTERED" }) }))).toMatchObject({ ok: false, code: "G4" });
  });

  it("G5: blocks a banned word", () => {
    const v = runGuard(okCandidate({ body: "Hi Riya,\n\nThis is up to our ceiling.\n\nTeam Glowleaf" }), baseCtx());
    expect(v).toMatchObject({ ok: false, code: "G5" });
  });

  it("G6: blocks an unresolved placeholder", () => {
    const v = runGuard(okCandidate({ body: "Hi {{first_name}},\n\nTeam Glowleaf" }), baseCtx());
    expect(v).toMatchObject({ ok: false, code: "G6" });
  });

  it("G7: blocks CR/LF in the subject", () => {
    const v = runGuard(okCandidate({ subject: "[INV-001] Glowleaf\nx Riya" }), baseCtx());
    expect(v).toMatchObject({ ok: false, code: "G7" });
  });

  it("G8: blocks a creator subject missing the invite_id prefix", () => {
    const v = runGuard(okCandidate({ subject: "Glowleaf x Riya: Launch" }), baseCtx());
    expect(v).toMatchObject({ ok: false, code: "G8" });
  });

  it("G8: escalation subject must be exact", () => {
    const candidate: OutboundCandidate = {
      kind: "escalation",
      to: "manager@example.com",
      subject: "Escalation for INV-001",
      body: "see thread",
      idempotencyKey: "esc1",
      recipientType: "manager",
    };
    expect(runGuard(candidate, baseCtx())).toMatchObject({ ok: false, code: "G8" });
  });

  it("G9: blocks a body over 120 words", () => {
    const longBody = `Hi Riya,\n\n${"word ".repeat(130)}\n\nTeam Glowleaf`;
    const v = runGuard(okCandidate({ body: longBody }), baseCtx());
    expect(v).toMatchObject({ ok: false, code: "G9" });
  });

  it("G9: blocks a URL in creator mail", () => {
    const v = runGuard(okCandidate({ body: "Hi Riya,\n\nSee https://example.com for details.\n\nTeam Glowleaf" }), baseCtx());
    expect(v).toMatchObject({ ok: false, code: "G9" });
  });

  it("G10: blocks a replayed idempotency key", () => {
    const v = runGuard(okCandidate(), baseCtx({ alreadySentIdempotencyKeys: new Set(["INV-001:T01:1"]) }));
    expect(v).toMatchObject({ ok: false, code: "G10" });
  });

  it("G11: blocks everything when halted or kill-switched", () => {
    expect(runGuard(okCandidate(), baseCtx({ runHalted: true }))).toMatchObject({ ok: false, code: "G11" });
    expect(runGuard(okCandidate(), baseCtx({ globalKillSwitch: true }))).toMatchObject({ ok: false, code: "G11" });
  });

  it("G12: blocks once the 24h quota is reached", () => {
    const v = runGuard(okCandidate(), baseCtx({ quota24h: { count: 450, stop: 450 } }));
    expect(v).toMatchObject({ ok: false, code: "G12" });
  });

  it("G13: blocks a non-allowlisted recipient outside live mode", () => {
    const v = runGuard(okCandidate({ to: "riya@realworld.com" }), baseCtx({ invitation: invSnap({ creatorEmail: "riya@realworld.com" }) }));
    expect(v).toMatchObject({ ok: false, code: "G13" });
  });

  it("G13: live mode skips the allowlist check", () => {
    const v = runGuard(okCandidate({ to: "riya@realworld.com" }), baseCtx({ sendMode: "live", invitation: invSnap({ creatorEmail: "riya@realworld.com" }) }));
    expect(v).toEqual({ ok: true });
  });

  it("G14: blocks another invitation's data leaking into this email", () => {
    const v = runGuard(okCandidate({ body: "Hi Riya,\n\nPriya's campaign is great too.\n\nTeam Glowleaf" }), baseCtx({ otherInvitationIdentifiers: ["Priya"] }));
    expect(v).toMatchObject({ ok: false, code: "G14" });
  });

  it("G14: T06c is exempt (may name this creator's own other campaigns)", () => {
    const candidate: OutboundCandidate = {
      kind: "T06c",
      to: "riya@example.com",
      subject: "[INV-001] Glowleaf x Riya: Launch",
      body: "Hi Riya,\n\nWhich collaboration is it about: Launch or Second Drop?\n\nTeam Glowleaf",
      idempotencyKey: "k4",
      recipientType: "creator",
    };
    expect(
      runGuard(candidate, baseCtx({ invitation: invSnap({ phase: "CLARIFYING" }), otherInvitationIdentifiers: ["Second Drop"] })),
    ).toEqual({ ok: true });
  });
});
