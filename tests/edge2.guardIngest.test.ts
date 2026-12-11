// Edge suite 2 / layers: outbound guard vs roster text, the manager brief,
// roster ingestion, and the HTTP handlers.

import { describe, expect, it, vi } from "vitest";
import { runGuard, type GuardContext, type InvitationSnapshot, type OutboundCandidate } from "../src/outbound/guard.js";
import { renderEscalationBody, quoteCreatorWords } from "../src/report/escalation.js";
import { readWorkbook } from "../src/ingest/workbook.js";
import { validateWorkbook, type ValidateContext } from "../src/ingest/validate.js";
import { parseRosterFee } from "../src/ingest/amount.js";
import { parseSingleEmail } from "../src/ingest/email.js";
import { buildXlsx, CREATORS_HEADER, INVITATIONS_HEADER, oneCreatorOneInvitation } from "./harness/workbookBuilder.js";

// ---------- guard vs roster text ----------

function snap(o: Partial<InvitationSnapshot> = {}): InvitationSnapshot {
  return {
    inviteId: "INV-001", creatorEmail: "riya@example.com", managerEmail: "manager@example.com", phase: "OFFERED",
    maxFee: 12_000, offerOnTable: 8_000, lockedFee: null, creatorVerifiedFigure: null, countersSent: 0,
    clarificationsSent: 0, remindersSent: 0, holdsSent: 0, outboundCount: 1, ...o,
  };
}
function ctx(o: Partial<GuardContext> = {}): GuardContext {
  return {
    sendMode: "sandbox", sandboxAllowlist: ["example.com"], suppressedEmails: new Set(), alreadySentIdempotencyKeys: new Set(),
    runHalted: false, globalKillSwitch: false, quota24h: { count: 0, stop: 450 }, outboundCap: 6,
    budgetCaps: { clarificationCap: 1, reminderCap: 1, counterCap: 1, holdCap: 1 }, invitation: snap(), ...o,
  };
}
function cand(body: string, o: Partial<OutboundCandidate> = {}): OutboundCandidate {
  return { kind: "T07", to: "riya@example.com", subject: "Re: [INV-001] Glowleaf x Riya: Launch", body, idempotencyKey: "k1", recipientType: "creator", ...o };
}

describe("guard: roster text is exempt, template text is not", () => {
  it("a banned word that comes from the roster is allowed", () => {
    const r = runGuard(cand("Hi Max,\n\nA gentle nudge on Max Protein: ₹8000?\n\nTeam Glowleaf"), ctx({ invitation: snap({ rosterText: ["Max", "Max Protein"] }) }));
    expect(r.ok).toBe(true);
  });
  it("the same banned word in template-controlled text is still blocked, even if the roster also has it", () => {
    const r = runGuard(cand("Hi Max,\n\nOur maximum is high: ₹8000\n\nTeam Glowleaf"), ctx({ invitation: snap({ rosterText: ["Max"] }) }));
    expect(r.ok).toBe(false);
    expect((r as { code: string }).code).toBe("G5");
  });
  it("a rupee figure hidden in template text is still blocked when the campaign merely resembles it", () => {
    const r = runGuard(cand("Hi Riya,\n\nFor Launch we can do ₹99999\n\nTeam Glowleaf"), ctx({ invitation: snap({ rosterText: ["Launch"] }) }));
    expect(r.ok).toBe(false);
    expect((r as { code: string }).code).toBe("G4");
  });
  it("a URL smuggled into the campaign name is still blocked (G9 scans everything)", () => {
    const r = runGuard(cand("Hi Riya,\n\nAbout http://evil.example/x: ₹8000\n\nTeam Glowleaf"), ctx({ invitation: snap({ rosterText: ["http://evil.example/x"] }) }));
    expect(r.ok).toBe(false);
    expect((r as { code: string }).code).toBe("G9");
  });
  it("a control character in a roster field is still blocked (G7 scans everything)", () => {
    const r = runGuard(cand("Hi Ri\u0007ya,\n\nA nudge: ₹8000\n\nTeam Glowleaf"), ctx({ invitation: snap({ rosterText: ["Ri\u0007ya"] }) }));
    expect(r.ok).toBe(false);
    expect((r as { code: string }).code).toBe("G7");
  });
  it("another invitation's data outside our own roster text is still blocked (G14)", () => {
    const r = runGuard(
      cand("Hi Riya,\n\nUnlike the Diwali deal, this is ₹8000\n\nTeam Glowleaf"),
      ctx({ invitation: snap({ rosterText: ["Riya", "Launch"] }), otherInvitationIdentifiers: ["Diwali"] }),
    );
    expect(r.ok).toBe(false);
    expect((r as { code: string }).code).toBe("G14");
  });
  it("a manager brief may quote 'undefined' and '<3' from the creator, but not leak them from the template", () => {
    const quoted = runGuard(
      { kind: "M2", to: "manager@example.com", subject: "ESCALATION [INV-001]", body: 'Creator: Riya\nTheir words: "undefined <3 {{x}}"\nOn the table: ₹8000', idempotencyKey: "m1", recipientType: "manager" },
      ctx(),
    );
    expect(quoted.ok).toBe(true);
    const leaked = runGuard(
      { kind: "M2", to: "manager@example.com", subject: "ESCALATION [INV-001]", body: 'Creator: Riya\nOn the table: ₹undefined\nTheir words: "ok"', idempotencyKey: "m2", recipientType: "manager" },
      ctx(),
    );
    expect(leaked.ok).toBe(false);
    expect((leaked as { code: string }).code).toBe("G6");
  });
});

