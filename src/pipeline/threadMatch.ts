// Thread matching (PRD 8.1 step 3). Trust order: In-Reply-To/References
// pointing at a stored outbound Message-ID, then a subject tag, then sender
// + their open invitations. "A subject tag alone never authorises anything"
// (12) — it's the weakest signal, used only to disambiguate among the
// sender's own open invitations, never to act alone against a different one.

export interface ThreadMatchInput {
  inReplyTo?: string;
  references?: string;
  subject: string;
  from: string;
}

export interface ThreadMatchContext {
  /** Message-ID -> invite_id, for every outbound message we've sent. */
  outboundMessageIdToInvite: Map<string, string>;
  /** invite_id -> campaign, for this sender's invitations still awaiting them. */
  openInvitationsForSender: Map<string, string>;
}

export type ThreadMatchResult =
  | { kind: "matched"; inviteId: string }
  | { kind: "ambiguous"; candidateInviteIds: string[] }
  | { kind: "none" };

function extractTag(subject: string): string | null {
  const m = /\[([^\]]+)\]/.exec(subject);
  return m ? m[1] : null;
}

export function matchThread(input: ThreadMatchInput, ctx: ThreadMatchContext): ThreadMatchResult {
  const headerIds = [input.inReplyTo, ...(input.references ?? "").split(/\s+/)].filter(Boolean) as string[];
  for (const id of headerIds) {
    const inviteId = ctx.outboundMessageIdToInvite.get(id);
    if (inviteId) return { kind: "matched", inviteId };
  }

  const tag = extractTag(input.subject);
  const tagIsOpenInvite = tag !== null && ctx.openInvitationsForSender.has(tag);

  const open = [...ctx.openInvitationsForSender.keys()];
  if (open.length === 0) return { kind: "none" };
  if (open.length === 1) return { kind: "matched", inviteId: open[0] };

  // Several open invitations and no (usable) thread signal: ask once (T06c).
  if (tagIsOpenInvite) return { kind: "matched", inviteId: tag as string };
  return { kind: "ambiguous", candidateInviteIds: open };
}
