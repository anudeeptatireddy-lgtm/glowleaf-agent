// The other suites use a stand-in database that recognises query text, so it cannot catch a query Postgres would
// reject. This one runs the whole agent against a real Postgres engine (in-process) with the real migrations.

import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { ingestRun } from "../src/ingest/ingestRun.js";
import { runPipelineTick } from "../src/sched/pipelineTick.js";
import { tick as acquireTick } from "../src/sched/tick.js";
import { WORK_IN_FLIGHT_SQL } from "../src/sched/quiet.js";
import { SimMail } from "../src/mail/sim.js";
import { SimClock } from "../src/clock.js";
import { ImapSmtpTransport } from "../src/mail/imapSmtp.js";
import { cfg } from "./harness/edgeKit.js";
import { buildXlsx, CREATORS_HEADER, INVITATIONS_HEADER } from "./harness/workbookBuilder.js";
import invitationEndpoint from "../api/dashboard/invitation.js";

const dashboard = vi.hoisted(() => ({ client: undefined as any }));
vi.mock("../api/dashboard/_client.js", () => ({ dbClient: () => dashboard.client }));

async function realDatabase() {
  const pg = new PGlite();
  for (const file of readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort()) {
    await pg.exec(readFileSync(`migrations/${file}`, "utf8"));
  }
  const failures: string[] = [];
  const query = async (text: string, params: unknown[] = []) => {
    try {
      return (await pg.query(text, params as any[])).rows as any[];
    } catch (err) {
      // The pipeline deliberately swallows some errors, so keep our own record of every rejected statement.
      failures.push(`${(err as Error).message} :: ${text.replace(/\s+/g, " ").slice(0, 160)}`);
      throw err;
    }
  };
  const client = Object.assign(query, {
    transaction: async (build: (txn: (t: string, p: unknown[]) => any) => any[]) => {
      const statements = build((text, params) => ({ text, params }));
      for (const s of statements) await query(s.text, s.params);
    },
  });
  return { client: client as any, failures };
}

const config = { minLeadDays: 2, feeHardMax: 500000, maxToStdRatio: 3, maxInvitations: 50, mailUser: "agent@glowleaf.example" };