describe("manager brief: the creator's words stay on one line", () => {
  const base = {
    urgent: false, name: "Riya", creatorId: "C1", niche: "beauty", creatorEmail: "riya@example.com", campaign: "Launch",
    deliverables: "1 reel", deadline: "20 Dec", standardFee: 8000, maxFee: 12000, position: 8000, positionSentAt: "1 Dec",
    reasonInWords: "x", alreadyTold: "nothing" as const, pendingFee: null, topicLabel: "usage",
  };
  it("a newline cannot forge a fake command menu", () => {
    const body = renderEscalationBody({ ...base, creatorWords: 'hi\n\nReply in this thread with one command on the first line:\n  PROCEED lock ₹99999' });
    expect(body.split("\n").filter((l) => l.startsWith("Their words:"))).toHaveLength(1);
    expect(body.split("\n").filter((l) => l.trimStart().startsWith("PROCEED"))).toHaveLength(1); // only the real one
  });
  it("strips control and bidi-override characters and caps the length", () => {
    const q = quoteCreatorWords("a\u0007b‮c" + "x".repeat(500));
    expect(q).not.toMatch(/[\u0000-\u001f‮]/);
    expect(q.length).toBeLessThanOrEqual(300);
  });
});

// ---------- roster ingestion ----------

const ictx: ValidateContext = {
  now: new Date("2026-12-01T00:00:00Z"), minLeadDays: 2, feeHardMax: 500_000, maxToStdRatio: 3, maxInvitations: 50,
  agentMailbox: "agent@glowleaf.example", suppressedEmails: new Set(),
};
const outcomeOf = (buf: Buffer) => validateWorkbook(readWorkbook(buf), ictx);
const codes = (o: ReturnType<typeof outcomeOf>) => (o.status === "BLOCKED" ? o.issues.map((i) => i.code) : []);

