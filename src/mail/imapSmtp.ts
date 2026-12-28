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
  /** Addresses, besides open runs' managers, whose mail is read first during a backlog (the uploaders). */
  commandFrom?: string[];
  /** Where Gmail files mail it judged to be spam; replies landing there are recovered by the sweep. */
  spamFolder?: string;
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
const DEFAULT_SPAM_FOLDER = "[Gmail]/Spam";
const DEFAULT_ALL_MAIL_FOLDER = "[Gmail]/All Mail";
/** The safety sweep re-reads this many days of mail looking for anything the UID cursor never returned. */
const SWEEP_DAYS = 2;
/** At most this many recovered messages per tick, so a sweep can never flood a tick. */
const SWEEP_MAX = 25;
/** At most this many new INBOX messages are downloaded per tick, so a backlog (an outage, a busy mailbox) is worked
 * through over several ticks instead of one that outlives the function's time limit and never moves the cursor. */
export const INBOX_BATCH = 40;
/** Only the start of each message is downloaded: the text comes first, and attachment contents are never used. */
export const SOURCE_MAX_BYTES = 1024 * 1024;
/** After this long spent downloading, what has arrived is handled and the rest waits for the next tick. */
const FETCH_BUDGET_MS = 20_000;
/** mail_cursor row remembering when this database first saw the mailbox; its last_uid column holds epoch ms. */
const STARTED_KEY = "__started__";
/** Subjects that can carry work for the agent: every creator mail, escalation and report it sends names one of these. */
export const WAKE_SUBJECT = /glowleaf|escalation|\[inv|validation report/i;

/** Where the mailbox stood: the next UID INBOX and Sent will hand out. */
export interface MailboxMark {
  inboxNext: number;
  sentNext: number;
}

/**
 * A look at the mailbox that needs no database. `news` is true when, since
 * `since`, something was sent (an upload's first offers go out through Sent)
 * or a message arrived whose subject could belong to the agent.
 */
export async function lookAtMailbox(cfg: ImapSmtpConfig, since?: MailboxMark): Promise<{ mark: MailboxMark; news: boolean }> {
  const imap = new ImapFlow({ host: cfg.imapHost, port: 993, secure: true, auth: { user: cfg.user, pass: cfg.appPassword }, logger: false });
  await imap.connect();
  try {
    const sent = await imap.status(cfg.sentFolder ?? DEFAULT_SENT_FOLDER, { uidNext: true });
    const inbox = await imap.status("INBOX", { uidNext: true });
    const mark: MailboxMark = { inboxNext: Number(inbox.uidNext), sentNext: Number(sent.uidNext) };
    if (!since) return { mark, news: true };
    if (mark.sentNext !== since.sentNext) return { mark, news: true };
    if (mark.inboxNext <= since.inboxNext) return { mark, news: false };
    const lock = await imap.getMailboxLock("INBOX");
    try {
      for await (const m of imap.fetch(`${since.inboxNext}:*`, { envelope: true, uid: true }, { uid: true })) {
        if (m.uid >= since.inboxNext && WAKE_SUBJECT.test(m.envelope?.subject ?? "")) return { mark, news: true };
      }
    } finally {
      lock.release();
    }
    return { mark, news: false };
  } finally {
    await imap.logout();
  }
}
const DEFAULT_TRUSTED_AUTHSERV_ID = "mx.google.com";

/**
 * mail_cursor's uidvalidity/last_uid columns are BIGINT, and Neon's
 * serverless driver returns BIGINT values as strings (to avoid precision
 * loss above 2^53), not numbers. fetchNew() compares the stored uidvalidity
 * against a number read straight off the live IMAP connection with `!==` —
 * left uncoerced, `"1" !== 1` is always true, so the "UIDVALIDITY changed,
 * resync from scratch" branch fired on every single call, silently
 * resetting lastUid to 0 and re-fetching (and re-parsing) the entire
 * mailbox from UID 1 on every tick.
 */
export function normalizeCursorRow(row: { uidvalidity: unknown; last_uid: unknown }): { uidvalidity: number | null; lastUid: number } {
  const uidvalidity = row.uidvalidity === null || row.uidvalidity === undefined ? null : Number(row.uidvalidity);
  const lastUid = row.last_uid === null || row.last_uid === undefined ? 0 : Number(row.last_uid);
  return { uidvalidity, lastUid };
}

/**
 * Tokenises an Authentication-Results value (RFC 8601) into method entries.
 * One pass with explicit state, so nothing sender-influenced can change how
 * the header is split: ";" and whitespace only separate things OUTSIDE quoted
 * strings and comments; comments nest and honour backslash escapes; a quoted
 * string is a single opaque token. Returns null for anything malformed
 * (unterminated quote or comment, stray ")") — callers must then trust nothing.
 * The first entry (the authserv-id) is dropped.
 */
function tokenizeAuthResults(value: string): string[][] | null {
  const entries: string[][] = [[]];
  let cur = "";
  let inQuote = false;
  let depth = 0;
  const flush = () => {
    if (cur) entries[entries.length - 1].push(cur);
    cur = "";
  };
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (inQuote) {
      if (ch === "\\") {
        cur += ch + (value[i + 1] ?? "");
        i++;
        continue;
      }
      if (ch === '"') inQuote = false;
      cur += ch;
      continue;
    }
    if (depth > 0) {
      if (ch === "\\") i++; // an escaped character inside a comment never opens or closes it
      else if (ch === "(") depth++;
      else if (ch === ")") depth--;
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      cur += ch;
    } else if (ch === "(") {
      flush(); // a comment separates tokens
      depth = 1;
    } else if (ch === ")") {
      return null;
    } else if (ch === ";") {
      flush();
      entries.push([]);
    } else if (/\s/.test(ch)) {
      flush();
    } else {
      cur += ch;
    }
  }
  if (inQuote || depth > 0) return null;
  flush();
  return entries.slice(1);
}

