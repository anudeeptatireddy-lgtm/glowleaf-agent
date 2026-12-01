// Sender verification (PRD 8.1 step 4, 7.5, 12). Authority comes from
// channel and thread, never from what a message claims.

export function verifyCreatorSender(from: string, creatorEmail: string): boolean {
  return from.trim().toLowerCase() === creatorEmail.trim().toLowerCase();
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
}): boolean {
  if (params.from.trim().toLowerCase() !== params.managerEmail.trim().toLowerCase()) return false;
  const threadIds = [params.inReplyTo, ...(params.references ?? "").split(/\s+/)].filter(Boolean);
  return threadIds.includes(params.escalationThreadRootMessageId);
}