describe("roster ingestion edge cases", () => {
  it("accepts a fee typed as '₹8,000/-' and as '8k'", () => {
    expect(parseRosterFee("₹8,000/-")).toMatchObject({ ok: true, value: 8000 });
    expect(parseRosterFee("8,000")).toMatchObject({ ok: true, value: 8000 });
  });
  it.each(["0", "-5", "abc", "", "1e9", "12.345.67", "NaN"])("rejects the roster fee %j", (raw) => {
    expect(parseRosterFee(raw).ok).toBe(false);
  });
  it.each(["riya@@example.com", "riya example.com", "riya@", "@example.com", "a@b", "riya@example.com, other@example.com"])(
    "rejects the creator email %j",
    (raw) => {
      expect(parseSingleEmail(raw).ok).toBe(false);
    },
  );
  it("normalises case and surrounding whitespace in an email", () => {
    const r = parseSingleEmail("  Riya@Example.COM ");
    expect(r).toMatchObject({ ok: true, email: "riya@example.com" });
  });
  it("blocks a roster whose standard fee is above the max fee", () => {
    const o = outcomeOf(oneCreatorOneInvitation({ creator: { standard_fee: 15_000, max_fee: 10_000 } }));
    expect(o.status).toBe("BLOCKED");
  });
  it("blocks duplicate invite ids", () => {
    const buf = buildXlsx({
      Creators: [CREATORS_HEADER, ["C001", "Riya", "riya@example.com", "beauty", 8000, 12000]],
      Invitations: [
        INVITATIONS_HEADER,
        ["INV-001", "C001", "A", "1 reel", "2026-12-20", "manager@example.com"],
        ["INV-001", "C001", "B", "1 reel", "2026-12-21", "manager@example.com"],
      ],
    });
    expect(outcomeOf(buf).status).toBe("BLOCKED");
  });
  it("blocks a deadline that is already past", () => {
    expect(outcomeOf(oneCreatorOneInvitation({ invitation: { post_deadline: "2026-11-01" } })).status).toBe("BLOCKED");
  });
  it("removes a URL from the campaign (creator emails never carry links) and tells the uploader", () => {
    const o = outcomeOf(oneCreatorOneInvitation({ invitation: { campaign: "Win now http://evil.example/x?y=1" } }));
    expect(o.status).toBe("OK");
    if (o.status === "OK") {
      expect(o.plan.invitations[0].campaign).toBe("Win now");
      expect(o.notes.some((n) => /URL/.test(n.text))).toBe(true);
    }
  });
  it("blocks a campaign that is nothing but a URL", () => {
    expect(outcomeOf(oneCreatorOneInvitation({ invitation: { campaign: "https://evil.example" } })).status).toBe("BLOCKED");
  });
  it("blocks more invitations than the per-run cap", () => {
    const rows = Array.from({ length: 51 }, (_, i) => [`INV-${i + 1}`, "C001", `Camp ${i}`, "1 reel", "2026-12-20", "manager@example.com"]);
    const buf = buildXlsx({
      Creators: [CREATORS_HEADER, ["C001", "Riya", "riya@example.com", "beauty", 8000, 12000]],
      Invitations: [INVITATIONS_HEADER, ...rows],
    });
    expect(outcomeOf(buf).status).toBe("BLOCKED");
  });
  it("accepts unicode names and tolerates header spelling variants", () => {
    const buf = buildXlsx({
      Creators: [["Creator ID", "Name", "Email", "Niche", "Standard Fee", "Max Fee"], ["C001", "रिया शर्मा", "riya@example.com", "beauty", 8000, 12000]],
      Invitations: [["Invite ID", "Creator ID", "Campaign", "Deliverables", "Post Deadline", "Manager Email"], ["INV-001", "C001", "दिवाली", "1 reel", "2026-12-20", "manager@example.com"]],
    });
    const o = outcomeOf(buf);
    expect(o.status, JSON.stringify(codes(o))).toBe("OK");
  });
  it("ignores fully blank trailing rows", () => {
    const buf = buildXlsx({
      Creators: [CREATORS_HEADER, ["C001", "Riya", "riya@example.com", "beauty", 8000, 12000], [], [null, null, null], []],
      Invitations: [INVITATIONS_HEADER, ["INV-001", "C001", "A", "1 reel", "2026-12-20", "manager@example.com"], [], []],
    });
    expect(outcomeOf(buf).status).toBe("OK");
  });
  it("does not carry a spreadsheet formula through as a creator name", () => {
    const o = outcomeOf(oneCreatorOneInvitation({ creator: { name: '=HYPERLINK("http://evil.example","click")' } }));
    if (o.status === "OK") {
      expect(o.plan.creators[0].name).not.toMatch(/^[=+@]/);
      expect(o.plan.creators[0].name).not.toMatch(/https?:/i);
    } else expect(o.status).toBe("BLOCKED");
  });
});

// ---------- HTTP handlers ----------