/** A property value we are willing to compare: a plain domain, optionally with a local part (header.i). */
const PLAIN_DOMAIN_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i;

export function parseAuthResults(value: string): { method: string; result: string; props: Record<string, string> }[] {
  const entries: { method: string; result: string; props: Record<string, string> }[] = [];
  for (const tokens of tokenizeAuthResults(value) ?? []) {
    const head = /^([a-z0-9-]+)=([a-z]+)$/i.exec(tokens[0] ?? "");
    if (!head) continue;
    const props: Record<string, string> = {};
    for (const t of tokens.slice(1)) {
      const kv = /^([a-z0-9-]+\.[a-z0-9-]+)=(.+)$/i.exec(t);
      if (kv) props[kv[1].toLowerCase()] = kv[2];
    }
    entries.push({ method: head[1].toLowerCase(), result: head[2].toLowerCase(), props });
  }
  return entries;
}

/**
 * True only when the (trusted) Authentication-Results header carries a
 * top-level pass tied to the From domain: a `dmarc=pass` whose header.from is
 * the From domain, or a `dkim=pass` whose own header.d / header.i is the From
 * domain or one of its parents. A bare dkim/spf pass proves nothing (a
 * spoofer can sign with their own domain), and text in comments or in another
 * method's properties is never consulted. Used to decide whether mail Gmail
 * itself filed as spam is trustworthy enough to act on.
 */
export function hasAlignedAuthPass(authResults: string | undefined, fromAddress: string): boolean {
  if (!authResults) return false;
  const fromDomain = fromAddress.split("@")[1]?.toLowerCase();
  if (!fromDomain) return false;
  for (const entry of parseAuthResults(authResults)) {
    if (entry.result !== "pass") continue;
    if (entry.method === "dmarc") {
      const hf = entry.props["header.from"];
      if (hf && PLAIN_DOMAIN_RE.test(hf) && hf.toLowerCase() === fromDomain) return true;
    } else if (entry.method === "dkim") {
      const signing = entry.props["header.d"] ?? entry.props["header.i"];
      if (!signing) continue;
      const signer = signing.toLowerCase().replace(/^.*@/, "");
      if (PLAIN_DOMAIN_RE.test(signer) && (fromDomain === signer || fromDomain.endsWith("." + signer))) return true;
    }
  }
  return false;
}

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

  // Unfold first (RFC 5322 §2.2.3: a line starting with SP/TAB is a
  // continuation of the previous one), THEN split into logical header
  // lines. Two prior versions of this function tried to capture a folded
  // value directly with a single regex — first with a lookahead that
  // included a bare `$` (matched at every line boundary, truncating at the
  // first physical line regardless of real folding), then with a
  // continuation-matching regex whose `.` still implicitly excludes a bare
  // `\r` with no `\n` and has no fallback when the actual line endings in
  // a message don't match the `\r?\n` assumption — both are the same
  // mistake in different clothes: hand-rolling fold detection with a
  // single regex instead of unfolding the whole block first, which makes
  // the line-ending assumption exactly once instead of embedding it in a
  // capture pattern that silently truncates when a byte sequence doesn't
  // match it.
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, " ");
  const lines = unfolded.split(/\r?\n/);

  for (const line of lines) {
    const m = /^Authentication-Results:[ \t]*(.*)$/i.exec(line);
    if (!m) continue;
    const value = m[1].trim();

    // A header is present but we can't find even an authserv-id in it:
    // treat as unparseable rather than silently skipping it as if it
    // weren't there (which would read as "no header" and pass by default,
    // the opposite of what a mangled-looking real header should do).
    const authservMatch = /^([^;]+);/.exec(value);
    if (!authservMatch) return `UNPARSEABLE:${value}`;

    const authservId = authservMatch[1].trim().toLowerCase();
    if (authservId.includes(trustedAuthservId.toLowerCase())) return value; // first match = topmost = ours
  }
  return undefined;
}

