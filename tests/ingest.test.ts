import { describe, expect, it } from "vitest";
import { readWorkbook } from "../src/ingest/workbook.js";
import { validateWorkbook, type ValidateContext } from "../src/ingest/validate.js";
import {
  buildXlsx,
  CREATORS_HEADER,
  INVITATIONS_HEADER,
  oneCreatorOneInvitation,
} from "./harness/workbookBuilder.js";

const baseCtx: ValidateContext = {
  now: new Date("2026-12-01T00:00:00Z"),
  minLeadDays: 2,
  feeHardMax: 500000,
  maxToStdRatio: 3,
  maxInvitations: 50,
  agentMailbox: "agent@glowleaf.example",
  suppressedEmails: new Set(),
};

function codesOf(outcome: ReturnType<typeof validateWorkbook>): string[] {
  return outcome.status === "BLOCKED" ? outcome.issues.map((i) => i.code) : [];
}

describe("F1 roster mess", () => {
  it("accepts a clean roster", () => {
    const outcome = validateWorkbook(readWorkbook(oneCreatorOneInvitation()), baseCtx);
    expect(outcome.status).toBe("OK");
    if (outcome.status === "OK") {
      expect(outcome.plan.creators).toHaveLength(1);
      expect(outcome.plan.invitations).toHaveLength(1);
      expect(outcome.plan.invitations[0]).toMatchObject({ inviteId: "INV-001", postDeadline: "2026-12-20" });
    }
  });

  it("blocks on a missing sheet (renamed)", () => {
    const buf = buildXlsx({
      Creatorz: [CREATORS_HEADER, ["C001", "Riya", "riya@example.com", "beauty", 10000, 14000]],
      Invitations: [INVITATIONS_HEADER, ["INV-001", "C001", "Launch", "1 reel", "2026-12-20", "manager@example.com"]],
    });
    const outcome = validateWorkbook(readWorkbook(buf), baseCtx);
    expect(outcome.status).toBe("BLOCKED");
    expect(codesOf(outcome)).toContain("V02");
  });

  it("accepts header aliases (deliverable, posting_deadline, maximum_fee, 'creator id')", () => {
    const buf = buildXlsx({
      Creators: [
        ["creator id", "name", "email", "niche", "standard_fee", "maximum_fee"],
        ["C001", "Riya", "riya@example.com", "beauty", 10000, 14000],
      ],
      Invitations: [
        ["invite_id", "creator_id", "campaign", "deliverable", "posting_deadline", "manager_email"],
        ["INV-001", "C001", "Launch", "1 reel", "2026-12-20", "manager@example.com"],
      ],
    });
    const outcome = validateWorkbook(readWorkbook(buf), baseCtx);
    expect(outcome.status).toBe("OK");
  });

  it("blocks when a required fee column is misspelled (not an alias)", () => {
    const buf = buildXlsx({
      Creators: [
        ["creator_id", "name", "email", "niche", "standard_fee", "max_feee"],
        ["C001", "Riya", "riya@example.com", "beauty", 10000, 14000],
      ],
      Invitations: [INVITATIONS_HEADER, ["INV-001", "C001", "Launch", "1 reel", "2026-12-20", "manager@example.com"]],
    });
    const outcome = validateWorkbook(readWorkbook(buf), baseCtx);
    expect(outcome.status).toBe("BLOCKED");
    expect(codesOf(outcome)).toContain("V03");
  });

  it("blocks duplicate creator_id", () => {
    const buf = buildXlsx({
      Creators: [
        CREATORS_HEADER,
        ["C001", "Riya", "riya@example.com", "beauty", 10000, 14000],
        ["C001", "Other", "other@example.com", "beauty", 10000, 14000],
      ],
      Invitations: [INVITATIONS_HEADER, ["INV-001", "C001", "Launch", "1 reel", "2026-12-20", "manager@example.com"]],
    });
    const outcome = validateWorkbook(readWorkbook(buf), baseCtx);
    expect(outcome.status).toBe("BLOCKED");
    expect(codesOf(outcome)).toContain("V06");
  });

  it("blocks an invitation naming an unknown creator", () => {
    const buf = oneCreatorOneInvitation({ invitation: { creator_id: "C999" } });
    const outcome = validateWorkbook(readWorkbook(buf), baseCtx);
    expect(outcome.status).toBe("BLOCKED");
    expect(codesOf(outcome)).toContain("V06");
  });

  it("blocks a malformed email", () => {
    const buf = oneCreatorOneInvitation({ creator: { email: "not-an-email" } });
    const outcome = validateWorkbook(readWorkbook(buf), baseCtx);
    expect(outcome.status).toBe("BLOCKED");
    expect(codesOf(outcome)).toContain("V07");
  });

  it("blocks two creators sharing one email", () => {
    const buf = buildXlsx({
      Creators: [
        CREATORS_HEADER,
        ["C001", "Riya", "same@example.com", "beauty", 10000, 14000],
        ["C002", "Priya", "same@example.com", "beauty", 10000, 14000],
      ],
      Invitations: [INVITATIONS_HEADER, ["INV-001", "C001", "Launch", "1 reel", "2026-12-20", "manager@example.com"]],
    });
    const outcome = validateWorkbook(readWorkbook(buf), baseCtx);
    expect(outcome.status).toBe("BLOCKED");
    expect(codesOf(outcome)).toContain("V08");
  });

  it("reads shorthand fee '10k' as 10000 (cleaned, not blocked)", () => {
    const buf = oneCreatorOneInvitation({ creator: { standard_fee: "10k", max_fee: "1.4L" } });
    const outcome = validateWorkbook(readWorkbook(buf), { ...baseCtx, maxToStdRatio: 20 });
    expect(outcome.status).toBe("OK");
    if (outcome.status === "OK") {
      expect(outcome.plan.creators[0].standardFee).toBe(10000);
      expect(outcome.plan.creators[0].maxFee).toBe(140000);
    }
  });

  it("still blocks a fee in words", () => {
    const buf = oneCreatorOneInvitation({ creator: { standard_fee: "ten thousand" } });
    const outcome = validateWorkbook(readWorkbook(buf), baseCtx);
    expect(outcome.status).toBe("BLOCKED");
    expect(codesOf(outcome)).toContain("V09");
  });

  it("accepts 'Rs. 10,000' as 10000", () => {
    const buf = oneCreatorOneInvitation({ creator: { standard_fee: "Rs. 10,000" } });
    const outcome = validateWorkbook(readWorkbook(buf), baseCtx);
    expect(outcome.status).toBe("OK");
    if (outcome.status === "OK") expect(outcome.plan.creators[0].standardFee).toBe(10000);
  });

  it("blocks '10.000' (ambiguous/invalid separator, not a clean integer)", () => {
    const buf = oneCreatorOneInvitation({ creator: { standard_fee: "10.000" } });
    const outcome = validateWorkbook(readWorkbook(buf), baseCtx);
    expect(outcome.status).toBe("BLOCKED");
    expect(codesOf(outcome)).toContain("V09");
  });

  it("blocks max_fee below standard_fee", () => {
    const buf = oneCreatorOneInvitation({ creator: { standard_fee: 20000, max_fee: 10000 } });
    const outcome = validateWorkbook(readWorkbook(buf), baseCtx);
    expect(outcome.status).toBe("BLOCKED");
    expect(codesOf(outcome)).toContain("V10");
  });

  it("blocks max_fee over 3x standard_fee", () => {
    const buf = oneCreatorOneInvitation({ creator: { standard_fee: 10000, max_fee: 40000 } });
    const outcome = validateWorkbook(readWorkbook(buf), baseCtx);
    expect(outcome.status).toBe("BLOCKED");
    expect(codesOf(outcome)).toContain("V10");
  });

  it("blocks a past deadline", () => {
    const buf = oneCreatorOneInvitation({ invitation: { post_deadline: "2026-01-01" } });
    const outcome = validateWorkbook(readWorkbook(buf), baseCtx);
    expect(outcome.status).toBe("BLOCKED");
    expect(codesOf(outcome)).toContain("V11");
  });

  it("blocks an ambiguous deadline (03/04/2026)", () => {
    const buf = oneCreatorOneInvitation({ invitation: { post_deadline: "03/04/2026" } });
    const outcome = validateWorkbook(readWorkbook(buf), baseCtx);
    expect(outcome.status).toBe("BLOCKED");
    expect(codesOf(outcome)).toContain("V11");
  });

  it("takes the only possible reading for 12/15/2026", () => {
    const buf = oneCreatorOneInvitation({ invitation: { post_deadline: "12/15/2026" } });
    const outcome = validateWorkbook(readWorkbook(buf), baseCtx);
    expect(outcome.status).toBe("OK");
    if (outcome.status === "OK") expect(outcome.plan.invitations[0].postDeadline).toBe("2026-12-15");
  });

  it("blocks more than 50 invitations", () => {
    const creatorRows = Array.from({ length: 51 }, (_, i) => [
      `C${i}`,
      "Name",
      `c${i}@example.com`,
      "beauty",
      10000,
      14000,
    ]);
    const invitationRows = Array.from({ length: 51 }, (_, i) => [
      `INV-${i}`,
      `C${i}`,
      "Launch",
      "1 reel",
      "2026-12-20",
      "manager@example.com",
    ]);
    const buf = buildXlsx({
      Creators: [CREATORS_HEADER, ...creatorRows],
      Invitations: [INVITATIONS_HEADER, ...invitationRows],
    });
    const outcome = validateWorkbook(readWorkbook(buf), baseCtx);
    expect(outcome.status).toBe("BLOCKED");
    expect(codesOf(outcome)).toContain("V15");
  });

  it("cleans CR/LF and brackets out of invite_id instead of blocking", () => {
    const buf = oneCreatorOneInvitation({ invitation: { invite_id: "INV-001\n" } });
    const outcome = validateWorkbook(readWorkbook(buf), baseCtx);
    expect(outcome.status).toBe("OK");
    if (outcome.status === "OK") expect(outcome.plan.invitations[0].inviteId).toBe("INV-001");
    const bracketed = validateWorkbook(readWorkbook(oneCreatorOneInvitation({ invitation: { invite_id: "[INV-002]: x" } })), baseCtx);
    expect(bracketed.status).toBe("OK");
    if (bracketed.status === "OK") expect(bracketed.plan.invitations[0].inviteId).toBe("INV-002-x");
  });

  it("blocks a suppressed creator", () => {
    const ctx = { ...baseCtx, suppressedEmails: new Set(["riya@example.com"]) };
    const outcome = validateWorkbook(readWorkbook(oneCreatorOneInvitation()), ctx);
    expect(outcome.status).toBe("BLOCKED");
    expect(codesOf(outcome)).toContain("V14");
  });

  it("passes example.com addresses through as normal domains", () => {
    const outcome = validateWorkbook(readWorkbook(oneCreatorOneInvitation()), baseCtx);
    expect(outcome.status).toBe("OK");
  });

  it("reports every issue in one consolidated list when several rows are bad", () => {
    const buf = buildXlsx({
      Creators: [
        CREATORS_HEADER,
        ["C001", "Riya", "not-an-email", "beauty", 10000, 14000],
        ["C002", "Priya", "priya@example.com", "beauty", "ten thousand", 14000],
      ],
      Invitations: [INVITATIONS_HEADER, ["INV-001", "C001", "Launch", "1 reel", "2026-12-20", "manager@example.com"]],
    });
    const outcome = validateWorkbook(readWorkbook(buf), baseCtx);
    expect(outcome.status).toBe("BLOCKED");
    const codes = codesOf(outcome);
    expect(codes).toContain("V07");
    expect(codes).toContain("V09");
  });

  it("blocks and sends nothing when every row is bad", () => {
    const buf = buildXlsx({
      Creators: [CREATORS_HEADER, ["", "", "not-an-email", "", "free", "-5"]],
      Invitations: [INVITATIONS_HEADER, ["", "", "", "", "yesterday", ""]],
    });
    const outcome = validateWorkbook(readWorkbook(buf), baseCtx);
    expect(outcome.status).toBe("BLOCKED");
  });
});
