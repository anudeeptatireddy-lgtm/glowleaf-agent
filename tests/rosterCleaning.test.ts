import { describe, expect, it } from "vitest";
import { readWorkbook } from "../src/ingest/workbook.js";
import { validateWorkbook, type ValidateContext } from "../src/ingest/validate.js";
import { parseSingleEmail } from "../src/ingest/email.js";
import { parseRosterFee } from "../src/ingest/amount.js";
import { parseDeadlineCell } from "../src/ingest/date.js";
import { buildXlsx, CREATORS_HEADER, INVITATIONS_HEADER, oneCreatorOneInvitation } from "./harness/workbookBuilder.js";

const ctx: ValidateContext = {
  now: new Date("2026-12-01T00:00:00Z"),
  minLeadDays: 2,
  feeHardMax: 500000,
  maxToStdRatio: 3,
  maxInvitations: 50,
  agentMailbox: "agent@glowleaf.example",
  suppressedEmails: new Set(),
};

describe("emails are cleaned, not rejected", () => {
  const good: [string, string][] = [
    ["Riya@Gmail.com", "riya@gmail.com"],
    ["  riya@gmail.com  ", "riya@gmail.com"],
    ["mailto:riya@gmail.com", "riya@gmail.com"],
    ["riya@gmail.com.", "riya@gmail.com"],
    ["riya@gmail.com,", "riya@gmail.com"],
    ["riya @ gmail.com", "riya@gmail.com"],
    ["Riya Sharma <riya@gmail.com>", "riya@gmail.com"],
    ["Riya Sharma riya@gmail.com", "riya@gmail.com"],
    ["riya@gmail.com (Riya)", "riya@gmail.com"],
    ['"riya@gmail.com"', "riya@gmail.com"],
    ["<riya@gmail.com>", "riya@gmail.com"],
    ["riya@gmail.com\n", "riya@gmail.com"],
  ];
  for (const [raw, want] of good) {
    it(`${JSON.stringify(raw)} -> ${want}`, () => {
      expect(parseSingleEmail(raw)).toEqual({ ok: true, email: want });
    });
  }

  it("still refuses what cannot be cleaned without guessing", () => {
    for (const raw of ["riya", "9876543210", "a@x.com, b@y.com", "a@x.com b@y.com", "riya@@gmail.com", "riya@gmail", "a..b@x.com", ""]) {
      expect(parseSingleEmail(raw).ok, raw).toBe(false);
    }
  });
});

describe("fees are cleaned, not rejected", () => {
  const good: [unknown, number][] = [
    ["10k", 10000], ["10 K", 10000], ["8.5k", 8500], ["1.5L", 150000], ["2 lakh", 200000], ["1 lac", 100000],
    ["Rs. 8,000", 8000], ["Rs 8000/-", 8000], ["₹8,000", 8000], ["₹ 8,000 only", 8000], ["8000 INR", 8000],
    ["8000 rupees", 8000], ["8000.", 8000], ["8000.00", 8000], ["1,00,000", 100000], ["8 000", 8000], ["８０００", 8000],
    [8000, 8000], ["  8000 ", 8000],
  ];
  for (const [raw, want] of good) {
    it(`${JSON.stringify(raw)} -> ${want}`, () => {
      expect(parseRosterFee(raw)).toEqual({ ok: true, value: want });
    });
  }

  it("still refuses anything that could be a different amount", () => {
    for (const raw of ["8000-10000", "8000 + GST", "8000+18%", "18%", "$100", "ten thousand", "8000.50", "10.000", "1,5L", "8000 12000", "0", "-500", "TBD", "8000 per reel", true]) {
      expect(parseRosterFee(raw).ok, String(raw)).toBe(false);
    }
  });
});

