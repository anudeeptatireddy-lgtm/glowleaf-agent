// M3 Summary (PRD section 10). The body is exactly these lines, one per
// invitation, in file order, nothing else.

export type PublicStatus = "CONFIRMED" | "DECLINED" | "NO_RESPONSE" | "ESCALATED";

export interface SummaryLine {
  inviteId: string;
  status: PublicStatus;
  fee: number | null; // non-null only for CONFIRMED
}

/** The exact line pattern from section 10 (illustrated there with "INV-xxx" ids). */
export const SUMMARY_LINE_RE = /^.+ \| (CONFIRMED|DECLINED|NO_RESPONSE|ESCALATED) \| (\d+|-)$/;

export function renderSummaryLine(line: SummaryLine): string {
  if (line.status === "CONFIRMED" && (line.fee === null || !Number.isInteger(line.fee))) {
    throw new Error(`a CONFIRMED summary line must carry an integer fee: ${line.inviteId}`);
  }
  if (line.status !== "CONFIRMED" && line.fee !== null) {
    throw new Error(`only CONFIRMED summary lines may carry a fee: ${line.inviteId}`);
  }
  return `${line.inviteId} | ${line.status} | ${line.fee === null ? "-" : line.fee}`;
}

export function renderSummaryBody(lines: SummaryLine[]): string {
  return lines.map(renderSummaryLine).join("\n");
}

export function renderUpdateBody(changedLines: SummaryLine[]): string {
  return renderSummaryBody(changedLines);
}
