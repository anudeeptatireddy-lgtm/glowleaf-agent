// Regressions for the upload path: what a roster file says must be what the agent reads.

import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

// East of UTC, where Excel date cells used to come out a day early. Set before the spreadsheet library loads.
vi.hoisted(() => {
  process.env.TZ = "Asia/Kolkata";
});

import * as XLSX from "xlsx";
import { PGlite } from "@electric-sql/pglite";
import { readWorkbook } from "../src/ingest/workbook.js";
import { validateWorkbook, type ValidateContext } from "../src/ingest/validate.js";
import { ingestRun, DUPLICATE_SUBJECT } from "../src/ingest/ingestRun.js";
import { runPipelineTick } from "../src/sched/pipelineTick.js";
import { SimMail } from "../src/mail/sim.js";
import { SimClock } from "../src/clock.js";
import { cfg } from "./harness/edgeKit.js";
import { FakeNeonDb } from "./harness/fakeNeon.js";
import { CREATORS_HEADER, INVITATIONS_HEADER } from "./harness/workbookBuilder.js";

const ctx: ValidateContext = {
  now: new Date("2026-12-01T00:00:00Z"),
  minLeadDays: 2,
  feeHardMax: 500000,
  maxToStdRatio: 3,
  maxInvitations: 50,
  agentMailbox: "agent@glowleaf.example",
  suppressedEmails: new Set(),
};

const creator = (n: number, std = 10000, max = 14000, email = `c${n}@example.com`) => [`C00${n}`, `Name${n}`, email, "beauty", std, max];
const invite = (n: number, extra: Partial<{ creator: number; campaign: string; deliverables: string }> = {}) => [
  `INV-00${n}`,
  `C00${extra.creator ?? n}`,
  extra.campaign ?? "Launch",
  extra.deliverables ?? "1 reel",
  "2026-12-20",
  "manager@example.com",
];

type Sheets = { creators: XLSX.WorkSheet; invitations: XLSX.WorkSheet };

function roster(opts: { creators?: unknown[][]; invitations?: unknown[][]; edit?: (s: Sheets) => void } = {}): Buffer {
  const creators = XLSX.utils.aoa_to_sheet([CREATORS_HEADER, ...(opts.creators ?? [creator(1), creator(2)])]);
  const invitations = XLSX.utils.aoa_to_sheet([INVITATIONS_HEADER, ...(opts.invitations ?? [invite(1), invite(2)])]);
  opts.edit?.({ creators, invitations });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, creators, "Creators");
  XLSX.utils.book_append_sheet(wb, invitations, "Invitations");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

const validate = (buffer: Buffer) => validateWorkbook(readWorkbook(buffer), ctx);

function issuesOf(buffer: Buffer) {
  const outcome = validate(buffer);
  return outcome.status === "BLOCKED" ? outcome.issues : [];
}
const codesOf = (buffer: Buffer) => issuesOf(buffer).map((i) => i.code);

describe("hidden rows and columns (V04)", () => {
  it("blocks a creator hidden in a filtered or hidden row", () => {
    const buf = roster({ edit: ({ creators }) => (creators["!rows"] = [{}, {}, { hidden: true }]) });
    expect(codesOf(buf)).toContain("V04");
  });

  it("blocks a hidden column that holds data", () => {
    const buf = roster({ edit: ({ invitations }) => (invitations["!cols"] = [{}, {}, {}, { hidden: true }]) });
    expect(codesOf(buf)).toContain("V04");
  });
});