describe("dates are cleaned, not rejected", () => {
  const ymd = (raw: unknown) => {
    const r = parseDeadlineCell(raw);
    return r.ok ? `${r.ymd.year}-${r.ymd.month}-${r.ymd.day}` : `ERR:${r.reason}`;
  };
  it("accepts common spellings of one unambiguous date", () => {
    for (const raw of ["2026-12-15", "2026/12/15", "2026.12.15", "2026-12-15 00:00:00", "2026-12-15T00:00:00Z", "15 Dec 2026", "15-Dec-2026", "15/Dec/2026", "15th December, 2026", "15 Dec 26", "Dec 15, 2026", "15/12/2026", "15/12/26", "12/15/2026"]) {
      expect(ymd(raw), String(raw)).toBe("2026-12-15");
    }
  });
  it("still refuses a day/month that could be read two ways, and impossible dates", () => {
    for (const raw of ["03/04/2026", "31/02/2026", "Dec 2026", "soon", "2026-13-01"]) {
      expect(parseDeadlineCell(raw).ok, raw).toBe(false);
    }
  });
});

describe("cells inside a roster are tidied", () => {
  it("collapses line breaks and runs of spaces in campaign, deliverables and ids", () => {
    const buf = oneCreatorOneInvitation({
      creator: { creator_id: "C 001\n", niche: "beauty \n  skincare" },
      invitation: { creator_id: "C 001", campaign: "Hydra   Mist\nDrop", deliverables: "1 reel,\n 2 stories" },
    });
    const out = validateWorkbook(readWorkbook(buf), ctx);
    expect(out.status).toBe("OK");
    if (out.status === "OK") {
      expect(out.plan.invitations[0].campaign).toBe("Hydra Mist Drop");
      expect(out.plan.invitations[0].deliverables).toBe("1 reel, 2 stories");
      expect(out.plan.creators[0].creatorId).toBe("C 001");
      expect(out.plan.creators[0].niche).toBe("beauty skincare");
    }
  });

  it("drops an exact duplicate row instead of blocking the file, and says so", () => {
    const creator = ["C001", "Riya", "riya@example.com", "beauty", 10000, 14000];
    const inv = ["INV-001", "C001", "Launch", "1 reel", "2026-12-20", "manager@example.com"];
    const buf = buildXlsx({ Creators: [CREATORS_HEADER, creator, creator], Invitations: [INVITATIONS_HEADER, inv, inv] });
    const out = validateWorkbook(readWorkbook(buf), ctx);
    expect(out.status).toBe("OK");
    if (out.status === "OK") {
      expect(out.plan.creators).toHaveLength(1);
      expect(out.plan.invitations).toHaveLength(1);
      expect(out.notes.filter((n) => /duplicate/.test(n.text))).toHaveLength(2);
    }
  });

  it("a duplicate id with DIFFERENT contents is still blocked (we cannot tell which is right)", () => {
    const buf = buildXlsx({
      Creators: [CREATORS_HEADER, ["C001", "Riya", "riya@example.com", "beauty", 10000, 14000], ["C001", "Other", "other@example.com", "beauty", 10000, 14000]],
      Invitations: [INVITATIONS_HEADER, ["INV-001", "C001", "Launch", "1 reel", "2026-12-20", "manager@example.com"]],
    });
    expect(validateWorkbook(readWorkbook(buf), ctx).status).toBe("BLOCKED");
  });

  it("a messy-but-real roster goes through whole: every row cleaned, none lost", () => {
    const buf = buildXlsx({
      Creators: [
        CREATORS_HEADER,
        ["C001", "Riya Sharma", "Riya Sharma <Riya@Gmail.com>", "beauty", "8k", "Rs. 12,000/-"],
        ["C002", "Priya", "mailto:priya@gmail.com.", "fashion", " 10,000 ", "1.5L"],
      ],
      Invitations: [
        INVITATIONS_HEADER,
        ["INV-001", "C001", "Hydra Mist", "1 reel", "15-Dec-2026", "manager@example.com"],
        ["INV-002", "C002", "Hydra Mist", "2 reels", "2026-12-20 00:00:00", "manager@example.com"],
      ],
    });
    const out = validateWorkbook(readWorkbook(buf), { ...ctx, maxToStdRatio: 20 });
    expect(out.status).toBe("OK");
    if (out.status === "OK") {
      expect(out.plan.creators.map((c) => [c.email, c.standardFee, c.maxFee])).toEqual([
        ["riya@gmail.com", 8000, 12000],
        ["priya@gmail.com", 10000, 150000],
      ]);
      expect(out.plan.invitations.map((i) => i.postDeadline)).toEqual(["2026-12-15", "2026-12-20"]);
    }
  });
});
