import * as XLSX from "xlsx";
import { matchSheetName, resolveHeader } from "./schema.js";
import { canonicalizeHeader, isBlankCell } from "./text.js";

export interface SheetTable {
  /** canonical header name -> raw cell value, one object per data row, plus the 1-based row number as it appears in the file (for issue reporting). */
  rows: { fileRow: number; cells: Record<string, unknown> }[];
  headers: string[]; // canonical, in column order
  duplicateHeaders: string[];
  structuralIssues: string[]; // best-effort V04 flags, human-readable
  hasUncachedFormula: boolean;
  hasErrorCell: boolean;
}

export interface ParsedWorkbook {
  ok: true;
  sheetNames: string[];
  macroDetected: boolean;
  creators: SheetTable | null;
  invitations: SheetTable | null;
}

export type WorkbookReadResult = ParsedWorkbook | { ok: false; reason: string };

function extractSheet(sheet: XLSX.WorkSheet): SheetTable {
  const ref = sheet["!ref"];
  const structuralIssues: string[] = [];
  let hasUncachedFormula = false;
  let hasErrorCell = false;

  if (!ref) {
    return { rows: [], headers: [], duplicateHeaders: [], structuralIssues, hasUncachedFormula, hasErrorCell };
  }

  const range = XLSX.utils.decode_range(ref);
  const hiddenRows = new Set<number>();
  const hiddenCols = new Set<number>();
  for (const [idx, r] of Object.entries(sheet["!rows"] ?? {})) {
    if ((r as { hidden?: boolean })?.hidden) hiddenRows.add(Number(idx));
  }
  for (const [idx, c] of Object.entries(sheet["!cols"] ?? {})) {
    if ((c as { hidden?: boolean })?.hidden) hiddenCols.add(Number(idx));
  }

  // Read raw rows as arrays, skipping fully-blank rows (T0).
  const aoa: unknown[][] = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: null });

  // Scan every cell in range for error values / uncached formulas (V01) and
  // merged/hidden data (V04, best-effort).
  for (let R = range.s.r; R <= range.e.r; R++) {
    for (let C = range.s.c; C <= range.e.c; C++) {
      const addr = XLSX.utils.encode_cell({ r: R, c: C });
      const cell = sheet[addr] as XLSX.CellObject | undefined;
      if (!cell) continue;
      if (cell.t === "e") hasErrorCell = true;
      if (cell.f !== undefined && cell.v === undefined) hasUncachedFormula = true;
      if ((hiddenRows.has(R) || hiddenCols.has(C)) && cell.v !== undefined && cell.v !== null && cell.v !== "") {
        structuralIssues.push(`hidden row/column ${addr} holds data`);
      }
    }
  }
  for (const merge of sheet["!merges"] ?? []) {
    if (merge.s.r !== merge.e.r || merge.s.c !== merge.e.c) {
      structuralIssues.push(`merged cells at ${XLSX.utils.encode_range(merge)}`);
    }
  }

  let headerRowIdx = aoa.findIndex((row) => row.some((c) => c !== null && String(c).trim() !== ""));
  if (headerRowIdx === -1) {
    return { rows: [], headers: [], duplicateHeaders: [], structuralIssues, hasUncachedFormula, hasErrorCell };
  }

  const rawHeaders = (aoa[headerRowIdx] ?? []).map((c) => (c === null ? "" : String(c)));
  const headers = rawHeaders.map((h) => resolveHeader(h));
  const seen = new Set<string>();
  const duplicateHeaders: string[] = [];
  for (const h of headers) {
    if (h === "") continue;
    if (seen.has(h)) duplicateHeaders.push(h);
    seen.add(h);
  }

  const rows: { fileRow: number; cells: Record<string, unknown> }[] = [];
  for (let i = headerRowIdx + 1; i < aoa.length; i++) {
    const raw = aoa[i] ?? [];
    const isBlankRow = raw.every((c) => isBlankCell(c));
    if (isBlankRow) continue;
    // Repeated header row: every non-blank cell matches the header text (T0).
    const isRepeatedHeader = raw.every((c, idx) => {
      const norm = c === null ? "" : canonicalizeHeader(String(c));
      return norm === "" || norm === canonicalizeHeader(rawHeaders[idx] ?? "");
    });
    if (isRepeatedHeader) continue;

    const cells: Record<string, unknown> = {};
    headers.forEach((h, idx) => {
      if (h === "") return;
      if (!(h in cells)) cells[h] = raw[idx] ?? null;
    });
    rows.push({ fileRow: i + 1, cells });
  }

  return { rows, headers: headers.filter(Boolean), duplicateHeaders, structuralIssues, hasUncachedFormula, hasErrorCell };
}

export function readWorkbook(buffer: Buffer): WorkbookReadResult {
  let wb: XLSX.WorkBook;
  try {
    wb = XLSX.read(buffer, { type: "buffer", cellDates: true, bookVBA: true });
  } catch (err) {
    return { ok: false, reason: `unreadable: ${(err as Error).message}` };
  }

  if (!wb.SheetNames || wb.SheetNames.length === 0) {
    return { ok: false, reason: "empty workbook" };
  }

  const macroDetected = Boolean((wb as unknown as { vbaraw?: unknown }).vbaraw);

  let creators: SheetTable | null = null;
  let invitations: SheetTable | null = null;
  for (const name of wb.SheetNames) {
    const sheet = wb.Sheets[name];
    if (matchSheetName(name, "creators")) creators = extractSheet(sheet);
    else if (matchSheetName(name, "invitations")) invitations = extractSheet(sheet);
  }

  return { ok: true, sheetNames: wb.SheetNames, macroDetected, creators, invitations };
}
