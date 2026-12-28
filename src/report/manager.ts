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
  "The creator has not agreed a fee yet, so PROCEED has nothing to lock. This stays open: reply DECLINE_EXTRA to restate the offer, DROP to close, or HANDLE to take over.";

/** Sent when PROCEED cannot answer a creator who wants to change or leave a confirmed deal (7.6). */
export const CONFIRMED_CHANGE_TEXT =
  "This deal is already confirmed and the creator wants to change or leave it, so PROCEED would not answer them. This stays open: reply DECLINE_EXTRA to say the confirmed terms stand, DROP to cancel the deal, or HANDLE to take over.";

export const COMMAND_HELP_TEXT =
  "To act on this escalation, reply in this thread with one of these on the first line: PROCEED, DECLINE_EXTRA, DROP or HANDLE.";
