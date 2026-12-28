// How the poller reads INBOX: by UID, a bounded batch at a time, and from "now" on a database that has never seen it.

import { describe, expect, it, vi } from "vitest";

const inbox: { uid: number; subject: string }[] = [];
let sentNext = 100;
const fetches: { range: unknown; uid: boolean; source?: unknown }[] = [];
const searches: Record<string, unknown>[] = [];

vi.mock("imapflow", () => {
  class FakeImap {
    get mailbox() {
      return { uidValidity: 1n, uidNext: inbox.length ? inbox[inbox.length - 1].uid + 1 : 1 };
    }
    async connect() {}
    async logout() {}
    async status(folder: string) {
      return folder === "INBOX" ? { uidNext: this.mailbox.uidNext } : { uidNext: sentNext };
    }
    async getMailboxLock(folder: string) {
      if (folder !== "INBOX") throw new Error("no such folder");
      return { release() {} };
    }
    async search(query: Record<string, unknown>) {
      searches.push(query);
      return [];
    }
    async *fetch(range: string | number[], query: { source?: unknown }, options?: { uid?: boolean }) {
      fetches.push({ range, uid: options?.uid === true, source: query.source });
      // Like the real server: without options.uid a range means sequence numbers (position in the folder).
      const picked = inbox.filter((m, i) => {
        const n = options?.uid ? m.uid : i + 1;
        if (Array.isArray(range)) return range.includes(n);
        return n >= Number(range.split(":")[0]) || i === inbox.length - 1; // "n:*" always includes the last one
      });
      for (const m of picked) {
        yield {
          uid: m.uid,
          envelope: { subject: m.subject, messageId: `<m${m.uid}@x>` },
          ...(query.source ? { source: Buffer.from(`Message-ID: <m${m.uid}@x>\r\nFrom: a@example.com\r\nSubject: ${m.subject}\r\n\r\nhi\r\n`) } : {}),
        };
      }
    }
  }
  return { ImapFlow: FakeImap };
});

import { ImapSmtpTransport, INBOX_BATCH, SOURCE_MAX_BYTES, lookAtMailbox } from "../src/mail/imapSmtp.js";

const cfg = { imapHost: "x", smtpHost: "x", user: "agent@example.com", appPassword: "x" };

function withCursor(start: Record<string, { uidvalidity: number; last_uid: number }> = {}) {
  const rows = { ...start };
  const client = async (text: string, params: unknown[] = []) => {
    if (text.startsWith("SELECT uidvalidity, last_uid FROM mail_cursor")) {
      const r = rows[params[0] as string];
      return r ? [r] : [];
    }
    if (text.startsWith("INSERT INTO mail_cursor")) {
      rows[params[0] as string] = { uidvalidity: params[1] as number, last_uid: params[2] as number };
    }
    return [];
  };
  return { rows, transport: new ImapSmtpTransport(client as never, cfg) };
}

function fill(uids: number[], subject = "newsletter") {
  inbox.length = 0;
  fetches.length = 0;
  inbox.push(...uids.map((uid) => ({ uid, subject })));
}

describe("INBOX cursor", () => {
  it("fetches by UID, so several messages arriving between ticks all come through", async () => {
    fill([500, 900, 901, 902]); // UIDs far above positions, as in any mailbox with deletions
    const { transport } = withCursor({ INBOX: { uidvalidity: 1, last_uid: 500 } });
    const got = await transport.fetchNew();
    expect(got.map((m) => m.cursorToken)).toEqual([900, 901, 902]);
    expect(fetches.every((f) => f.uid)).toBe(true);
  });

  it("takes a backlog a batch at a time, oldest first, and carries on next tick", async () => {
    fill(Array.from({ length: INBOX_BATCH + 5 }, (_, i) => i + 1001));
    const { transport } = withCursor({ INBOX: { uidvalidity: 1, last_uid: 1000 } });
    const first = await transport.fetchNew();
    expect(first).toHaveLength(INBOX_BATCH);
    expect(first[0].cursorToken).toBe(1001);
    expect(transport.behind).toBe(true);
    for (const m of first) await transport.confirmProcessed(m.cursorToken);
    const second = await transport.fetchNew();
    expect(second.map((m) => m.cursorToken)).toEqual([1041, 1042, 1043, 1044, 1045]);
    expect(transport.behind).toBe(false);
  });

  it("downloads only the start of each message, so a few huge ones cannot overrun a tick", async () => {
    fill([11, 12]);
    const { transport } = withCursor({ INBOX: { uidvalidity: 1, last_uid: 10 } });
    await transport.fetchNew();
    const downloads = fetches.filter((f) => f.source);
    expect(downloads.length).toBeGreaterThan(0);
    for (const f of downloads) expect(f.source).toEqual({ maxLength: SOURCE_MAX_BYTES });
  });

  it("during a backlog, looks first for agent threads and for people who may send STOP", async () => {
    fill(Array.from({ length: INBOX_BATCH + 5 }, (_, i) => i + 1001));
    searches.length = 0;
    const rows = { INBOX: { uidvalidity: 1, last_uid: 1000 } } as Record<string, unknown>;
    const client = async (text: string, params: unknown[] = []) => {
      if (text.startsWith("SELECT uidvalidity, last_uid FROM mail_cursor")) return rows[params[0] as string] ? [rows[params[0] as string]] : [];
      if (text.includes("manager_email")) return [{ email: "boss@brand.com" }];
      return [];
    };
    const transport = new ImapSmtpTransport(client as never, { ...cfg, commandFrom: ["uploader@brand.com"] });
    await transport.fetchNew();
    expect(searches[0].or).toEqual([{ subject: "[INV-" }, { from: "uploader@brand.com" }, { from: "boss@brand.com" }]);
  });

  it("a database that has never seen the mailbox starts from now instead of downloading all of it", async () => {
    fill([1, 2, 3, 4000]);
    const { transport, rows } = withCursor();
    expect(await transport.fetchNew()).toEqual([]);
    expect(rows.INBOX.last_uid).toBe(4000);
    expect(rows.__started__.last_uid).toBeGreaterThan(Date.UTC(2026, 0, 1));
  });

  it("after a UIDVALIDITY change the cursor moves to the new numbering", async () => {
    fill([5]);
    const { transport, rows } = withCursor({ INBOX: { uidvalidity: 99, last_uid: 70_000 } });
    const got = await transport.fetchNew();
    for (const m of got) await transport.confirmProcessed(m.cursorToken);
    expect(rows.INBOX).toEqual({ uidvalidity: 1, last_uid: 5 });
  });
});

describe("looking at the mailbox without the database", () => {
  it("is quiet for unrelated mail, and wakes for the agent's subjects or anything newly sent", async () => {
    fill([10], "Your receipt");
    const { mark } = await lookAtMailbox(cfg);
    inbox.push({ uid: 11, subject: "50% off today" });
    expect((await lookAtMailbox(cfg, mark)).news).toBe(false);
    inbox.push({ uid: 12, subject: "Re: [INV-001] Glowleaf x Riya: Launch" });
    expect((await lookAtMailbox(cfg, mark)).news).toBe(true);
    const later = (await lookAtMailbox(cfg)).mark;
    expect((await lookAtMailbox(cfg, later)).news).toBe(false);
    sentNext += 1;
    expect((await lookAtMailbox(cfg, later)).news).toBe(true);
  });
});
