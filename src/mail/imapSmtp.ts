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
  /**
   * The authserv-id our own receiving MTA stamps on its Authentication-Results
   * header. Only the header bearing this id is ever trusted (see
   * extractTrustedAuthenticationResults) — anything else in the message,
   * however it reads, could be a forged header the sender (or an earlier
   * relay) added themselves.
   */
  trustedAuthservId?: string;
}

const DEFAULT_SENT_FOLDER = "[Gmail]/Sent Mail";
const DEFAULT_TRUSTED_AUTHSERV_ID = "mx.google.com";

/**
 * Authentication-Results can legitimately appear more than once (one per
 * hop), and nothing stops a sender from adding their own forged copy
 * claiming "dkim=pass" — mail headers are prepended, so the one OUR
 * receiving MTA added is always the topmost in the raw source, and any
 * instance further down could have come from the sender or an earlier,
 * less-trusted relay. This reads the raw header block directly (not
 * mailparser's merged/deduped header map, which doesn't preserve which
 * occurrence came from where) and only trusts the first occurrence whose
 * authserv-id matches ours.
 */
export function extractTrustedAuthenticationResults(rawSource: string, trustedAuthservId: string): string | undefined {
  const headerBlock = rawSource.split(/\r?\n\r?\n/)[0] ?? "";
  // The previous version's lookahead used a bare `$`, which under the `m`
  // flag matches at EVERY line boundary — including a folded continuation
  // line (one starting with a space/tab, still part of the same header).
  // That let the lazy capture stop after the header's first physical line
  // regardless of whether it was actually folded, silently truncating a
  // real multi-line Authentication-Results header — and a dkim=/spf=/
  // dmarc= token that happened to land on the cut-off continuation line
  // would never be seen, a fail-open parser differential. This instead
  // matches the first line plus zero or more genuine continuation lines
  // (each required to start with a space or tab), with no bare-$ escape.
  const re = /^Authentication-Results:[ \t]*(.*(?:\r?\n[ \t].*)*)/gim;
  for (const m of headerBlock.matchAll(re)) {
    const value = m[1].replace(/\r?\n[ \t]+/g, " ").trim();
    const authservId = (/^([^;]+);/.exec(value)?.[1] ?? "").trim().toLowerCase();
    if (authservId.includes(trustedAuthservId.toLowerCase())) return value; // first match = topmost = ours
  }
  return undefined;
}

export class ImapSmtpTransport implements Transport {
  private smtp: Transporter;
  /** Set by the fetchNew() call confirmProcessed()'s advances are relative to; single-threaded within one tick. */
  private pendingUidvalidity: number | null = null;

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
        this.pendingUidvalidity = uidvalidity;
        let { uidvalidity: storedUidvalidity, lastUid } = await this.getCursor("INBOX");

        // A UIDVALIDITY change invalidates every stored UID (6, mail_cursor):
        // reset and rely on Message-ID dedupe (already unique in `messages`)
        // rather than UID range, for this one resync.
        if (storedUidvalidity !== null && storedUidvalidity !== uidvalidity) {
          lastUid = 0;
        }

        const range = lastUid > 0 ? `${lastUid + 1}:*` : "1:*";

        for await (const message of imap.fetch(range, { envelope: true, source: true, uid: true })) {
          if (message.uid <= lastUid) continue; // the range can include the boundary itself

          const raw = message.source!.toString("utf8");
          const parsed = await simpleParser(message.source!);
          const headers = Object.fromEntries(
            [...parsed.headers.entries()].map(([k, v]) => [k.toLowerCase(), typeof v === "string" ? v : JSON.stringify(v)]),
          );
          const trustedAuthResults = extractTrustedAuthenticationResults(raw, this.cfg.trustedAuthservId ?? DEFAULT_TRUSTED_AUTHSERV_ID);
          if (trustedAuthResults !== undefined) headers["authentication-results"] = trustedAuthResults;
          else delete headers["authentication-results"]; // never pass through an untrusted/forged copy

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
            cursorToken: message.uid,
          });
        }

        // The cursor is NOT advanced here. Advancing it now (before the
        // caller has durably stored any of these messages) would mean a
        // crash between this return and that write silently loses whatever
        // wasn't yet persisted — the next poll would never see it again,
        // since it'd start past these UIDs. confirmProcessed() advances it
        // instead, one durably-stored message at a time.
      } finally {
        lock.release();
      }
    } finally {
      await imap.logout();
    }
    return results;
  }

  async confirmProcessed(token: unknown): Promise<void> {
    if (typeof token !== "number" || this.pendingUidvalidity === null) return;
    const { lastUid } = await this.getCursor("INBOX");
    if (token > lastUid) {
      await this.saveCursor("INBOX", this.pendingUidvalidity, token);
    }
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
