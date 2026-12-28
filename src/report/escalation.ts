// M2 Escalation (PRD section 10 + Appendix B). Plain text, manager-only —
// this is the one place standard_fee and max_fee may appear in writing.

export interface EscalationBodyParams {
  urgent: boolean;
  name: string;
  creatorId: string;
  niche: string;
  creatorEmail: string;
  campaign: string;
  deliverables: string;
  deadline: string;
  standardFee: number;
  maxFee: number;
  position: number; // the fee currently on the table
  positionSentAt: string; // e.g. "15 Dec 2026, 3:00 pm"
  reasonInWords: string;
  creatorWords: string; // first 300 characters, verbatim
  alreadyTold: "nothing" | "a holding note" | "the offer restated";
  pendingFee: number | null; // for the PROCEED line
  topicLabel: string;
}

/**
 * The creator's words go into the manager brief verbatim, but as ONE line: a
 * newline in a creator's reply must not be able to forge extra lines in the
 * brief (such as a fake command menu), and control or bidi-override characters
 * have no business in an email the manager reads.
 */
export function quoteCreatorWords(raw: string): string {
  return raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1F\x7F\u200B-\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    // Cut by character, not code unit: half an emoji is refused by the database.
    .split(/(?:)/u)
    .slice(0, 300)
    .join("");
}

export function renderEscalationBody(p: EscalationBodyParams): string {
  const lines: string[] = [];
  if (p.urgent) {
    lines.push("URGENT: legal or safety matter. Please read first.", "");
  }
  lines.push(`Creator: ${p.name} (${p.creatorId}), ${p.niche}, ${p.creatorEmail}`);
  lines.push(`Campaign: ${p.campaign} | ${p.deliverables} | post by ${p.deadline}`);
  lines.push(`Terms on file: standard ₹${p.standardFee}, approved max ₹${p.maxFee}`);
  lines.push(`On the table: ₹${p.position} (sent ${p.positionSentAt})`);
  lines.push("");
  lines.push(`Why you are being asked: ${p.reasonInWords}`);
  lines.push(`Their words: "${quoteCreatorWords(p.creatorWords)}"`);
  lines.push(`Already told the creator: ${p.alreadyTold}`);
  lines.push("");
  lines.push("Reply in this thread with one command on the first line:");
  lines.push(
    `  PROCEED       lock ₹${p.pendingFee ?? "(none pending)"} and tell them the team will follow up on ${p.topicLabel}`,
  );
  lines.push(`  DECLINE_EXTRA tell them ${p.topicLabel} is not possible; the offer stands`);
  lines.push("  DROP          close this invitation as declined");
  lines.push("  HANDLE        you take over; the agent stops writing to this creator");
  lines.push("");
  lines.push("If you do nothing: nothing is sent, and the summary shows ESCALATED.");
  return lines.join("\n");
}

export function escalationSubject(inviteId: string, isReply: boolean): string {
  const base = `ESCALATION [${inviteId}]`;
  return isReply ? `Re: ${base}` : base;
}
