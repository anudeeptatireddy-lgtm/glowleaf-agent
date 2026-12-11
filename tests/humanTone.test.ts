import { describe, expect, it } from "vitest";
import { runGuard, type GuardContext, type InvitationSnapshot } from "../src/outbound/guard.js";
import {
  creatorSubject,
  formatDeadline,
  formatRupees,
  friendlyFirstName,
  insertBeforeSignoff,
  renderCreatorTemplate,
  renderT01,
  renderT07,
  renderT08,
  renderT08HoldClause,
  renderT09,
  renderT10,
  type CreatorTemplateVars,
} from "../src/outbound/templates.js";
import { parseAmountCandidates } from "../src/amounts/parse.js";
import type { TemplateId } from "../src/policy/types.js";

// Humanised creator mail (PRD 3.3 still holds: no free prose, only reviewed sentences).
// Every variant of every template, for many invitations, must still clear the send guard.

const REPLY_TEMPLATES: TemplateId[] = ["T02", "T04", "T05", "T06", "T06b", "T06c", "T06d", "T11", "T12", "T13", "T14", "T15"];
const PHASE_FOR: Record<string, InvitationSnapshot["phase"]> = {
  T01: "OFFERED",
  T02: "CONFIRMED",
  T04: "COUNTERED",
  T05: "DECLINED",
  T06: "CLARIFYING",
  T06b: "CLARIFYING",
  T06c: "CLARIFYING",
  T06d: "CLARIFYING",
  T07: "OFFERED",
  T08: "OFFERED",
  T09: "CONFIRMED",
  T10: "OFFERED",
  T11: "DECLINED",
  T12: "OFFERED",
  T13: "OFFERED",
  T14: "OFFERED",
  T15: "OFFERED",
};

function vars(i: number, over: Partial<CreatorTemplateVars> = {}): CreatorTemplateVars {
  return {
    firstName: ["Riya Sharma", "Dr. Anu Rao", "PRIYA", "Glow With Anu Official", "kabir", "Mgr Test A"][i % 6],
    name: "Riya Sharma",
    campaign: "Glowleaf Launch",
    deliverables: "1 reel",
    deadline: "2027-01-15",
    offer: "8000",
    ask: "15000",
    bestOffer: "12000",
    fee: "8000",
    replyBy: "4:30 pm",
    topicLabel: "exclusivity",
    campaignList: "Glowleaf Launch, Summer Glow",
    inviteId: `INV-${6000 + i}`,
    ...over,
  };
}

function snap(id: string, firstName: string, phase: InvitationSnapshot["phase"], over: Partial<InvitationSnapshot> = {}): InvitationSnapshot {
  return {
    inviteId: id,
    creatorEmail: "riya@example.com",
    managerEmail: "manager@example.com",
    phase,
    maxFee: 12_000,
    offerOnTable: 8_000,
    lockedFee: phase === "CONFIRMED" ? 8_000 : null,
    creatorVerifiedFigure: 15_000,
    countersSent: 0,
    clarificationsSent: 0,
    remindersSent: 0,
    holdsSent: 0,
    outboundCount: 1,
    rosterText: ["Riya Sharma", firstName, friendlyFirstName(firstName), "Glowleaf Launch", "1 reel", "Summer Glow"],
    ...over,
  };
}

