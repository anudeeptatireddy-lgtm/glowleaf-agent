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

  let s = normalizeText(raw);
  if (s === "") return { ok: false, reason: "blank" };
  if (/%$/.test(s)) return { ok: false, reason: "a percentage, not a fee" };
  if (/-/.test(s) && !/\/-$/.test(s)) return { ok: false, reason: "looks like a range or negative amount" };

  const prefixMatch = /^(₹|rs\.?|inr)\s*/i.exec(s);
  if (prefixMatch) s = s.slice(prefixMatch[0].length).trim();

  if (/\/-$/.test(s)) s = s.slice(0, -2);

  if (/[a-zA-Z]/.test(s)) {
    return { ok: false, reason: "contains letters (shorthand unit, words, or a tax suffix)" };
  }

  const noCommas = s.replace(/,/g, "");
  const decMatch = /^(\d+)(\.(\d+))?$/.exec(noCommas);
  if (!decMatch) return { ok: false, reason: "not a clean integer rupee amount" };
  if (decMatch[3] !== undefined && decMatch[3] !== "00") {
    return { ok: false, reason: "has a fractional (paise) component" };
  }

  const value = Number.parseInt(decMatch[1], 10);
  if (!Number.isFinite(value) || value <= 0) return { ok: false, reason: "zero or negative" };
  return { ok: true, value };
}
