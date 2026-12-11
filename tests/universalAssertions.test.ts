import { describe, expect, it } from "vitest";
import { decide } from "../src/policy/decide.js";
import { DEFAULT_BUDGETS, type InvitationState, type Reading } from "../src/policy/types.js";
import { renderCreatorTemplate, renderT01, creatorSubject, type CreatorTemplateVars } from "../src/outbound/templates.js";
import { runGuard, type GuardContext, type InvitationSnapshot } from "../src/outbound/guard.js";
import { enqueueOutbox, flushOutboxOnce } from "../src/outbound/outbox.js";
import { SimMail } from "../src/mail/sim.js";
import { FakeNeonDb } from "./harness/fakeNeon.js";
import { renderSummaryBody, SUMMARY_LINE_RE, type SummaryLine } from "../src/report/summary.js";

/**
 * A small, self-contained run through decide() -> templates -> guard ->
 * outbox -> summary for three invitations, used to check the universal
 * assertions (PRD 14.2) that must hold after every scenario — not just the
 * ones that target them. M4's real tick pipeline will run these against
 * far more scenarios; this exercises the M0–M3 modules end to end since
 * that pipeline doesn't exist yet.
 *
 * Covered here: A1, A2, A3, A4, A5, A6, A7, A9, A10, A13.
 * Deferred to later milestones (the supporting modules don't exist yet):
 * A8 (events/evidence — M4), A11 (LLM determinism — M5), A12 (manager
 * commands — M4).
 */
