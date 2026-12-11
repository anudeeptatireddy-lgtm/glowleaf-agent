// The UID cursor only looks forward, so a reply Gmail filed as spam (or
// delivered with a UID the cursor had already passed) was lost forever — seen
// live: replies sent from a real mailbox that never produced a messages row.
// The sweep re-reads recent mail and recovers anything the DB has never seen.

import { describe, it, expect, vi } from "vitest";

type FakeMsg = { uid: number; messageId: string; subject: string; auth?: string; inReplyTo?: string; from?: string };
const store: Record<string, FakeMsg[]> = {};

function raw(m: FakeMsg): Buffer {
  return Buffer.from(
    (m.auth ? `Authentication-Results: ${m.auth}\r\n` : "") +
      (m.inReplyTo ? `In-Reply-To: ${m.inReplyTo}\r\n` : "") +
      `Message-ID: ${m.messageId}\r\nFrom: Creator <${m.from ?? "creator@example.com"}>\r\nTo: agent@example.com\r\nSubject: ${m.subject}\r\nDate: Fri, 11 Dec 2026 08:00:00 +0000\r\n\r\nYes, 8000 works.\r\n`,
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

import { ImapSmtpTransport, hasAlignedAuthPass } from "../src/mail/imapSmtp.js";

const ourOutbound = ["<our-offer@agent>"];

function transport(knownIds: string[], lastUid: number) {
  const client = async (text: string, params: unknown[] = []) => {
    if (text.includes("FROM mail_cursor")) return [{ uidvalidity: "1", last_uid: String(lastUid) }];
    if (text.includes("direction = 'outbound'")) {
      const asked = params[0] as string[];
      return asked.some((id) => ourOutbound.includes(id)) ? [{ "?column?": 1 }] : [];
    }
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
      {
        uid: 1,
        messageId: "<spamfiled@x>",
        subject: "Re: [INV-5013] filtered as spam",
        auth: "mx.google.com; dkim=pass header.i=@example.com header.s=s1 header.b=abc; spf=pass",
        inReplyTo: "<our-offer@agent>",
      },
      { uid: 3, messageId: "<spoofed@x>", subject: "Re: [INV-5013] STOP", auth: "mx.google.com; dkim=fail; spf=fail", inReplyTo: "<our-offer@agent>" },
      { uid: 4, messageId: "<foreignsig@x>", subject: "Re: [INV-5013] x", auth: "mx.google.com; dkim=pass header.i=@evil.test", inReplyTo: "<our-offer@agent>" },
      { uid: 5, messageId: "<nothread@x>", subject: "Re: [INV-5013] x", auth: "mx.google.com; dkim=pass header.i=@example.com", inReplyTo: "<someone-elses@x>" },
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
    expect(byId.has("<spoofed@x>")).toBe(false); // failed auth
    expect(byId.has("<foreignsig@x>")).toBe(false); // dkim pass, but signed by a domain that isn't the sender's
    expect(byId.has("<nothread@x>")).toBe(false); // not a reply to anything we sent
    expect(got).toHaveLength(3);
  });

  it("a missing spam folder does not break the poll", async () => {
    store["INBOX"] = [{ uid: 11, messageId: "<new@x>", subject: "Re: [INV-5002] x" }];
    delete store["[Gmail]/Spam"];
    const got = await transport([], 10).fetchNew();
    expect(got.map((m) => m.messageId)).toEqual(["<new@x>"]);
  });
});