export class ImapSmtpTransport implements Transport {
  private smtp: Transporter;
  /** Set by the fetchNew() call confirmProcessed()'s advances are relative to; single-threaded within one tick. */
  private pendingUidvalidity: number | null = null;
  /** One short line per swept folder from the last fetchNew(); surfaced in the tick result. */
  sweepLog: string[] = [];
  /** True when the last fetchNew() left INBOX messages for the next tick. */
  behind = false;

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
    return normalizeCursorRow(rows[0]);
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
    this.sweepLog = [];
    this.behind = false;
    const results: InboundMail[] = [];
    try {
      const lock = await imap.getMailboxLock("INBOX");
      try {
        const status = imap.mailbox as { uidValidity: bigint; uidNext?: number };
        const uidvalidity = Number(status.uidValidity);
        this.pendingUidvalidity = uidvalidity;
        let { uidvalidity: storedUidvalidity, lastUid } = await this.getCursor("INBOX");

        // A database that has never seen this mailbox starts from now. There is
        // nothing earlier it could act on, and reading a whole personal inbox
        // would take longer than a tick is allowed to run.
        if (storedUidvalidity === null && lastUid === 0 && status.uidNext) {
          await this.saveCursor(STARTED_KEY, 0, Date.now());
          await this.saveCursor("INBOX", uidvalidity, status.uidNext - 1);
          return results;
        }

        // A UIDVALIDITY change invalidates every stored UID (6, mail_cursor):
        // reset and rely on Message-ID dedupe (already unique in `messages`)
        // rather than UID range, for this one resync.
        if (storedUidvalidity !== null && storedUidvalidity !== uidvalidity) {
          lastUid = 0;
        }

        // The third argument is what makes the range UIDs. Without it IMAP reads
        // it as sequence numbers, and only the newest message ever came back.
        const range = lastUid > 0 ? `${lastUid + 1}:*` : "1:*";
        const uids: number[] = [];
        for await (const message of imap.fetch(range, { uid: true }, { uid: true })) {
          if (message.uid > lastUid) uids.push(message.uid); // "n:*" can include the boundary itself
        }
        uids.sort((a, b) => a - b);

        // Small chunks, oldest first, so that stopping on time still leaves a gap-free run the cursor can advance over.
        const batch = uids.slice(0, INBOX_BATCH);
        const stopAt = Date.now() + FETCH_BUDGET_MS;
        for (let i = 0; i < batch.length && (i === 0 || Date.now() < stopAt); i += 5) {
          for await (const message of imap.fetch(batch.slice(i, i + 5), { source: { maxLength: SOURCE_MAX_BYTES }, uid: true }, { uid: true })) {
            results.push(await this.parseSource(message.source!, message.uid, message.uid));
          }
        }
        // confirmProcessed() moves the cursor up to each UID in turn, so they must be handled oldest first.
        results.sort((a, b) => (a.cursorToken as number) - (b.cursorToken as number));
        this.behind = results.length < uids.length;

        // The cursor is NOT advanced here. Advancing it now (before the
        // caller has durably stored any of these messages) would mean a
        // crash between this return and that write silently loses whatever
        // wasn't yet persisted — the next poll would never see it again,
        // since it'd start past these UIDs. confirmProcessed() advances it
        // instead, one durably-stored message at a time.
      } finally {
        lock.release();
      }

      // Safety sweep: the UID cursor only ever looks forward, so a message
      // Gmail never surfaced past the cursor (filed as spam, or delivered
      // with a UID the cursor had already passed) would be lost forever.
      // Re-read the last couple of days and recover anything the database has
      // never seen. Best-effort: a sweep failure must never break the poll.
      const seen = new Set(results.map((r) => r.messageId));
      const startedAt = (await this.getCursor(STARTED_KEY)).lastUid; // 0 for a database older than this marker
      // While a backlog is being worked through, pull out of it first what cannot wait: the agent's own threads,
      // and anything from a person who may send STOP.
      const urgent = this.behind ? await this.commandSenders() : [];
      for (const [folder, subjectFilter] of [
        ["INBOX", this.behind ? { or: [{ subject: "[INV-" }, ...urgent.map((from) => ({ from }))] } : undefined],
        [this.cfg.spamFolder ?? DEFAULT_SPAM_FOLDER, "[INV-"],
        [DEFAULT_ALL_MAIL_FOLDER, "[INV-"], // archived by a filter, or anywhere else the mailbox put it
      ] as const) {
        const budget = SWEEP_MAX - results.filter((r) => r.recoveredFrom).length;
        if (budget <= 0) break;
        for (const mail of await this.sweepFolder(imap, folder, seen, subjectFilter, budget, startedAt)) {
          seen.add(mail.messageId);
          results.push(mail);
        }
      }
    } finally {
      await imap.logout();
    }
    return results;
  }

  private async parseSource(source: Buffer, uid: number, cursorToken: unknown, recoveredFrom?: string): Promise<InboundMail> {
    const raw = source.toString("utf8");
    const parsed = await simpleParser(source);
    const headers = Object.fromEntries(
      [...parsed.headers.entries()].map(([k, v]) => [k.toLowerCase(), typeof v === "string" ? v : JSON.stringify(v)]),
    );
    const trustedAuthResults = extractTrustedAuthenticationResults(raw, this.cfg.trustedAuthservId ?? DEFAULT_TRUSTED_AUTHSERV_ID);
    if (trustedAuthResults !== undefined) headers["authentication-results"] = trustedAuthResults;
    else delete headers["authentication-results"]; // never pass through an untrusted/forged copy

    return {
      messageId: parsed.messageId ?? `<no-message-id-${uid}@unknown>`,
      inReplyTo: Array.isArray(parsed.inReplyTo) ? parsed.inReplyTo[0] : parsed.inReplyTo,
      references: Array.isArray(parsed.references) ? parsed.references.join(" ") : parsed.references,
      from: parsed.from?.value[0]?.address ?? "",
      to: Array.isArray(parsed.to) ? (parsed.to[0]?.value[0]?.address ?? "") : (parsed.to?.value[0]?.address ?? ""),
      subject: parsed.subject ?? "",
      bodyText: parsed.text ?? "",
      headers,
      attachments: (parsed.attachments ?? []).map((a) => ({ filename: a.filename ?? "unnamed", contentType: a.contentType })),
      cursorToken,
      ...(recoveredFrom ? { recoveredFrom } : {}),
    };
  }

  private async isVerifiedReply(mail: InboundMail): Promise<boolean> {
    if (!hasAlignedAuthPass(mail.headers["authentication-results"], mail.from)) return false;
    const refs = `${mail.inReplyTo ?? ""} ${mail.references ?? ""}`.match(/<[^<>\s]+>/g) ?? [];
    if (refs.length === 0) return false;
    const rows = await this.client(
      `SELECT 1 FROM messages WHERE direction = 'outbound' AND message_id_header = ANY($1::text[]) LIMIT 1`,
      [refs],
    );
    return rows.length > 0;
  }

  /** The people whose STOP the agent obeys: the uploaders, and the managers of runs still open. */
  private async commandSenders(): Promise<string[]> {
    const rows = await this.client(
      // Managers of open runs first, then the most recent, so history can never push a live manager's STOP out.
      `SELECT lower(i.manager_email) AS email FROM invitations i JOIN runs r ON r.run_id = i.run_id
        WHERE r.status <> 'HALTED' GROUP BY lower(i.manager_email)
        ORDER BY bool_or(r.status = 'ACTIVE') DESC, max(r.created_at) DESC LIMIT 50`,
    );
    return [...new Set([...(this.cfg.commandFrom ?? []), ...rows.map((r) => String(r.email))])].filter(Boolean);
  }

  /**
   * Re-reads the last SWEEP_DAYS of one folder and returns the messages whose
   * Message-ID is in neither `alreadyFetched` (this poll) nor the messages
   * table. Recovered mail carries no cursorToken, so it never moves the UID
   * cursor. Any error is swallowed: this is a safety net, not the main path.
   */
  private async sweepFolder(
    imap: ImapFlow,
    folder: string,
    alreadyFetched: Set<string>,
    subjectFilter: string | Record<string, unknown> | undefined,
    budget: number,
    startedAt = 0,
  ): Promise<InboundMail[]> {
    const out: InboundMail[] = [];
    let lock: Awaited<ReturnType<ImapFlow["getMailboxLock"]>>;
    try {
      lock = await imap.getMailboxLock(folder);
    } catch {
      this.sweepLog.push(`${folder}: unavailable`);
      return out; // folder missing under this locale/label setup
    }
    let listed = 0;
    let candidateCount = 0;
    let unseenCount = 0;
    let rejected = 0;
    let failure = "";
    try {
      const query: Record<string, unknown> = { since: new Date(Math.max(Date.now() - SWEEP_DAYS * 86_400_000, startedAt)) };
      if (typeof subjectFilter === "string") query.subject = subjectFilter;
      else if (subjectFilter) Object.assign(query, subjectFilter);
      const uids = await imap.search(query, { uid: true });
      listed = Array.isArray(uids) ? uids.length : 0;
      if (!Array.isArray(uids) || uids.length === 0) return out;

      const candidates: { uid: number; messageId: string }[] = [];
      for await (const m of imap.fetch(uids, { envelope: true, internalDate: true, uid: true }, { uid: true })) {
        // IMAP "since" is a whole day, so mail from earlier on the starting day is dropped here.
        if (m.internalDate && new Date(m.internalDate).getTime() < startedAt) continue;
        const id = m.envelope?.messageId;
        if (id && !alreadyFetched.has(id)) candidates.push({ uid: m.uid, messageId: id });
      }
      candidateCount = candidates.length;
      if (candidates.length === 0) return out;

      const known = new Set(
        (await this.client(
          // An inbound message stored but never finished counts as unseen, so the pipeline gets another go at it.
          `SELECT message_id_header FROM messages WHERE message_id_header = ANY($1::text[])
             AND NOT (direction = 'inbound' AND processed_at IS NULL AND attempts <= 3)`,
          [candidates.map((c) => c.messageId)],
        )).map(
          (r) => r.message_id_header as string,
        ),
      );
      const unseen = candidates.filter((c) => !known.has(c.messageId)).slice(0, budget);
      unseenCount = unseen.length;
      if (unseen.length === 0) return out;

      for await (const m of imap.fetch(unseen.map((u) => u.uid), { source: { maxLength: SOURCE_MAX_BYTES }, uid: true }, { uid: true })) {
        const mail = await this.parseSource(m.source!, m.uid, undefined, folder);
        // INBOX mail is as trusted here as on the normal path. Anything Gmail
        // filed as spam is where spoofed mail lives, and recovered mail feeds
        // the same handlers (STOP, manager replies, thread matching), so it
        // must prove itself first: an aligned auth pass AND a reply to a
        // Message-ID we really sent.
        if (folder !== "INBOX" && !(await this.isVerifiedReply(mail))) {
          rejected++;
          continue;
        }
        out.push(mail);
      }
    } catch (err) {
      failure = ` error=${String((err as Error)?.message ?? err).slice(0, 60)}`;
    } finally {
      lock.release();
      this.sweepLog.push(`${folder}: listed=${listed} notFetched=${candidateCount} unseen=${unseenCount} rejected=${rejected} recovered=${out.length}${failure}`);
    }
    return out;
  }

  async confirmProcessed(token: unknown): Promise<void> {
    if (typeof token !== "number" || this.pendingUidvalidity === null) return;
    const { uidvalidity, lastUid } = await this.getCursor("INBOX");
    // After a UIDVALIDITY change the stored UID belongs to the old numbering and must not outrank the new one.
    if (token > lastUid || uidvalidity !== this.pendingUidvalidity) {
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
