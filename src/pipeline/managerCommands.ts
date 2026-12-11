// Manager commands (PRD 7.5, C13). Unambiguous and cannot smuggle an
// above-max figure or an unapproved promise: only these four words, on the
// first line, no free text relayed to creators.

export type ManagerCommand = "PROCEED" | "DECLINE_EXTRA" | "DROP" | "HANDLE";

const COMMANDS: ManagerCommand[] = ["PROCEED", "DECLINE_EXTRA", "DROP", "HANDLE"];

export function parseManagerCommand(cleanText: string): ManagerCommand | null {
  const firstLine = cleanText.split("\n")[0]?.trim().toUpperCase() ?? "";
  // The command word, then end of line, whitespace or light punctuation ("Proceed." / "DROP, thanks"):
  // a manager typing the right word should not be bounced to the help text over a full stop.
  return COMMANDS.find((c) => firstLine === c || firstLine.startsWith(`${c} `) || new RegExp(`^${c}[.!,;:]`).test(firstLine)) ?? null;
}