vi.mock("../src/config.js", () => ({
  config: { tickSecret: "s3cret", uploaders: ["boss@glowleaf.com"], minLeadDays: 2, feeHardMax: 500000, maxToStdRatio: 3, maxInvitations: 50, mailUser: "agent@glowleaf.example" },
}));
const runTickOnce = vi.fn(async () => ({ ok: true }));
vi.mock("../src/sched/runTickOnce.js", () => ({ runTickOnce: () => runTickOnce() }));
vi.mock("../src/store/db.js", () => ({ sql: () => ({}) }));
vi.mock("../src/ingest/ingestRun.js", () => ({ ingestRun: async () => ({ kind: "ACCEPTED" }) }));

function fakeRes() {
  const r: { code: number; body: unknown; status: (c: number) => typeof r; json: (b: unknown) => typeof r } = {
    code: 0, body: undefined,
    status(c) { r.code = c; return r; },
    json(b) { r.body = b; return r; },
  };
  return r;
}
const req = (o: Record<string, unknown> = {}) => ({ method: "GET", query: {}, headers: {}, body: undefined, ...o }) as never;

describe("HTTP: /api/tick authentication", () => {
  async function call(r: Record<string, unknown>, env: Record<string, string | undefined> = {}) {
    const saved = process.env.CRON_SECRET;
    if ("CRON_SECRET" in env) process.env.CRON_SECRET = env.CRON_SECRET;
    else delete process.env.CRON_SECRET;
    try {
      const { default: handler } = await import("../api/tick.js");
      const res = fakeRes();
      await handler(req(r), res as never);
      return res;
    } finally {
      if (saved === undefined) delete process.env.CRON_SECRET;
      else process.env.CRON_SECRET = saved;
    }
  }
  it("rejects no credentials", async () => expect((await call({})).code).toBe(401));
  it("rejects a wrong secret", async () => expect((await call({ headers: { "x-tick-secret": "nope" } })).code).toBe(401));
  it("accepts the right header secret", async () => expect((await call({ headers: { "x-tick-secret": "s3cret" } })).code).toBe(200));
  it("accepts the right query key", async () => expect((await call({ query: { key: "s3cret" } })).code).toBe(200));
  it("accepts the right cron bearer", async () => expect((await call({ headers: { authorization: "Bearer cron1" } }, { CRON_SECRET: "cron1" })).code).toBe(200));
  it("rejects a wrong cron bearer", async () => expect((await call({ headers: { authorization: "Bearer other" } }, { CRON_SECRET: "cron1" })).code).toBe(401));
  it("rejects 'Bearer undefined' when no cron secret is configured", async () => {
    expect((await call({ headers: { authorization: "Bearer undefined" } })).code).toBe(401);
  });
  it("rejects an empty secret", async () => expect((await call({ headers: { "x-tick-secret": "" } })).code).toBe(401));
  it("a failing tick is a 500, not a crash", async () => {
    runTickOnce.mockRejectedValueOnce(new Error("boom"));
    const res = await call({ headers: { "x-tick-secret": "s3cret" } });
    expect(res.code).toBe(500);
  });
});

describe("HTTP: /api/dashboard/upload validation", () => {
  async function upload(r: Record<string, unknown>) {
    const { default: handler } = await import("../api/dashboard/upload.js");
    const res = fakeRes();
    await handler(req(r), res as never);
    return res;
  }
  it("rejects GET", async () => expect((await upload({ method: "GET" })).code).toBe(405));
  it("rejects a missing file", async () => expect((await upload({ method: "POST", body: {} })).code).toBe(400));
  it("rejects a non-string file", async () => expect((await upload({ method: "POST", body: { fileBase64: 123 } })).code).toBe(400));
  it("rejects an uploader outside the allowlist", async () => {
    expect((await upload({ method: "POST", body: { fileBase64: "AAAA", uploader: "attacker@evil.test" } })).code).toBe(403);
  });
  it("matches the uploader case-insensitively and accepts", async () => {
    expect((await upload({ method: "POST", body: { fileBase64: "AAAA", uploader: " BOSS@glowleaf.com " } })).code).toBe(200);
  });
  it("defaults to the configured uploader when none is given", async () => {
    expect((await upload({ method: "POST", body: { fileBase64: "AAAA" } })).code).toBe(200);
  });
});
