import { normalizeText } from "./text.js";

export interface YMD {
  year: number;
  month: number; // 1-12
  day: number;
}

export type DateParseResult = { ok: true; ymd: YMD } | { ok: false; reason: string };

const MONTHS: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

function isValidYmd(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1 || y < 1000) return false;
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return d <= daysInMonth;
}

/** Excel's epoch is 1899-12-30 (accounting for the historical 1900 leap-year bug). */
export function excelSerialToYmd(serial: number): YMD {
  const ms = Math.round((serial - 25569) * 86400 * 1000);
  const d = new Date(ms);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function parseNumericDate(s: string): DateParseResult {
  const m = /^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{4}|\d{2})$/.exec(s);
  if (!m) return { ok: false, reason: "unparseable" };
  const a = Number(m[1]);
  const b = Number(m[2]);
  const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);

  const dmyValid = isValidYmd(year, b, a); // day=a, month=b
  const mdyValid = isValidYmd(year, a, b); // month=a, day=b

  if (dmyValid && mdyValid && a !== b) {
    return { ok: false, reason: "ambiguous: day and month are both 12 or less and differ" };
  }
  if (dmyValid) return { ok: true, ymd: { year, month: b, day: a } };
  if (mdyValid) return { ok: true, ymd: { year, month: a, day: b } };
  return { ok: false, reason: "unparseable" };
}

function parseNamedMonthDate(s: string): DateParseResult {
  const fullYear = (y: string) => (y.length === 2 ? 2000 + Number(y) : Number(y));
  let m = /^(\d{1,2})(?:st|nd|rd|th)?(?:\s+of)?[\s\-/.]+([a-zA-Z]+)\.?,?[\s\-/.']*(\d{4}|\d{2})$/.exec(s);
  if (m) {
    const day = Number(m[1]);
    const month = MONTHS[m[2].toLowerCase()];
    const year = fullYear(m[3]);
    if (month && isValidYmd(year, month, day)) return { ok: true, ymd: { year, month, day } };
    return { ok: false, reason: "unparseable" };
  }
  m = /^([a-zA-Z]+)\.?[\s\-/.]+(\d{1,2})(?:st|nd|rd|th)?[\s,\-/.']+(\d{4}|\d{2})$/.exec(s);
  if (m) {
    const month = MONTHS[m[1].toLowerCase()];
    const day = Number(m[2]);
    const year = fullYear(m[3]);
    if (month && isValidYmd(year, month, day)) return { ok: true, ymd: { year, month, day } };
    return { ok: false, reason: "unparseable" };
  }
  return { ok: false, reason: "unparseable" };
}

/** PRD 5.5 "Date": real date cell / Excel serial, ISO, named month, or numeric d/m/y. */
export function parseDeadlineCell(raw: unknown): DateParseResult {
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return { ok: false, reason: "unparseable" };
    return { ok: true, ymd: { year: raw.getUTCFullYear(), month: raw.getUTCMonth() + 1, day: raw.getUTCDate() } };
  }
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return { ok: false, reason: "unparseable" };
    return { ok: true, ymd: excelSerialToYmd(raw) };
  }
  if (typeof raw !== "string") return { ok: false, reason: "unparseable" };

  // Cleaning: a time of day after the date ("2026-12-15 00:00:00", "...T00:00:00Z") is noise; the date is what counts.
  const s = normalizeText(raw).replace(/^(\d{4}[-/.]\d{1,2}[-/.]\d{1,2})[T\s]\d.*$/i, "$1");
  if (s === "") return { ok: false, reason: "blank" };

  const iso = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s);
  if (iso) {
    const year = Number(iso[1]);
    const month = Number(iso[2]);
    const day = Number(iso[3]);
    if (isValidYmd(year, month, day)) return { ok: true, ymd: { year, month, day } };
    return { ok: false, reason: "unparseable" };
  }

  if (/[a-zA-Z]/.test(s)) return parseNamedMonthDate(s);
  return parseNumericDate(s);
}

function toComparable(ymd: YMD): number {
  return Date.UTC(ymd.year, ymd.month - 1, ymd.day);
}

export function daysBetween(a: YMD, b: YMD): number {
  return Math.round((toComparable(b) - toComparable(a)) / 86_400_000);
}

export function todayIST(now: Date): YMD {
  const istMs = now.getTime() + 5.5 * 3_600_000;
  const d = new Date(istMs);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

export function ymdToIso(ymd: YMD): string {
  return `${String(ymd.year).padStart(4, "0")}-${String(ymd.month).padStart(2, "0")}-${String(ymd.day).padStart(2, "0")}`;
}