describe("dashboard file encoding", () => {
  it("encodes a file far larger than the call stack allows", () => {
    const html = readFileSync("public/index.html", "utf8");
    const source = /^function toBase64\(bytes\) \{\n[\s\S]*?\n\}$/m.exec(html)?.[0];
    expect(source, "public/index.html has no toBase64(bytes)").toBeDefined();
    const toBase64 = new Function(`${source}\nreturn toBase64;`)() as (bytes: Uint8Array) => string;

    const bytes = new Uint8Array(1_000_003).map((_, i) => (i * 31) % 256);
    expect(toBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
    expect(html).toContain("toBase64(new Uint8Array(buf))");
  });
});

describe("real Excel date cells", () => {
  // The serial number is written directly, so the fixture itself does not depend on the time zone.
  const serial = Date.UTC(2026, 11, 20) / 86_400_000 + 25569;

  it("reads the date that is in the cell, east of UTC too", () => {
    const buf = roster({ edit: ({ invitations }) => (invitations.E2 = { t: "n", v: serial, z: "yyyy-mm-dd" }) });
    const outcome = validate(buf);
    expect(outcome.status).toBe("OK");
    if (outcome.status === "OK") expect(outcome.plan.invitations[0].postDeadline).toBe("2026-12-20");
  });

  it("still refuses a date typed into a fee column", () => {
    const buf = roster({ edit: ({ creators }) => (creators.E2 = { t: "n", v: serial, z: "d-mmm-yy" }) });
    expect(codesOf(buf)).toContain("V09");
  });
});

describe("formula cells with no saved value (V01)", () => {
  it("blocks the 0 a generator leaves behind for a formula it never calculated", () => {
    const buf = roster({ edit: ({ invitations }) => (invitations.C2 = { t: "n", f: "Sheet9!A1", v: 0 }) });
    expect(codesOf(buf)).toContain("V01");
  });

  it("blocks a formula saved with no value at all, even in an optional column", () => {
    const buf = roster({ edit: ({ creators }) => (creators.B2 = { t: "n", f: "Sheet9!A1" }) });
    expect(codesOf(buf)).toContain("V01");
  });

  it("accepts a formula that works out to 0 in a column the agent does not read", () => {
    const buf = roster({
      edit: ({ creators }) => {
        creators.G1 = { t: "s", v: "followers_gained" };
        creators.G2 = { t: "n", f: "1-1", v: 0 };
        creators["!ref"] = "A1:G2";
      },
    });
    expect(codesOf(buf)).not.toContain("V01");
  });

  it("accepts a formula that has its value saved", () => {
    const buf = roster({ edit: ({ creators }) => (creators.F2 = { t: "n", f: "E2*1.4", v: 14000 }) });
    expect(validate(buf).status).toBe("OK");
  });

  it('accepts blank rows filled with formulas that show "" (a filled-down template)', () => {
    const buf = roster({
      edit: ({ creators }) => {
        creators.A4 = { t: "s", f: 'IF(1,"","")', v: "" };
        creators["!ref"] = "A1:F4";
      },
    });
    expect(validate(buf).status).toBe("OK");
  });
});

describe('"not on Creators" (V06)', () => {
  it("is not claimed for a creator whose own row has a problem, whatever the row numbers", () => {
    const buf = roster({
      creators: [creator(1), creator(2, 10000, 14000, "not-an-email")],
      invitations: [invite(2), invite(1)],
    });
    expect(codesOf(buf)).toEqual(["V07"]);
  });

  it("is not claimed when the Creators columns could not be read", () => {
    const buf = roster({ edit: ({ creators }) => (creators.E1 = { t: "s", v: "standrad_fee" }) });
    expect(codesOf(buf)).toEqual(["V03"]);
  });
});

describe("a fee 100 times away from the file's median (V10)", () => {
  const three = [invite(1), invite(2), invite(3)];

  it("blocks a fee far below the rest", () => {
    const buf = roster({ creators: [creator(1), creator(2), creator(3, 100, 140)], invitations: three });
    const issues = issuesOf(buf);
    expect(issues.map((i) => [i.code, i.row, i.column])).toEqual([["V10", 4, "standard_fee"]]);
  });

  it("blocks a fee far above the rest", () => {
    const buf = roster({ creators: [creator(1, 1000, 1000), creator(2, 1000, 1000), creator(3, 100000, 100000)], invitations: three });
    expect(codesOf(buf)).toEqual(["V10", "V10"]);
  });

  it("allows an ordinary spread of fees", () => {
    const buf = roster({ creators: [creator(1, 2000, 3000), creator(2, 10000, 14000), creator(3, 150000, 200000)], invitations: three });
    expect(validate(buf).status).toBe("OK");
  });
});

describe("notices to the uploader (5.6.3, 5.6.4)", () => {
  const config = { minLeadDays: 2, feeHardMax: 500000, maxToStdRatio: 3, maxInvitations: 50, mailUser: "agent@glowleaf.example" };
  const now = new Date("2026-12-01T00:00:00Z");
  const uploader = "boss@glowleaf.com";

  async function setup() {
    const db = new FakeNeonDb();
    const upload = (fileBuffer: Buffer) => ingestRun({ client: db.client, fileBuffer, uploader, now, config });
    const original = roster();
    const first = await upload(original);
    if (first.kind !== "ACCEPTED") throw new Error(`setup: ${first.kind}`);
    return { db, upload, original, runId: first.runId };
  }

  it("names the existing run when the same file comes again, once", async () => {
    const { db, upload, original, runId } = await setup();
    expect((await upload(original)).kind).toBe("DUPLICATE");
    expect((await upload(original)).kind).toBe("DUPLICATE");
    expect(db.outbox).toHaveLength(1);
    expect(db.outbox[0]).toMatchObject({ kind: "M1", to: uploader });
    expect(db.outbox[0].body).toContain(runId);
  });

  it("is actually sent: the next tick gets it past the send guard", async () => {
    const pg = new PGlite();
    for (const file of readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort()) {
      await pg.exec(readFileSync(`migrations/${file}`, "utf8"));
    }
    const query = async (text: string, params: unknown[] = []) => (await pg.query(text, params as any[])).rows as any[];
    const client = Object.assign(query, {
      transaction: async (build: (txn: (t: string, p: unknown[]) => any) => any[]) => {
        for (const s of build((text, params) => ({ text, params }))) await query(s.text, s.params);
      },
    }) as any;
    const fileBuffer = roster();
    await ingestRun({ client, fileBuffer, uploader, now, config });
    await ingestRun({ client, fileBuffer, uploader, now, config });

    const mail = new SimMail();
    await runPipelineTick({ client, transport: mail, clock: new SimClock(now), config: cfg });
    expect(mail.sent.filter((m) => m.subject === DUPLICATE_SUBJECT).map((m) => m.to)).toEqual([uploader]);
  });

  it("lists the ignored rows when nothing in a file is new", async () => {
    const { db, upload } = await setup();
    const outcome = await upload(roster({ invitations: [invite(1, { deliverables: "2 reels" }), invite(2)] }));
    expect(outcome.kind).toBe("OVERLAP_ONLY");
    expect(db.outbox).toHaveLength(1);
    expect(db.outbox[0]).toMatchObject({ kind: "M1", to: uploader });
    expect(db.outbox[0].body).toContain("already in progress or finished under original terms");
    expect(db.outbox[0].body).toContain("INV-001");
    expect(db.outbox[0].body).toContain("INV-002");
  });

  it("lists the ignored rows when the rest of the file is accepted", async () => {
    const { db, upload } = await setup();
    const outcome = await upload(
      roster({ creators: [creator(1), creator(3)], invitations: [invite(1), invite(3, { campaign: "Second" })] }),
    );
    expect(outcome.kind).toBe("ACCEPTED");
    expect(db.outbox).toHaveLength(1);
    expect(db.outbox[0].body).toContain("INV-001");
    expect(db.outbox[0].body).not.toContain("INV-003");
    if (outcome.kind === "ACCEPTED") expect(db.outbox[0].body).toContain(outcome.runId);
  });
});

describe("roster text that cannot fit in an email", () => {
  it("is reported to the uploader instead of being accepted", () => {
    const long = invite(1);
    long[INVITATIONS_HEADER.indexOf("deliverables")] = "reel ".repeat(250);
    expect(codesOf(roster({ invitations: [long, invite(2)] }))).toContain("V05");
  });
});
