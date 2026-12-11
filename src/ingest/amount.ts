import { normalizeText } from "./text.js";

export type FeeParseResult = { ok: true; value: number } | { ok: false; reason: string };

/**
 * Roster fee grammar (PRD 5.5 / V09): a clean integer rupee amount only.
 * Shorthand (`10k`, `1.5L`), words, ranges, `+GST`, foreign currency,
 * percent, dates, booleans and paise are all rejected here — this is
 * stricter than the inbound-reply amount grammar in section 8.3, which
 * accepts shorthand and is implemented separately for M2.
 */
export function parseRosterFee(raw: unknown): FeeParseResult {
  if (typeof raw === "boolean") return { ok: false, reason: "boolean, not a fee" };

  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return { ok: false, reason: "not a finite number" };
    if (!Number.isInteger(raw)) return { ok: false, reason: "has a fractional (paise) component" };
    if (raw <= 0) return { ok: false, reason: "zero or negative" };
    return { ok: true, value: raw };
  }

  if (typeof raw !== "string") return { ok: false, reason: "not a recognisable fee" };

  // NFKC so full-width digits and the like read as plain digits.
  let s = normalizeText(raw.normalize("NFKC"));
  if (s === "") return { ok: false, reason: "blank" };
  if (/%$/.test(s)) return { ok: false, reason: "a percentage, not a fee" };
  if (/-/.test(s) && !/\/-$/.test(s)) return { ok: false, reason: "looks like a range or negative amount" };

  // Cleaning: currency words/symbols in front or behind, "only", a trailing "/-" or "." are decoration, not part of the amount.
  for (let i = 0; i < 4; i++) {
    const before = s;
    s = s.replace(/^(₹|rs\.?|inr|rupees?)\s*/i, "").replace(/\s*(\/-|\/|only|rupees?|rs\.?|inr|₹|\.)$/i, "").trim();
    if (s === before) break;
  }

  // "10k", "1.5L", "2 lakh": the unit is unambiguous in this roster, so it is expanded rather than rejected.
  let multiplier = 1;
  // Commas count only as thousands separators here, so a European "1,5L" is refused rather than read as 15 lakh.
  const unit = /^((?:\d{1,3}(?:,\d{2,3})+|\d+)(?:\.\d+)?)\s*(k|thousand|l|lac|lacs|lakh|lakhs)$/i.exec(s);
  if (unit) {
    multiplier = /^k|thousand/i.test(unit[2]) ? 1000 : 100000;
    s = unit[1];
  }

  if (/[a-zA-Z]/.test(s)) {
    return { ok: false, reason: "contains letters (words or a tax suffix)" };
  }
  // "8 000": a space only counts as a thousands separator when every group after the first is exactly three digits.
  if (/^\d{1,3}(\s\d{3})+$/.test(s)) s = s.replace(/\s/g, "");

  const noCommas = s.replace(/,/g, "");
  const decMatch = /^(\d+)(\.(\d+))?$/.exec(noCommas);
  if (!decMatch) return { ok: false, reason: "not a clean integer rupee amount" };
  if (multiplier === 1 && decMatch[3] !== undefined && decMatch[3] !== "00") {
    return { ok: false, reason: "has a fractional (paise) component" };
  }

  if (multiplier !== 1) {
    const scaled = Number(noCommas) * multiplier;
    if (!Number.isFinite(scaled) || Math.abs(scaled - Math.round(scaled)) > 1e-6) return { ok: false, reason: "not a clean integer rupee amount" };
    const value = Math.round(scaled);
    if (value <= 0) return { ok: false, reason: "zero or negative" };
    return { ok: true, value };
  }

  const value = Number.parseInt(decMatch[1], 10);
  if (!Number.isFinite(value) || value <= 0) return { ok: false, reason: "zero or negative" };
  return { ok: true, value };
}
