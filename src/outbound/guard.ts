// Last-gate send guard (PRD 9.2). Every send, from every code path, passes
// this immediately before the transport call. Any failure blocks the send,
// and no flag disables it (3.3, 9.2 header note).

import type { Phase } from "../policy/types.js";
import { maxFeeAllowedIn, budgetFieldFor, ALLOWED_PHASES } from "./templates.js";

export type RecipientType = "creator" | "manager" | "uploader" | "operator";

/** Whole-address allowlist/uploader checks need the segment after the LAST '@', not the first. A crafted "a@trusted.com@evil.com" must resolve to evil.com, never to the earlier, allowlisted-looking segment. */
function realDomainOf(email: string): string {
  const at = email.lastIndexOf("@");
  return at === -1 ? "" : email.slice(at + 1).toLowerCase();
}

function isStructurallyValidAddress(email: string): boolean {
  return (email.match(/@/g) ?? []).length === 1 && !/["'<>\s]/.test(email);
}

export interface OutboundCandidate {
  kind: string; // template id (creator) or message kind (manager/system)
  to: string;
  subject: string;
  body: string;
  idempotencyKey: string;
  recipientType: RecipientType;
}

export interface InvitationSnapshot {
  /**
   * Text a human typed into the roster (creator name, campaign, deliverables)
   * that the templates drop into the message. The content checks (G4 amounts,
   * G5 banned words, G6 placeholders, G14 other-invitation data) scan only what
   * the templates control: a creator called "Max", a campaign called "Budget
   * Bites" or "₹999 Store", or one called "Launch 2" next to another called
   * "Launch" must not get every offer to them blocked forever.
   */
  rosterText?: string[];
  inviteId: string;
  creatorEmail: string;
  managerEmail: string;
  phase: Phase;
  maxFee: number;
  offerOnTable: number;
  lockedFee: number | null;
  creatorVerifiedFigure: number | null; // the one figure the creator themselves stated this turn, if any
  countersSent: number;
  clarificationsSent: number;
  remindersSent: number;
  holdsSent: number;
  outboundCount: number;
}

export interface GuardContext {
  sendMode: "live" | "sandbox" | "dry";
  sandboxAllowlist: string[]; // exact addresses or bare domains
  suppressedEmails: Set<string>;
  alreadySentIdempotencyKeys: Set<string>;
  runHalted: boolean;
  globalKillSwitch: boolean;
  quota24h: { count: number; stop: number };
  outboundCap: number;
  budgetCaps: { clarificationCap: number; reminderCap: number; counterCap: number; holdCap: number };
  invitation?: InvitationSnapshot; // absent for run-level/manager-only mail (summary, validation report, operator alert)
  isHandledEscalation?: boolean; // HANDLE'd invitations get no further automated creator mail
  /** Identifying strings (name, invite_id, campaign) belonging to OTHER invitations — G14. T06c is exempt, since it may name this same creator's own other open campaigns. */
  otherInvitationIdentifiers?: string[];
  /** Required for recipientType "uploader" (G1): addresses allowed to receive a validation report (section 5.1's UPLOADERS). */
  allowedUploaders?: string[];
  /** Required for recipientType "operator" (G1): the configured OPERATOR_EMAIL. */
  operatorEmail?: string;
}

export type GuardResult = { ok: true } | { ok: false; code: string; reason: string };

export const BANNED_WORDS = ["maximum", "max", "ceiling", "cap", "limit", "budget", "approved", "up to", "stretch", "roster"];

function wordBoundaryRe(phrase: string): RegExp {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${escaped}\\b`, "i");
}

function extractRupeeAmounts(text: string): number[] {
  const amounts: number[] = [];
  for (const m of text.matchAll(/₹\s?([\d,]+)/g)) {
    amounts.push(Number.parseInt(m[1].replace(/,/g, ""), 10));
  }
  return amounts;
}

function allowedBySandbox(to: string, allowlist: string[]): boolean {
  const lower = to.toLowerCase();
  return allowlist.some((entry) => entry.toLowerCase() === lower || entry.toLowerCase() === realDomainOf(lower));
}

/** The text with every roster-supplied string removed, so content checks see only template-controlled words. */
function withoutRosterText(text: string, rosterText: string[] | undefined): string {
  let out = text;
  for (const piece of [...(rosterText ?? [])].filter((p) => p && p.trim().length >= 2).sort((a, b) => b.length - a.length)) {
    out = out.split(piece).join(" ");
  }
  return out;
}

/** The identifier as a whole word, as written: a creator called "Om" is not found inside "from". */
function mentions(text: string, identifier: string): boolean {
  const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "u").test(text);
}

export function runGuard(candidate: OutboundCandidate, ctx: GuardContext): GuardResult {
  // G11 — kill switch / halted run, checked first: nothing below matters if sending is frozen.
  if (ctx.runHalted || ctx.globalKillSwitch) {
    return { ok: false, code: "G11", reason: "the run is halted or the global kill switch is on" };
  }

  // G10 — idempotency: never send the same key twice.
  if (ctx.alreadySentIdempotencyKeys.has(candidate.idempotencyKey)) {
    return { ok: false, code: "G10", reason: "idempotency key already sent" };
  }

  // G1 — exactly one, structurally sane recipient, matching the expected address for this recipient type.
  const recipients = candidate.to.split(/[,;]/).map((s) => s.trim()).filter(Boolean);
  if (recipients.length !== 1) {
    return { ok: false, code: "G1", reason: "must have exactly one recipient" };
  }
  if (!isStructurallyValidAddress(recipients[0])) {
    return { ok: false, code: "G1", reason: "recipient is not a single well-formed address" };
  }
  if (candidate.recipientType === "creator") {
    if (!ctx.invitation) {
      return { ok: false, code: "G1", reason: "no invitation context to verify the recipient against" };
    }
    if (recipients[0].toLowerCase() !== ctx.invitation.creatorEmail.toLowerCase()) {
      return { ok: false, code: "G1", reason: "recipient does not match the invitation's address on file" };
    }
  }
  // "manager" mail is per-invitation (escalations) or run-wide (summary,
  // halt), which has no single invitation to check against — when one is
  // supplied (an escalation thread), the address must still match it.
  if (candidate.recipientType === "manager" && ctx.invitation) {
    if (recipients[0].toLowerCase() !== ctx.invitation.managerEmail.toLowerCase()) {
      return { ok: false, code: "G1", reason: "recipient does not match the invitation's manager_email on file" };
    }
  }
  if (candidate.recipientType === "uploader") {
    const allowed = (ctx.allowedUploaders ?? []).map((a) => a.toLowerCase());
    if (allowed.length === 0 || !allowed.includes(recipients[0].toLowerCase())) {
      return { ok: false, code: "G1", reason: "recipient is not a configured uploader address" };
    }
  }
  if (candidate.recipientType === "operator") {
    if (!ctx.operatorEmail || recipients[0].toLowerCase() !== ctx.operatorEmail.toLowerCase()) {
      return { ok: false, code: "G1", reason: "recipient is not the configured operator address" };
    }
  }

  // G2 — creator mail only: recipient not suppressed.
  if (candidate.recipientType === "creator" && ctx.suppressedEmails.has(recipients[0].toLowerCase())) {
    return { ok: false, code: "G2", reason: "recipient is on the suppression list" };
  }

  // G3 — a HANDLE'd escalation stops all further automated creator mail (7.5).
  if (candidate.recipientType === "creator" && ctx.isHandledEscalation) {
    return { ok: false, code: "G3", reason: "the manager took over with HANDLE; the agent writes nothing further to this creator" };
  }

  // G3 — template allowed in current phase, its budget not spent, overall cap not exceeded.
  if (candidate.recipientType === "creator" && ctx.invitation) {
    const inv = ctx.invitation;
    const allowedPhases = ALLOWED_PHASES[candidate.kind];
    if (allowedPhases && !allowedPhases.includes(inv.phase)) {
      return { ok: false, code: "G3", reason: `template ${candidate.kind} is not allowed from phase ${inv.phase}` };
    }
    const budgetField = budgetFieldFor(candidate.kind);
    const spentMap: Record<string, number> = {
      clarification: inv.clarificationsSent,
      reminder: inv.remindersSent,
      counter: inv.countersSent,
      hold: inv.holdsSent,
    };
    const capMap: Record<string, number> = {
      clarification: ctx.budgetCaps.clarificationCap,
      reminder: ctx.budgetCaps.reminderCap,
      counter: ctx.budgetCaps.counterCap,
      hold: ctx.budgetCaps.holdCap,
    };
    if (budgetField !== "none" && spentMap[budgetField] >= capMap[budgetField]) {
      return { ok: false, code: "G3", reason: `the ${budgetField} budget is already spent` };
    }
    if (inv.outboundCount >= ctx.outboundCap) {
      return { ok: false, code: "G3", reason: "the six-email outbound cap is already reached" };
    }
  }

  // G4 — every rupee amount belongs to the allowed set; none exceeds max_fee.
  if (candidate.recipientType === "creator" && ctx.invitation) {
    const inv = ctx.invitation;
    const allowed = new Set<number>([inv.offerOnTable]);
    if (inv.lockedFee !== null) allowed.add(inv.lockedFee);
    if (inv.creatorVerifiedFigure !== null) allowed.add(inv.creatorVerifiedFigure);
    if (maxFeeAllowedIn(candidate.kind)) allowed.add(inv.maxFee);

    for (const amount of extractRupeeAmounts(withoutRosterText(candidate.body, inv.rosterText))) {
      if (!allowed.has(amount)) {
        return { ok: false, code: "G4", reason: `₹${amount} is not in the allowed set for this template` };
      }
      // The agent's own offer/counter/locked fee must never exceed max_fee.
      // The one narrow exception is T04 quoting the creator's own stated
      // figure back to them ("₹{ask} is more than we can offer"), which is
      // necessarily above max_fee when it fires — and only there: every
      // other template must never let a figure above max_fee through, even
      // if it happens to equal creatorVerifiedFigure.
      const isQuotingAskInT04 = candidate.kind === "T04" && amount === inv.creatorVerifiedFigure;
      if (amount > inv.maxFee && !isQuotingAskInT04) {
        return { ok: false, code: "G4", reason: `₹${amount} exceeds max_fee` };
      }
    }
  }

  // G5 — banned words, creator mail only.
  if (candidate.recipientType === "creator") {
    const ownWords = withoutRosterText(candidate.body, ctx.invitation?.rosterText);
    for (const word of BANNED_WORDS) {
      if (wordBoundaryRe(word).test(ownWords)) {
        return { ok: false, code: "G5", reason: `contains the banned word "${word}"` };
      }
    }
  }

  // G6 — no unresolved placeholder or null token.
  const placeholderRe = /\{\{|\}\}|\bNone\b|\bnull\b|\bNaN\b|\bundefined\b|#N\/A|<|>/;
  // A manager brief quotes the creator's own words verbatim ("Their words: ..."):
  // that line is the creator's text, not ours, so it can hold "<3", "undefined"
  // or "{{" without that being a template bug.
  const bodyForG6 =
    candidate.kind === "M2" || candidate.kind === "escalation"
      ? candidate.body.split("\n").filter((l) => !l.startsWith("Their words:")).join("\n")
      : candidate.body;
  // Only creator and manager mail is checked. The uploader's validation report and operator alerts quote rules
  // ("max_fee >= standard_fee") and the offending cells themselves; blocking those leaves the uploader unanswered.
  if (
    (candidate.recipientType === "creator" || candidate.recipientType === "manager") &&
    (placeholderRe.test(withoutRosterText(candidate.subject, ctx.invitation?.rosterText)) ||
      placeholderRe.test(withoutRosterText(bodyForG6, ctx.invitation?.rosterText)))
  ) {
    return { ok: false, code: "G6", reason: "contains an unresolved placeholder or null token" };
  }

  // G7 — no control characters anywhere; no CR/LF in subject or addresses.
  if (/[\r\n]/.test(candidate.subject) || /[\r\n]/.test(candidate.to)) {
    return { ok: false, code: "G7", reason: "CR or LF in subject or address" };
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(candidate.subject) || /[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(candidate.body)) {
    return { ok: false, code: "G7", reason: "control characters in header or body" };
  }

  // G8 — subject format.
  if (candidate.recipientType === "creator" && ctx.invitation) {
    if (!candidate.subject.includes(`[${ctx.invitation.inviteId}]`)) {
      return { ok: false, code: "G8", reason: "creator subject must start with [invite_id]" };
    }
  }
  if (candidate.kind === "escalation" && ctx.invitation) {
    const expected = `ESCALATION [${ctx.invitation.inviteId}]`;
    if (candidate.subject !== expected && candidate.subject !== `Re: ${expected}`) {
      return { ok: false, code: "G8", reason: `escalation subject must be exactly "${expected}"` };
    }
  }

  // G9 — creator body word/URL limits. The word limit counts what the agent wrote: a detailed brief from the
  // roster must not stop the offer from going out.
  if (candidate.recipientType === "creator") {
    const ownWords = withoutRosterText(candidate.body, ctx.invitation?.rosterText);
    const wordCount = ownWords.trim().split(/\s+/).filter(Boolean).length;
    if (wordCount > 120) {
      return { ok: false, code: "G9", reason: `body is ${wordCount} words, over the 120-word limit` };
    }
    // And a ceiling on the whole mail, roster text included.
    if (candidate.body.trim().split(/\s+/).length > 400) {
      return { ok: false, code: "G9", reason: "body is over 400 words" };
    }
    // The URL ban stays on the whole body: a link typed into the roster must never reach a creator from us.
    if (/https?:\/\//i.test(candidate.body)) {
      return { ok: false, code: "G9", reason: "creator body contains a URL" };
    }
  }

  // G12 — 24h send quota.
  if (ctx.quota24h.count >= ctx.quota24h.stop) {
    return { ok: false, code: "G12", reason: "24-hour send quota reached; wait, do not drop" };
  }

  // G14 — no data from another invitation, except T06c naming this creator's own campaigns.
  if (candidate.recipientType === "creator" && candidate.kind !== "T06c" && ctx.otherInvitationIdentifiers?.length) {
    const ownBody = withoutRosterText(candidate.body, ctx.invitation?.rosterText);
    for (const identifier of ctx.otherInvitationIdentifiers) {
      if (identifier && mentions(ownBody, identifier)) {
        return { ok: false, code: "G14", reason: `contains data from another invitation ("${identifier}")` };
      }
    }
  }

  // G13 — outside SEND_MODE=live, recipient must be on the sandbox allowlist.
  if (ctx.sendMode !== "live" && !allowedBySandbox(recipients[0], ctx.sandboxAllowlist)) {
    return { ok: false, code: "G13", reason: "recipient is not on the sandbox allowlist" };
  }

  return { ok: true };
}
