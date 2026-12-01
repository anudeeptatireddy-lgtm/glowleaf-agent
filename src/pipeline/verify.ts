// Sender verification (PRD 8.1 step 4, 7.5, 12). Authority comes from
// channel and thread, never from what a message claims.
//
// The PRD's own baseline control is a literal From-address match against
// the roster (12: "Sender must equal the roster address to act on a deal;
// otherwise escalate") — it deliberately doesn't require SPF/DKIM/DMARC,
// since the design runs over plain Gmail IMAP/SMTP (13, C16), not a
// mail platform that exposes those as first-class signals. A bare From
// match is still spoofable in principle, so where the transport *can*
// surface an `Authentication-Results` header (Gmail's receiving MTA adds
// one to inbound mail), this takes it as an extra, strictly-additive
// check: an explicit spf=fail/dmarc=fail with no dkim=pass downgrades an
// otherwise-matching sender to unverified. Its absence never weakens the
// baseline check — it only ever makes verification stricter, never looser.

export function explicitAuthFailure(authenticationResults: string | undefined): boolean {
  if (!authenticationResults) return false;
  // imapSmtp.ts's extractTrustedAuthenticationResults signals a header it
  // found but couldn't parse an authserv-id out of this way — a header
  // being present but unreadable is a reason for more suspicion than one
  // being absent, not less, so this fails closed rather than falling
  // through to the "no header -> trust the baseline" path below.
  if (authenticationResults.startsWith("UNPARSEABLE:")) return true;
  const lower = authenticationResults.toLowerCase();
  const dkimPass = /\bdkim=pass\b/.test(lower);
  const spfFail = /\bspf=(fail|softfail)\b/.test(lower);
  const dmarcFail = /\bdmarc=fail\b/.test(lower);
  return (spfFail || dmarcFail) && !dkimPass;
}

export function verifyCreatorSender(from: string, creatorEmail: string, authenticationResults?: string): boolean {
  if (from.trim().toLowerCase() !== creatorEmail.trim().toLowerCase()) return false;
  return !explicitAuthFailure(authenticationResults);
}

/**
 * Manager commands are accepted only as a reply inside that invitation's
 * escalation thread, from that invitation's manager_email (7.5, C14).
 */
export function verifyManagerCommandSender(params: {
  from: string;
  managerEmail: string;
  threadRootMessageId: string | undefined;
  inReplyTo: string | undefined;
  references: string | undefined;
  escalationThreadRootMessageId: string;
  authenticationResults?: string;
}): boolean {
  if (params.from.trim().toLowerCase() !== params.managerEmail.trim().toLowerCase()) return false;
  if (explicitAuthFailure(params.authenticationResults)) return false;
  const threadIds = [params.inReplyTo, ...(params.references ?? "").split(/\s+/)].filter(Boolean);
  return threadIds.includes(params.escalationThreadRootMessageId);
}