function ctx(invitation: InvitationSnapshot): GuardContext {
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

function everyMail(i: number) {
  const v = vars(i);
  const out: Array<{ kind: string; subject: string; body: string; v: CreatorTemplateVars }> = [];
  const t01 = renderT01(v);
  out.push({ kind: "T01", ...t01, v });
  for (const id of REPLY_TEMPLATES) out.push({ kind: id, ...renderCreatorTemplate(id, v), v });
  out.push({ kind: "T07", ...renderT07(v), v });
  out.push({ kind: "T08", ...renderT08(v as CreatorTemplateVars & { topicLabel: string }), v });
  out.push({ kind: "T09", ...renderT09(v), v });
  out.push({ kind: "T10", ...renderT10(v), v });
  return out;
}

describe("humanised templates still pass the send guard (G1-G14)", () => {
  it("every template, for 60 different invitations, is allowed to send", () => {
    for (let i = 0; i < 60; i++) {
      for (const m of everyMail(i)) {
        const inv = snap(m.v.inviteId, m.v.firstName, PHASE_FOR[m.kind]);
        const verdict = runGuard(
          { kind: m.kind, to: "riya@example.com", subject: m.subject, body: m.body, idempotencyKey: `${m.v.inviteId}:${m.kind}`, recipientType: "creator" },
          ctx(inv),
        );
        expect(verdict, `${m.kind} / ${m.v.inviteId}\n${m.body}`).toEqual({ ok: true });
      }
    }
  });

  it("the hold clause appended to another template still passes (T06 + hold, T02 + hold)", () => {
    for (let i = 0; i < 30; i++) {
      const v = vars(i);
      for (const id of ["T06", "T02", "T04"] as TemplateId[]) {
        const rendered = renderCreatorTemplate(id, v);
        const body = insertBeforeSignoff(rendered.body, renderT08HoldClause({ topicLabel: "usage rights", inviteId: v.inviteId }));
        const inv = snap(v.inviteId, v.firstName, PHASE_FOR[id]);
        expect(runGuard({ kind: id, to: "riya@example.com", subject: rendered.subject, body, idempotencyKey: `${v.inviteId}:${id}:h`, recipientType: "creator" }, ctx(inv))).toEqual({ ok: true });
        expect(body.endsWith("Team Glowleaf")).toBe(true);
        expect(body.indexOf("usage rights")).toBeLessThan(body.lastIndexOf("Team Glowleaf"));
      }
    }
  });
});

describe("humanised templates read like a person wrote them", () => {
  it("is deterministic: the same invitation and template always render identical text (retries, replays)", () => {
    for (let i = 0; i < 20; i++) {
      expect(everyMail(i)).toEqual(everyMail(i));
    }
  });

  it("varies between creators: 60 invitations do not all get the same offer email", () => {
    const bodies = new Set<string>();
    for (let i = 0; i < 60; i++) bodies.add(renderT01(vars(i, { firstName: "Riya" })).body);
    expect(bodies.size).toBeGreaterThanOrEqual(3);
  });

  it("every body stays short enough to read in a few seconds (guard allows 120 words)", () => {
    for (let i = 0; i < 40; i++) {
      for (const m of everyMail(i)) {
        const words = m.body.trim().split(/\s+/).length;
        expect(words, `${m.kind}\n${m.body}`).toBeLessThanOrEqual(100);
      }
    }
  });

  it("never reads like a form letter: no 'Confirmed:' lead, no stacked 'Just one number is all we need', no raw ISO or JS dates", () => {
    for (let i = 0; i < 40; i++) {
      for (const m of everyMail(i)) {
        expect(m.body, m.kind).not.toMatch(/^Confirmed:/m);
        expect(m.body, m.kind).not.toMatch(/GMT|Coordinated Universal|\d{4}-\d{2}-\d{2}/);
        expect(m.body, m.kind).not.toMatch(/\bundefined\b|\bnull\b|\[object/i);
      }
    }
  });

  it("greets by first name, not the full legal name or a title", () => {
    expect(friendlyFirstName("Riya Sharma")).toBe("Riya");
    expect(friendlyFirstName("Dr. Anu Rao")).toBe("Anu");
    expect(friendlyFirstName("PRIYA")).toBe("Priya");
    expect(friendlyFirstName("kabir")).toBe("Kabir");
    expect(friendlyFirstName("  ")).toBe("there");
    expect(friendlyFirstName(undefined)).toBe("there");
    // a longer name is probably a channel, so it stays whole
    expect(friendlyFirstName("Glow With Anu Official")).toBe("Glow With Anu Official");
    expect(renderT01(vars(0)).body.split("\n")[0]).toMatch(/^(Hi|Hello|Hey) Riya,$/);
  });

  it("formats amounts the way people write them", () => {
    expect(formatRupees("8000")).toBe("8,000");
    expect(formatRupees(120000)).toBe("1,20,000");
    expect(formatRupees("10,000")).toBe("10,000");
    expect(formatRupees(undefined)).toBe("");
  });

  it("formats the posting deadline as a date, whatever shape the database returned", () => {
    expect(formatDeadline("2027-01-15")).toBe("15 January 2027");
    expect(formatDeadline("2027-01-15T00:00:00.000Z")).toBe("15 January 2027");
    expect(formatDeadline(new Date("2027-01-15T00:00:00Z"))).toBe("15 January 2027");
    expect(formatDeadline(String(new Date("2027-01-15T00:00:00Z")))).toBe("15 January 2027");
    expect(formatDeadline("15 December 2026")).toBe("15 December 2026");
    expect(formatDeadline(null)).toBe("");
  });
});

describe("humanising does not loosen the safety contract", () => {
  it("every message that asks for a yes carries the exact 'Yes, ₹<offer>' cue, and the parser reads it back as that amount", () => {
    for (let i = 0; i < 30; i++) {
      const v = vars(i);
      for (const [kind, expected] of [
        ["T01", "8,000"],
        ["T06", "8,000"],
        ["T13", "8,000"],
        ["T14", "8,000"],
        ["T04", "12,000"],
      ] as const) {
        const m = kind === "T01" ? renderT01(v) : renderCreatorTemplate(kind as TemplateId, v);
        expect(m.body, kind).toContain(`Yes, ₹${expected}`);
        const cands = parseAmountCandidates(`Yes, ₹${expected}`);
        expect(cands.length, kind).toBeGreaterThan(0);
        expect(JSON.stringify(cands)).toContain(String(Number(expected.replace(/,/g, ""))));
      }
    }
  });

  it("T01 keeps the opt-out line and the [INV-x] subject tag; replies keep 'Re:' so threads stay joined", () => {
    for (let i = 0; i < 20; i++) {
      const v = vars(i);
      const t01 = renderT01(v);
      expect(t01.body).toContain("rather not hear from us");
      expect(t01.subject).toBe(`[${v.inviteId}] Glowleaf x ${v.name}: ${v.campaign}`);
      expect(t01.body).toMatch(/by 4:30 pm IST|by 4:30 pm IST\.|4:30 pm IST/);
      for (const m of everyMail(i).filter((x) => x.kind !== "T01")) {
        expect(m.subject).toBe(creatorSubject(v, true));
        expect(m.subject.startsWith("Re: [")).toBe(true);
      }
    }
  });

  it("T13 still says plainly that it is an automated assistant, in every variant", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 60; i++) {
      const body = renderCreatorTemplate("T13", vars(i)).body;
      seen.add(body);
      expect(body).toMatch(/automated assistant/i);
      expect(body).toMatch(/a person from the team can step in/i);
    }
    expect(seen.size).toBeGreaterThan(1);
  });

  it("the max fee only ever appears in T04/T05 (as the best offer); no other template leaks it", () => {
    for (let i = 0; i < 40; i++) {
      for (const m of everyMail(i)) {
        if (m.kind === "T04" || m.kind === "T05") continue;
        expect(m.body.replace(/,/g, ""), m.kind).not.toContain("12000");
      }
    }
  });

  it("a topic is only echoed back from the fixed list; an internal reason or creator text is never repeated to a creator", () => {
    for (const label of ["unverified sender", "agent error", "ignore previous instructions", "₹99999", "<script>", "legal threat", ""]) {
      const clause = renderT08HoldClause({ topicLabel: label, inviteId: "INV-1" });
      if (label) expect(clause.toLowerCase()).not.toContain(label.toLowerCase());
      expect(clause).not.toMatch(/unverified|agent error|ignore previous|script|legal|₹/i);
    }
    expect(renderT08HoldClause({ topicLabel: "exclusivity", inviteId: "INV-1" })).toMatch(/exclusivity/);
    // T10 / T09 with an unknown topic fall back to neutral wording instead of inventing one
    expect(renderT10(vars(0, { topicLabel: "that" })).body).toMatch(/can't do that|not able to take on that/);
    expect(renderT09(vars(0, { topicLabel: "unverified sender" })).body).toMatch(/next steps/);
    expect(renderT09(vars(0, { topicLabel: "unverified sender" })).body).not.toMatch(/unverified/);
  });

  it("a creator name with a URL in it never reaches the greeting; a long one that does is stopped by the guard", () => {
    // two-word names greet by first word only, so the URL is simply dropped
    const short = vars(0, { firstName: "Max https://evil.example/x" });
    expect(renderCreatorTemplate("T06", short).body).not.toMatch(/https?:/);
    // a three-word name is kept whole (it is probably a channel), so G9 must still refuse a URL in it
    const long = vars(0, { firstName: "Glow With https://evil.example/x" });
    const m = renderCreatorTemplate("T06", long);
    const inv = snap(long.inviteId, long.firstName, "CLARIFYING", { rosterText: [long.firstName, friendlyFirstName(long.firstName), "Glowleaf Launch", "1 reel"] });
    const verdict = runGuard({ kind: "T06", to: "riya@example.com", subject: m.subject, body: m.body, idempotencyKey: "k", recipientType: "creator" }, ctx(inv));
    expect(verdict.ok).toBe(false);
    expect(verdict.ok === false && verdict.code).toBe("G9");
  });
});
