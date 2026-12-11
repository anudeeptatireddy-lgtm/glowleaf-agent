// The UID cursor only looks forward, so a reply Gmail filed as spam (or
// delivered with a UID the cursor had already passed) was lost forever — seen
// live: replies sent from a real mailbox that never produced a messages row.
// The sweep re-reads recent mail and recovers anything the DB has never seen.

import { describe, it, expect, vi } from "vitest";

type FakeMsg = { uid: number; messageId: string; subject: string };
const store: Record<string, FakeMsg[]> = {};

function raw(m: FakeMsg): Buffer {
  return Buffer.from(
    `Message-ID: ${m.messageId}\r\nFrom: Creator <creator@example.com>\r\nTo: agent@example.com\r\nSubject: ${m.subject}\r\nDate: Fri, 11 Dec 2026 08:00:00 +0000\r\n\r\nYes, 8000 works.\r\n`,
  );
}

vi.mock("imapflow", () => {
  class FakeImap {
    mailbox = { uidValidity: 1n };
    private cur = "INBOX";
    async connect() {}
    async logout() {}
    async getMailboxLock(folder: string) {
      if (!(folder in store)) throw new Error("no such folder");
      this.cur = folder;
      return { release() {} };
    }
    async search(q: { subject?: string }) {
      return (store[this.cur] ?? []).filter((m) => !q.subject || m.subject.includes(q.subject)).map((m) => m.uid);
    }
    async *fetch(range: string | number[], query: { source?: boolean }) {
      const all = store[this.cur] ?? [];
      const picked =
        typeof range === "string"
          ? all.filter((m) => m.uid >= Number(range.split(":")[0]))
          : all.filter((m) => range.includes(m.uid));
      for (const m of picked) {
        yield { uid: m.uid, envelope: { messageId: m.messageId }, ...(query.source ? { source: raw(m) } : {}) };
      }
    }
  }
  return { ImapFlow: FakeImap };
});

import { ImapSmtpTransport } from "../src/mail/imapSmtp.js";

function transport(knownIds: string[], lastUid: number) {
  const client = async (text: string, params: unknown[] = []) => {
    if (text.includes("FROM mail_cursor")) return [{ uidvalidity: "1", last_uid: String(lastUid) }];
    if (text.includes("message_id_header = ANY")) {
      const asked = params[0] as string[];
      return asked.filter((id) => knownIds.includes(id)).map((id) => ({ message_id_header: id }));
    }
    return [];
  };
  return new ImapSmtpTransport(client as never, { imapHost: "x", smtpHost: "x", user: "agent@example.com", appPassword: "x" });
}

describe("IMAP safety sweep", () => {
  it("recovers a message below the cursor and a spam-filed [INV-] reply, skipping seen and unrelated mail", async () => {
    store["INBOX"] = [
      { uid: 2, messageId: "<seen@x>", subject: "Re: [INV-5001] already stored" },
      { uid: 3, messageId: "<missed@x>", subject: "Re: [INV-5004] cursor skipped me" },
      { uid: 11, messageId: "<new@x>", subject: "Re: [INV-5002] normal new mail" },
    ];
    store["[Gmail]/Spam"] = [
      { uid: 1, messageId: "<spamfiled@x>", subject: "Re: [INV-5013] filtered as spam" },
      { uid: 2, messageId: "<realspam@x>", subject: "Cheap pills" },
    ];

    const got = await transport(["<seen@x>"], 10).fetchNew();
    const byId = new Map(got.map((m) => [m.messageId, m]));

    expect(byId.get("<new@x>")?.recoveredFrom).toBeUndefined(); // normal cursor path
    expect(byId.get("<new@x>")?.cursorToken).toBe(11);
    expect(byId.get("<missed@x>")?.recoveredFrom).toBe("INBOX");
    expect(byId.get("<missed@x>")?.cursorToken).toBeUndefined(); // never moves the cursor
    expect(byId.get("<spamfiled@x>")?.recoveredFrom).toBe("[Gmail]/Spam");
    expect(byId.has("<seen@x>")).toBe(false); // already in the DB
    expect(byId.has("<realspam@x>")).toBe(false); // spam without an [INV-] tag is never read
    expect(got).toHaveLength(3);
  });

  it("a missing spam folder does not break the poll", async () => {
    store["INBOX"] = [{ uid: 11, messageId: "<new@x>", subject: "Re: [INV-5002] x" }];
    delete store["[Gmail]/Spam"];
    const got = await transport([], 10).fetchNew();
    expect(got.map((m) => m.messageId)).toEqual(["<new@x>"]);
  });
});
