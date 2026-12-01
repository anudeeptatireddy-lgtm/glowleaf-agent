import type { Issue, Note } from "./types.js";

/** M1 Validation report body (PRD section 10). */
export function renderValidationReport(issues: Issue[], notes: Note[]): string {
  const lines: string[] = [];
  lines.push("No creator has been emailed.");
  lines.push("");
  lines.push("Sheet | Row | Column | Value | Problem | Suggested fix");
  for (const i of issues.slice(0, 50)) {
    lines.push(
      [i.sheet, i.row ?? "-", i.column ?? "-", i.value ?? "-", `${i.code}: ${i.problem}`, i.fix].join(" | "),
    );
  }
  if (issues.length > 50) {
    lines.push(`... and ${issues.length - 50} more issue(s).`);
  }

  if (notes.length > 0) {
    lines.push("");
    lines.push("Notes (did not block the upload):");
    for (const n of notes) {
      lines.push(`- ${n.sheet}${n.row ? ` row ${n.row}` : ""}${n.column ? ` (${n.column})` : ""}: ${n.text}`);
    }
  }

  return lines.join("\n");
}