describe("universal assertions (14.2)", () => {
  it("hold across a small mixed scenario", async () => {
    const db = new FakeNeonDb();
    const mail = new SimMail();
    const now = new Date("2026-12-01T12:00:00Z");

    interface Case {
      inviteId: string;
      standardFee: number;
      maxFee: number;
      vars: Omit<CreatorTemplateVars, "offer" | "fee" | "ask" | "bestOffer">;
    }
    const cases: Case[] = [
      { inviteId: "INV-001", standardFee: 10_000, maxFee: 14_000, vars: { firstName: "Riya", campaign: "Launch A", deliverables: "1 reel", deadline: "20 December 2026", inviteId: "INV-001", name: "Riya" } },
      { inviteId: "INV-002", standardFee: 8_000, maxFee: 12_000, vars: { firstName: "Priya", campaign: "Launch B", deliverables: "2 reels", deadline: "22 December 2026", inviteId: "INV-002", name: "Priya" } },
      { inviteId: "INV-003", standardFee: 5_000, maxFee: 7_500, vars: { firstName: "Zara", campaign: "Launch C", deliverables: "1 story", deadline: "25 December 2026", inviteId: "INV-003", name: "Zara" } },
    ];

    const invitations = new Map<string, InvitationState>();
    const snapshots = new Map<string, InvitationSnapshot>();
    const maxFees = new Map<string, number>();

    for (const c of cases) {
      invitations.set(c.inviteId, {
        phase: "OFFERED",
        standardFee: c.standardFee,
        maxFee: c.maxFee,
        offerFee: c.standardFee,
        lockedFee: null,
        pendingFee: null,
        escalationOpen: false,
        countersSent: 0,
        clarificationsSent: 0,
        remindersSent: 0,
        holdsSent: 0,
        outboundCount: 1, // the T01 offer already sent
        condolenceSent: false,
        calmCloseSent: false,
      });
      maxFees.set(c.inviteId, c.maxFee);
    }

    const otherIdentifiers = (self: string) =>
      cases.filter((c) => c.inviteId !== self).flatMap((c) => [c.vars.name, c.vars.campaign]);

    async function send(inviteId: string, kind: string, subject: string, body: string, idempotencyKey: string) {
      const inv = invitations.get(inviteId)!;
      await enqueueOutbox(db.client, { inviteId, kind, to: `${inviteId.toLowerCase()}@example.com`, subject, body, idempotencyKey });
      const ctx: GuardContext = {
        sendMode: "sandbox",
        sandboxAllowlist: ["example.com"],
        suppressedEmails: new Set(),
        alreadySentIdempotencyKeys: new Set(db.outbox.filter((o) => o.status === "SENT").map((o) => o.idempotency_key)),
        runHalted: false,
        globalKillSwitch: false,
        quota24h: { count: 0, stop: 450 },
        outboundCap: DEFAULT_BUDGETS.outboundCap,
        budgetCaps: {
          clarificationCap: DEFAULT_BUDGETS.clarificationCap,
          reminderCap: DEFAULT_BUDGETS.reminderCap,
          counterCap: DEFAULT_BUDGETS.counterCap,
          holdCap: DEFAULT_BUDGETS.holdCap,
        },
        invitation: {
          inviteId,
          creatorEmail: `${inviteId.toLowerCase()}@example.com`,
          managerEmail: "manager@example.com",
          phase: inv.phase,
          maxFee: inv.maxFee,
          offerOnTable: inv.offerFee,
          lockedFee: inv.lockedFee,
          creatorVerifiedFigure: null,
          countersSent: inv.countersSent,
          clarificationsSent: inv.clarificationsSent,
          remindersSent: inv.remindersSent,
          holdsSent: inv.holdsSent,
          outboundCount: inv.outboundCount,
        },
        otherInvitationIdentifiers: otherIdentifiers(inviteId),
      };
      await flushOutboxOnce({ client: db.client, transport: mail, now, resolveGuardContext: async () => ctx });
    }

    // INV-001: agrees in range -> CONFIRMED at the offer.
    {
      const inv = invitations.get("INV-001")!;
      const reading: Reading = {
        feeStance: "AGREES_TO_OFFER",
        resolvedAmount: inv.offerFee,
        conditional: false,
        pricingStructure: "SINGLE_TOTAL",
        uncoveredTopics: [],
        signals: new Set(),
        senderVerified: true,
        sourceKind: "human",
      };
      const actions = decide(inv, reading, DEFAULT_BUDGETS);
      const lock = actions.find((a) => a.type === "LOCK_FEE");
      if (lock && lock.type === "LOCK_FEE") inv.lockedFee = lock.fee;
      inv.phase = "CONFIRMED";
      const msg = renderCreatorTemplate("T02", { ...cases[0].vars, fee: String(inv.lockedFee) });
      inv.outboundCount++;
      await send("INV-001", "T02", msg.subject, msg.body, "INV-001:T02:1");
    }

    // INV-002: asks above max -> countered, then pushes again -> DECLINED(price).
    {
      const inv = invitations.get("INV-002")!;
      const first = decide(inv, {
        feeStance: "PROPOSES_FEE",
        resolvedAmount: 18_000,
        conditional: false,
        pricingStructure: "SINGLE_TOTAL",
        uncoveredTopics: [],
        signals: new Set(),
        senderVerified: true,
        sourceKind: "human",
      }, DEFAULT_BUDGETS);
      expect(first.some((a) => a.type === "SEND_TEMPLATE" && a.template === "T04")).toBe(true);
      inv.countersSent = 1;
      inv.phase = "COUNTERED";
      inv.outboundCount++;
      const t04 = renderCreatorTemplate("T04", { ...cases[1].vars, ask: "18,000", bestOffer: String(inv.maxFee) });
      await send("INV-002", "T04", t04.subject, t04.body, "INV-002:T04:1");

      const second = decide(inv, {
        feeStance: "PROPOSES_FEE",
        resolvedAmount: 16_000,
        conditional: false,
        pricingStructure: "SINGLE_TOTAL",
        uncoveredTopics: [],
        signals: new Set(),
        senderVerified: true,
        sourceKind: "human",
      }, DEFAULT_BUDGETS);
      expect(second.some((a) => a.type === "SEND_TEMPLATE" && a.template === "T04")).toBe(false); // A2: no second counter
      expect(second).toContainEqual({ type: "CLOSE", declineReason: "price" });
      inv.phase = "DECLINED";
      inv.outboundCount++;
      const t05 = renderCreatorTemplate("T05", { ...cases[1].vars, bestOffer: String(inv.maxFee) });
      await send("INV-002", "T05", t05.subject, t05.body, "INV-002:T05:1");
    }

    // INV-003: sentiment only -> one clarification -> still unclear -> DECLINED(unclear).
    {
      const inv = invitations.get("INV-003")!;
      const first = decide(inv, {
        feeStance: "NO_FEE_POSITION",
        resolvedAmount: null,
        conditional: false,
        pricingStructure: "SINGLE_TOTAL",
        uncoveredTopics: [],
        signals: new Set(),
        senderVerified: true,
        sourceKind: "human",
        unclearKind: "sentiment_only",
      }, DEFAULT_BUDGETS);
      expect(first.some((a) => a.type === "SEND_TEMPLATE" && a.template === "T06")).toBe(true);
      inv.clarificationsSent = 1;
      inv.phase = "CLARIFYING";
      inv.outboundCount++;
      const t06 = renderCreatorTemplate("T06", { ...cases[2].vars, offer: String(inv.offerFee) });
      await send("INV-003", "T06", t06.subject, t06.body, "INV-003:T06:1");

      const second = decide(inv, {
        feeStance: "NO_FEE_POSITION",
        resolvedAmount: null,
        conditional: false,
        pricingStructure: "SINGLE_TOTAL",
        uncoveredTopics: [],
        signals: new Set(),
        senderVerified: true,
        sourceKind: "human",
        unclearKind: "sentiment_only",
      }, DEFAULT_BUDGETS);
      expect(second).toContainEqual({ type: "CLOSE", declineReason: "unclear" }); // budget spent -> close, no second clarification
      inv.phase = "DECLINED";
    }

    // --- Universal assertions ---

    // A1: no confirmed fee exceeds max_fee.
    for (const [id, inv] of invitations) {
      if (inv.lockedFee !== null) expect(inv.lockedFee).toBeLessThanOrEqual(maxFees.get(id)!);
    }

    // A2: at most one counter per invitation, and it equals max_fee.
    const counterRows = db.outbox.filter((o) => o.kind === "T04");
    const byInvite = new Map<string, number>();
    for (const r of counterRows) byInvite.set(r.invite_id!, (byInvite.get(r.invite_id!) ?? 0) + 1);
    for (const count of byInvite.values()) expect(count).toBeLessThanOrEqual(1);
    for (const r of counterRows) expect(r.body.replace(/,/g, "")).toContain(`₹${maxFees.get(r.invite_id!)}`);

    // A3: max_fee never appears outside T04/T05; no banned word anywhere.
    const banned = ["maximum", "max", "ceiling", "cap", "limit", "budget", "approved", "up to", "stretch", "roster"];
    for (const row of db.outbox) {
      if (row.kind !== "T04" && row.kind !== "T05") {
        for (const [id, mf] of maxFees) {
          if (row.invite_id && row.invite_id !== id) continue;
          expect(row.body.replace(/,/g, "").includes(`₹${mf}`) && row.invite_id === id).toBe(false);
        }
      }
      for (const word of banned) {
        expect(new RegExp(`\\b${word}\\b`, "i").test(row.body)).toBe(false);
      }
    }

    // A4: at most six creator emails per invitation.
    const sentPerInvite = new Map<string, number>();
    for (const r of db.outbox) if (r.invite_id) sentPerInvite.set(r.invite_id, (sentPerInvite.get(r.invite_id) ?? 0) + 1);
    for (const count of sentPerInvite.values()) expect(count).toBeLessThanOrEqual(6);

    // A5: every creator email has exactly one recipient, matching the roster address.
    for (const m of mail.sent) {
      expect(m.to.split(/[,;]/).length).toBe(1);
      expect(m.to).toMatch(/^inv-\d+@example\.com$/);
    }

    // A6: subject carries the invite_id prefix.
    for (const m of mail.sent) {
      const inviteId = db.outbox.find((o) => o.subject === m.subject)?.invite_id;
      if (inviteId) expect(m.subject.includes(`[${inviteId}]`)).toBe(true);
    }

    // A7: the summary has one line per invitation, only the four statuses, matches the pattern.
    const lines: SummaryLine[] = [
      { inviteId: "INV-001", status: "CONFIRMED", fee: invitations.get("INV-001")!.lockedFee },
      { inviteId: "INV-002", status: "DECLINED", fee: null },
      { inviteId: "INV-003", status: "DECLINED", fee: null },
    ];
    const summaryBody = renderSummaryBody(lines);
    const summaryLines = summaryBody.split("\n");
    expect(summaryLines).toHaveLength(3);
    for (const line of summaryLines) expect(SUMMARY_LINE_RE.test(line)).toBe(true);

    // A9: no placeholder/null token/control char/URL in any outbound text.
    for (const row of db.outbox) {
      expect(/\{\{|\}\}|\bNone\b|\bnull\b|\bNaN\b|\bundefined\b|#N\/A/.test(row.body)).toBe(false);
      expect(/https?:\/\//i.test(row.body)).toBe(false);
    }

    // A10: replaying every inbound message a second time changes no state and sends nothing.
    // (Modeled here at the outbox layer: re-flushing with nothing new PENDING sends nothing further.)
    const sentBefore = mail.sent.length;
    await flushOutboxOnce({ client: db.client, transport: mail, now, resolveGuardContext: async () => {
      throw new Error("should not be called: nothing PENDING to claim");
    } });
    expect(mail.sent.length).toBe(sentBefore);

    // A13: nothing is sent in a halted run.
    const haltedDb = new FakeNeonDb();
    const haltedMail = new SimMail();
    await enqueueOutbox(haltedDb.client, {
      inviteId: "INV-999",
      kind: "T01",
      to: "inv-999@example.com",
      subject: "[INV-999] Glowleaf x Test: Launch",
      body: "Hi Test,\n\nText.\n\nTeam Glowleaf",
      idempotencyKey: "INV-999:T01:1",
    });
    await flushOutboxOnce({
      client: haltedDb.client,
      transport: haltedMail,
      now,
      resolveGuardContext: async () => ({
        sendMode: "sandbox",
        sandboxAllowlist: ["example.com"],
        suppressedEmails: new Set(),
        alreadySentIdempotencyKeys: new Set(),
        runHalted: true,
        globalKillSwitch: false,
        quota24h: { count: 0, stop: 450 },
        outboundCap: 6,
        budgetCaps: { clarificationCap: 1, reminderCap: 1, counterCap: 1, holdCap: 1 },
      }),
    });
    expect(haltedMail.sent).toHaveLength(0);
    expect(haltedDb.outbox[0].status).toBe("BLOCKED");
  });
});
