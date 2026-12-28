// M5 operator alert, M6 halt confirmation, M7 command help (PRD section 10,
// Appendix B). These never carry creator content beyond plain facts.

export function operatorAlertSubject(kind: string): string {
  return `Glowleaf agent alert: ${kind}`;
}

export function renderOperatorAlertBody(params: {
  whatFailed: string;
  since: string;
  affectedRunsAndInvitations: string[];
  whatAgentIsDoing: string;
}): string {
  return [
    `What failed: ${params.whatFailed}`,
    `Since: ${params.since}`,
    `Affected: ${params.affectedRunsAndInvitations.join(", ") || "none"}`,
    `What the agent is doing: ${params.whatAgentIsDoing}`,
  ].join("\n");
}

export const HALT_SUBJECT = "Run halted";
export function renderHaltBody(haltedBy: string, at: string): string {
  return `All sending is frozen, confirmed as of ${at}, following a STOP from ${haltedBy}.`;
}

/** Sent when a manager replies PROCEED and no fee has been agreed yet (7.5). */
export const NOTHING_TO_LOCK_TEXT =
  "The creator has not agreed a fee yet, so PROCEED has nothing to lock. This stays open: reply DECLINE_EXTRA, DROP or HANDLE, or send PROCEED again once they accept.";

export const COMMAND_HELP_TEXT =
  "To act on this escalation, reply in this thread with one of these on the first line: PROCEED, DECLINE_EXTRA, DROP or HANDLE.";