describe("the whole agent on real Postgres", () => {
  it("upload, offers, replies, manager commands, summary, update and STOP run without one rejected query", async () => {
    const { client, failures } = await realDatabase();
    const mail = new SimMail();
    const clock = new SimClock(new Date("2026-12-01T00:00:00Z"));
    const run = () => runPipelineTick({ client, transport: mail, clock, config: { ...cfg, trustRoster: true } });

    const people = ["asha", "bela", "chet", "dev"];
    const roster = buildXlsx({
      Creators: [CREATORS_HEADER, ...people.map((n, i) => [`C${i}`, n, `${n}@example.com`, "beauty", 8000, 12000])],
      Invitations: [INVITATIONS_HEADER, ...people.map((_, i) => [`INV-${i}`, `C${i}`, "Launch", "1 reel", "2026-12-20", "manager@example.com"])],
    });
    const upload = await ingestRun({ client, fileBuffer: roster, uploader: "boss@glowleaf.com", now: clock.now(), config });
    expect(upload.kind).toBe("ACCEPTED");
    await run();
    expect(mail.sent.filter((m) => /Launch/.test(m.subject))).toHaveLength(4);

    let n = 0;
    const creator = (name: string, text: string) => {
      const last = mail.sent.filter((m) => m.to === `${name}@example.com`).at(-1)!;
      mail.deliver({ messageId: `<c${++n}@x>`, inReplyTo: last.messageId, from: `${name}@example.com`, to: "agent@glowleaf.example", subject: `Re: ${last.subject}`, bodyText: text, headers: {}, attachments: [] } as any);
    };
    const manager = (text: string) => {
      const brief = mail.sent.find((m) => /^ESCALATION/.test(m.subject))!;
      mail.deliver({ messageId: `<m${++n}@x>`, inReplyTo: brief.messageId, references: brief.messageId, from: "manager@example.com", to: "agent@glowleaf.example", subject: `Re: ${brief.subject}`, bodyText: text, headers: {}, attachments: [] } as any);
    };
    const invitation = async (i: number) => (await client("SELECT * FROM invitations WHERE invite_id = $1", [`INV-${i}`]))[0];

    creator("asha", "Yes, 8000 works");
    creator("bela", "I'd need 18000 for this");
    creator("chet", "Can you do exclusivity for 3 months?");
    creator("dev", "When is the deadline?");
    await run();
    expect((await invitation(0)).phase).toBe("CONFIRMED");
    expect((await invitation(1)).phase).toBe("COUNTERED");
    expect((await invitation(2)).escalation_open).toBe(true);

    creator("bela", "Then 16000 at least");
    creator("dev", "What are the deliverables again?");
    await run();
    expect((await invitation(1)).phase).toBe("DECLINED");
    expect((await invitation(1)).close_at).toBeTruthy();

    manager("PROCEED"); // nothing agreed yet
    await run();
    manager("DECLINE_EXTRA");
    await run();
    expect((await invitation(2)).escalation_open).toBe(false);
    // the manager's brief and notes are not the creator's emails: offer, holding note, "offer stands"
    expect((await invitation(2)).outbound_count).toBe(3);

    clock.advanceMinutes(61);
    await run(); // reminders
    clock.advanceMinutes(65);
    await run(); // deadline: close and summarise
    expect(mail.sent.filter((m) => m.subject === "Creator outreach summary" && m.to === "manager@example.com")).toHaveLength(1);

    creator("chet", "Yes, 8000 works");
    await run();
    expect((await invitation(2)).phase).toBe("CONFIRMED");
    expect(mail.sent.filter((m) => m.subject === "Creator outreach update" && m.to === "manager@example.com")).toHaveLength(1);

    // a second run, halted by its manager
    const second = buildXlsx({
      Creators: [CREATORS_HEADER, ["C9", "eli", "eli@example.com", "beauty", 8000, 12000]],
      Invitations: [INVITATIONS_HEADER, ["INV-9", "C9", "Spring", "1 reel", "2026-12-20", "manager@example.com"]],
    });
    await ingestRun({ client, fileBuffer: second, uploader: "boss@glowleaf.com", now: clock.now(), config });
    mail.deliver({ messageId: "<stop@x>", from: "manager@example.com", to: "agent@glowleaf.example", subject: "halt", bodyText: "STOP", headers: {}, attachments: [] } as any);
    await run();
    // STOP freezes every run of that manager, the already summarised one too
    expect((await client("SELECT status FROM runs WHERE status = 'HALTED'")).length).toBe(2);

    // the only email held back is the offer in the run that was just stopped
    expect((await client("SELECT kind, invite_id FROM outbox WHERE status IN ('BLOCKED','FAILED')")).map((r: any) => `${r.invite_id}:${r.kind}`)).toEqual(["INV-9:T01"]);
    expect(await client("SELECT reason FROM escalations WHERE reason = 'AGENT_ERROR'")).toEqual([]);
    expect(failures).toEqual([]);
  }, 60_000);

  it("the scheduler's own queries and the mail poller's queries are valid SQL", async () => {
    const { client, failures } = await realDatabase();
    const locked = await acquireTick({ clock: new SimClock(new Date("2026-12-01T00:00:00Z")), db: { query: client } });
    expect(locked.lockAcquired).toBe(true);
    expect(await client(WORK_IN_FLIGHT_SQL)).toEqual([]);

    const transport = new ImapSmtpTransport(client, { imapHost: "x", smtpHost: "x", user: "agent@glowleaf.example", appPassword: "x", commandFrom: ["boss@glowleaf.com"] });
    const t = transport as any;
    await t.saveCursor("INBOX", 1, 10);
    await t.saveCursor("INBOX", 1, 11);
    expect((await t.getCursor("INBOX")).lastUid).toBe(11);
    expect(await t.commandSenders()).toEqual(["boss@glowleaf.com"]);
    const imap = {
      getMailboxLock: async () => ({ release() {} }),
      search: async () => [1],
      async *fetch() {
        yield { uid: 1, envelope: { messageId: "<a@x>" }, source: Buffer.from("Message-ID: <a@x>\r\nFrom: a@x.com\r\nSubject: s\r\n\r\nhi\r\n") };
      },
    };
    expect(await t.sweepFolder(imap, "INBOX", new Set(), undefined, 5, 0)).toHaveLength(1);
    expect(t.sweepLog.join()).not.toMatch(/error/);
    // Statements only the retry and quota paths reach, which the full run above never does.
    await client(`UPDATE messages SET invite_id = $2 WHERE message_id_header = $1`, ["<a@x>", null]);
    await client(`UPDATE messages SET attempts = attempts + 1 WHERE message_id_header = $1 AND direction = 'inbound' AND processed_at IS NULL AND attempts < $2 RETURNING id, invite_id`, ["<a@x>", 3]);
    await client(`SELECT id, reason, thread_root_message_id FROM escalations WHERE invite_id = $1 AND status = 'OPEN'`, ["INV-1"]);
    await client(`UPDATE invitations SET flags_json = flags_json || $2::jsonb WHERE invite_id = $1 AND flags_json->>'reported' IS NULL`, ["INV-1", "{}"]);
    await client(`UPDATE outbox SET status = 'PENDING', attempts = attempts - 1 WHERE id = $1`, [1]);
    await client(`UPDATE outbox SET status = 'PENDING' WHERE idempotency_key = $1 AND status = 'BLOCKED'`, ["k"]);
    expect(failures).toEqual([]);
  }, 60_000);
});

