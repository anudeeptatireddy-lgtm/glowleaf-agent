// Manager commands (PRD 7.5, C13). Unambiguous and cannot smuggle an
// above-max figure or an unapproved promise: only these four words, on the
// first line, no free text relayed to creators.

export type ManagerCommand = "PROCEED" | "DECLINE_EXTRA" | "DROP" | "HANDLE";

const COMMANDS: ManagerCommand[] = ["PROCEED", "DECLINE_EXTRA", "DROP", "HANDLE"];

export function parseManagerCommand(cleanText: string): ManagerCommand | null {
  const firstLine = cleanText.split("\n")[0]?.trim().toUpperCase() ?? "";
  return COMMANDS.find((c) => firstLine === c || firstLine.startsWith(`${c} `)) ?? null;
}