describe("hasAlignedAuthPass", () => {
  it("accepts dmarc=pass and a dkim pass signed by the sender's own (or parent) domain", () => {
    expect(hasAlignedAuthPass("mx.google.com; dmarc=pass (p=NONE) header.from=a.com", "x@a.com")).toBe(true);
    expect(hasAlignedAuthPass("mx.google.com; dkim=pass header.i=@a.com header.s=s", "x@a.com")).toBe(true);
    expect(hasAlignedAuthPass("mx.google.com; dkim=pass header.d=a.com", "x@mail.a.com")).toBe(true);
  });
  it("rejects missing, failed, unaligned or look-alike results", () => {
    expect(hasAlignedAuthPass(undefined, "x@a.com")).toBe(false);
    expect(hasAlignedAuthPass("mx.google.com; dkim=fail header.i=@a.com", "x@a.com")).toBe(false);
    expect(hasAlignedAuthPass("mx.google.com; dkim=pass header.i=@evil.test", "x@a.com")).toBe(false);
    expect(hasAlignedAuthPass("mx.google.com; dkim=pass header.d=a.com", "x@nota.com")).toBe(false); // suffix is not a parent domain
    expect(hasAlignedAuthPass("mx.google.com; spf=pass smtp.mailfrom=a.com", "x@a.com")).toBe(false); // spf alone is not enough
  });
  it("is not fooled by comments, other methods' properties, or a mismatched header.from", () => {
    // a "pass" that only appears inside a comment
    expect(hasAlignedAuthPass("mx.google.com; dmarc=fail (dmarc=pass header.from=a.com) header.from=a.com", "x@a.com")).toBe(false);
    expect(hasAlignedAuthPass("mx.google.com; arc=pass (dkim=pass header.d=a.com); dkim=fail header.d=a.com", "x@a.com")).toBe(false);
    // dmarc pass for a different From domain than the one on the message
    expect(hasAlignedAuthPass("mx.google.com; dmarc=pass (p=NONE) header.from=evil.test", "x@a.com")).toBe(false);
    // dmarc pass with no header.from to tie it to the sender
    expect(hasAlignedAuthPass("mx.google.com; dmarc=pass", "x@a.com")).toBe(false);
    // header.d belonging to another method's entry must not count for dkim
    expect(hasAlignedAuthPass("mx.google.com; dkim=pass header.d=evil.test; spf=pass header.d=a.com", "x@a.com")).toBe(false);
    expect(hasAlignedAuthPass("mx.google.com; dkim=fail header.d=a.com; dkim=pass header.d=evil.test", "x@a.com")).toBe(false);
    // a pass entry with no signing domain at all
    expect(hasAlignedAuthPass("mx.google.com; dkim=pass", "x@a.com")).toBe(false);
  });
  it("cannot be spoofed with quoted strings, escaped comment characters, or unbalanced syntax", () => {
    // a ";" inside a quoted value must not start a new method entry
    expect(hasAlignedAuthPass('mx.google.com; spf=pass smtp.mailfrom="x@evil.test;dmarc=pass header.from=a.com"', "x@a.com")).toBe(false);
    // an escaped ")" must not close the comment early and expose the text after it
    expect(hasAlignedAuthPass("mx.google.com; dmarc=fail (note \\) dmarc=pass header.from=a.com) header.from=evil.test", "x@a.com")).toBe(false);
    // unterminated quote / comment / stray close: trust nothing
    expect(hasAlignedAuthPass('mx.google.com; dkim=pass header.i="@a.com', "x@a.com")).toBe(false);
    expect(hasAlignedAuthPass("mx.google.com; dmarc=pass header.from=a.com (unterminated", "x@a.com")).toBe(false);
    expect(hasAlignedAuthPass("mx.google.com; dmarc=pass header.from=a.com)", "x@a.com")).toBe(false);
    // a quoted or oddly-shaped domain value is never compared
    expect(hasAlignedAuthPass('mx.google.com; dmarc=pass header.from="a.com"', "x@a.com")).toBe(false);
    expect(hasAlignedAuthPass("mx.google.com; dkim=pass header.d=a.com/evil", "x@a.com")).toBe(false);
  });
  it("still accepts a realistic Gmail header", () => {
    const real =
      "mx.google.com; dkim=pass header.i=@mesaschool.co header.s=google header.b=Ab12; spf=pass (google.com: domain of x@mesaschool.co designates 1.2.3.4 as permitted sender) smtp.mailfrom=x@mesaschool.co; dmarc=pass (p=NONE sp=NONE dis=NONE) header.from=mesaschool.co";
    expect(hasAlignedAuthPass(real, "x@mesaschool.co")).toBe(true);
    expect(hasAlignedAuthPass(real, "x@pg27.mesaschool.co")).toBe(true); // dkim signer is a parent of the From domain
  });
});