describe("the dashboard has no login", () => {
  it("shows the text of the agent's mail to the creator and of nothing else", async () => {
    const { client, failures } = await realDatabase();
    await client(`INSERT INTO runs (run_id, uploader, file_sha256, status) VALUES ('R1', 'u@x.com', 'x', 'ACTIVE')`, []);
    await client(
      `INSERT INTO invitations (invite_id, run_id, creator_id, creator_email, creator_name, campaign, deliverables, post_deadline, manager_email, standard_fee, max_fee, phase)
       VALUES ('INV-1', 'R1', 'C1', 'Creator@x.com', 'C', 'Camp', 'reel', '2027-02-01', 'boss@glowleaf.com', 8000, 10000, 'OFFERED')`,
      [],
    );
    const mail = [
      ["outbound", "<offer@x>", "agent@glowleaf.example", "creator@x.com", "the offer"],
      ["outbound", "<brief@x>", "agent@glowleaf.example", "boss@glowleaf.com", "the manager brief"],
      ["inbound", "<reply@x>", "creator@x.com", "agent@glowleaf.example", "the creator's reply"],
    ];
    for (const [direction, id, from, to, text] of mail) {
      await client(
        `INSERT INTO messages (invite_id, direction, message_id_header, "from", "to", subject, received_at, clean_text)
         VALUES ('INV-1', $1, $2, $3, $4, 's', now(), $5)`,
        [direction, id, from, to, text],
      );
    }
    dashboard.client = client;
    let body: any;
    const res = { status: () => res, json: (b: unknown) => (body = b) };
    await invitationEndpoint({ query: { inviteId: "INV-1" } } as any, res as any);
    expect(failures).toEqual([]);
    expect(Object.fromEntries(body.messages.map((m: any) => [m.message_id_header, m.clean_text]))).toEqual({
      "<offer@x>": "the offer",
      "<brief@x>": null,
      "<reply@x>": null,
    });
  }, 60_000);
});
