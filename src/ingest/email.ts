import { normalizeText, extractEmailFromDisplayName } from "./text.js";

export type EmailParseResult = { ok: true; email: string } | { ok: false; reason: string };

const NOREPLY_RE = /^no-?reply/i;

/** PRD 5.5/V07: a single, well-formed address; "Riya <riya@x.com>" unwraps first. */
export function parseSingleEmail(raw: unknown, opts: { rejectNoreply?: boolean } = {}): EmailParseResult {
  if (typeof raw !== "string") return { ok: false, reason: "not an email" };

  let s = normalizeText(raw);
  if (s === "") return { ok: false, reason: "blank" };
  // Cleaning, not rejecting: "mailto:" prefixes, spaces around the @, wrapping quotes/brackets and trailing punctuation
  // are typing noise, not a different address.
  s = s.replace(/^mailto:/i, "").replace(/\s*@\s*/g, "@");
  if (/\s/.test(s)) {
    s = extractEmailFromDisplayName(s);
    if (/\s/.test(s)) {
      // "Riya Sharma riya@x.com": exactly one token holds an @, so that is the address; two means we cannot tell which.
      const withAt = s.split(/\s+/).filter((t) => t.includes("@"));
      if (withAt.length !== 1) return { ok: false, reason: withAt.length > 1 ? "several addresses in one cell" : "contains spaces" };
      s = withAt[0];
    }
  }
  s = s.replace(/^[\s"'<(\[]+/, "").replace(/[\s"'>)\]\.,;:]+$/, "");

  const addressTokens = s.split(/[,;]/).map((t) => t.trim()).filter(Boolean);
  if (addressTokens.length > 1 && addressTokens.filter((t) => t.includes("@")).length > 1) {
    return { ok: false, reason: "several addresses in one cell" };
  }

  if (s.length > 254) return { ok: false, reason: "over 254 characters" };
  if (/\.\./.test(s)) return { ok: false, reason: "consecutive dots" };

  const atCount = (s.match(/@/g) ?? []).length;
  if (atCount === 0) return { ok: false, reason: "a phone number or name, not an email" };
  if (atCount > 1) return { ok: false, reason: "double @" };

  const [local, domain] = s.split("@");
  if (!local || !domain) return { ok: false, reason: "malformed address" };
  if (!domain.includes(".")) return { ok: false, reason: "no domain or TLD" };

  const tld = domain.split(".").pop() ?? "";
  if (!/^[a-zA-Z]{2,}$/.test(tld)) return { ok: false, reason: "no domain or TLD" };

  if (opts.rejectNoreply && NOREPLY_RE.test(local)) {
    return { ok: false, reason: "a noreply-style address" };
  }

  return { ok: true, email: s.toLowerCase() };
}

export function normalizeEmail(raw: string): string {
  return normalizeText(raw).toLowerCase();
}

const ROLE_MAILBOX_RE = /^(info|support|admin|sales|contact|hello|team|office|hr|help)@/i;
export function isRoleMailbox(email: string): boolean {
  return ROLE_MAILBOX_RE.test(email);
}
