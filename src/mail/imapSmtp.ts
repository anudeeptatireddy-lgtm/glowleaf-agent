// The real mail backend (PRD 13, C16): Gmail over IMAP and SMTP with an
// app password, not OAuth (refresh tokens for an app left in Testing expire
// in 7 days). This is the one Transport implementation that has never run
// against a real mailbox in this environment — see README's M7 section.

import { ImapFlow } from "imapflow";
import nodemailer, { type Transporter } from "nodemailer";
import { simpleParser } from "mailparser";
import type { InboundMail, OutboundMail, Transport } from "./transport.js";

export interface NeonLike {
  (text: string, params?: unknown[]): Promise<any[]>;
}

export interface ImapSmtpConfig {
  imapHost: string;
  smtpHost: string;
  user: string;
  appPassword: string;
  /** The Gmail folder outbound mail is filed to; varies by locale/label setup. */
  sentFolder?: string;
}

const DEFAULT_SENT_FOLDER = "[Gmail]/Sent Mail";

export class ImapSmtpTransport implements Transport {
  private smtp: Transporter;

  constructor(private client: NeonLike, private cfg: ImapSmtpConfig) {
    this.smtp = nodemailer.createTransport({
      host: cfg.smtpHost,
      port: 465,
      secure: true,
      auth: { user: cfg.user, pass: cfg.appPassword },
    });
  }

  private async getCursor(folder: string): Promise<{ uidvalidity: number | null; lastUid: number }> {
    const rows = await this.client(`SELECT uidvalidity, last_uid FROM mail_cursor WHERE folder = $1`, [folder]);
    if (rows.length === 0) return { uidvalidity: null, lastUid: 0 };
    return { uidvalidity: rows[0].uidvalidity, lastUid: rows[0].last_uid ?? 0 };
  }

  private async saveCursor(folder: string, uidvalidity: number, lastUid: number): Promise<void> {
    await this.client(
      `INSERT INTO mail_cursor (folder, uidvalidity, last_uid) VALUES ($1,$2,$3)
       ON CONFLICT (folder) DO UPDATE SET uidvalidity = $2, last_uid = $3`,
      [folder, uidvalidity, lastUid],
    );
  }

  async fetchNew(): Promise<InboundMail[]> {
    const imap = new ImapFlow({
      host: this.cfg.imapHost,
      port: 993,
      secure: true,
      auth: { user: this.cfg.user, pass: this.cfg.appPassword },
      logger: false,
    });
    await imap.connect();
    const results: InboundMail[] = [];
    try {
      const lock = await imap.getMailboxLock("INBOX");
      try {
        const status = imap.mailbox as { uidValidity: bigint };
        const uidvalidity = Number(status.uidValidity);
        let { uidvalidity: storedUidvalidity, lastUid } = await this.getCursor("INBOX");

        // A UIDVALIDITY change invalidates every stored UID (6, mail_cursor):
        // reset and rely on Message-ID dedupe (already unique in `messages`)
        // rather than UID range, for this one resync.
        if (storedUidvalidity !== null && storedUidvalidity !== uidvalidity) {
          lastUid = 0;
        }

        const range = lastUid > 0 ? `${lastUid + 1}:*` : "1:*";
        let maxSeenUid = lastUid;

        for await (const message of imap.fetch(range, { envelope: true, source: true, uid: true })) {
          if (message.uid <= lastUid) continue; // the range can include the boundary itself
          maxSeenUid = Math.max(maxSeenUid, message.uid);

          const parsed = await simpleParser(message.source!);
          const headers = Object.fromEntries(
            [...parsed.headers.entries()].map(([k, v]) => [k.toLowerCase(), typeof v === "string" ? v : JSON.stringify(v)]),
          );

          results.push({
            messageId: parsed.messageId ?? `<no-message-id-${message.uid}@unknown>`,
            inReplyTo: Array.isArray(parsed.inReplyTo) ? parsed.inReplyTo[0] : parsed.inReplyTo,
            references: Array.isArray(parsed.references) ? parsed.references.join(" ") : parsed.references,
            from: parsed.from?.value[0]?.address ?? "",
            to: Array.isArray(parsed.to) ? (parsed.to[0]?.value[0]?.address ?? "") : (parsed.to?.value[0]?.address ?? ""),
            subject: parsed.subject ?? "",
            bodyText: parsed.text ?? "",
            headers,
            attachments: (parsed.attachments ?? []).map((a) => ({ filename: a.filename ?? "unnamed", contentType: a.contentType })),
          });
        }

        await this.saveCursor("INBOX", uidvalidity, maxSeenUid);
      } finally {
        lock.release();
      }
    } finally {
      await imap.logout();
    }
    return results;
  }

  async send(mail: OutboundMail): Promise<void> {
    await this.smtp.sendMail({
      from: this.cfg.user,
      to: mail.to,
      subject: mail.subject,
      text: mail.body,
      messageId: mail.messageId,
      inReplyTo: mail.inReplyTo,
      references: mail.references,
    });
  }

  async findSent(messageId: string): Promise<boolean> {
    const imap = new ImapFlow({
      host: this.cfg.imapHost,
      port: 993,
      secure: true,
      auth: { user: this.cfg.user, pass: this.cfg.appPassword },
      logger: false,
    });
    await imap.connect();
    try {
      const lock = await imap.getMailboxLock(this.cfg.sentFolder ?? DEFAULT_SENT_FOLDER);
      try {
        const uids = await imap.search({ header: { "message-id": messageId } });
        return Array.isArray(uids) ? uids.length > 0 : false;
      } finally {
        lock.release();
      }
    } finally {
      await imap.logout();
    }
  }
}
