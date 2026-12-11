// Inbound-reply amount grammar (PRD 8.3). Deliberately separate from
// src/ingest/amount.ts, which parses the much stricter roster fee grammar
// (5.5) and rejects shorthand that this module must accept.

export type AmountFlag =
  | "foreign_currency"
  | "ambiguous_separator"
  | "assumed_thousands"
  | "per_item"
  | "per_month"
  | "plus_tax";

export type AmountCandidate =
  | { id: number; kind: "absolute"; value: number; rawText: string; context: string; flags: AmountFlag[] }
  | { id: number; kind: "relative_add"; delta: number; rawText: string; context: string; flags: AmountFlag[] }
  | { id: number; kind: "relative_pct"; pct: number; rawText: string; context: string; flags: AmountFlag[] };

const UNIT_MULTIPLIERS: [RegExp, number][] = [
  [/^(cr|crore)$/i, 10_000_000],
  [/^(l|lac|lakh)$/i, 100_000],
  [/^(k|thousand|hazaar)$/i, 1_000],
];

const ENGLISH_WORDS: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70,
  eighty: 80, ninety: 90, hundred: 100, thousand: 1_000, lakh: 100_000, crore: 10_000_000,
};

const HINDI_WORDS: Record<string, number> = {
  ek: 1, do: 2, teen: 3, char: 4, paanch: 5, chhe: 6, saat: 7, aath: 8, nau: 9, dus: 10,
  gyarah: 11, barah: 12, terah: 13, chaudah: 14, pandrah: 15, solah: 16, satrah: 17, atharah: 18,
  unnis: 19, bees: 20, sau: 100, hazaar: 1_000,
};

// "reel(s)" is the deliverable in this business ("11000 for a reel"), so it only
// marks a count when it directly follows the number ("200 reels").
// An audience size ("50k followers", "followers: 50k") is not a fee. The word has
// to be attached to THIS number — directly after it, or introducing it — not merely
// somewhere nearby, or "I have 50k followers, my fee is 9000" loses the 9000 too.
const FOLLOWER_AFTER = /^\s*\+?\s*(followers?|views?|likes?|subscribers?|reach)\b/i;
// A word that labels an audience number right before it. The singular "like"/"view" is deliberately NOT
// here on its own: "more like 15000", "something like 12k" and "in my view 9000" are fee talk, and
// treating them as "15000 likes" threw the creator's counter-offer away. The singular only counts with "count".
const FOLLOWER_BEFORE =
  /\b(?:followers|subscribers|views|likes|reach|(?:follower|subscriber|view|like)\s+(?:count|base))\s*(?:count|base)?\s*(?:is|are|of|at|:|=|-)?\s*$/i;
const COUNT_OF_REELS = /^\s*(reels?|posts?|videos?)\b/i;
const CURRENCY_PREFIX = /^(₹|rs\.?|inr)\b/i;
const FOREIGN_SYMBOLS = /[$€£]|(\busd\b|\beur\b|\bgbp\b)/i;

function contextAround(text: string, start: number, end: number): string {
  const from = Math.max(0, start - 20);
  const to = Math.min(text.length, end + 20);
  return text.slice(from, to);
}

function looksLikePhoneOrDate(text: string, start: number, end: number): boolean {
  const window = text.slice(Math.max(0, start - 5), Math.min(text.length, end + 5));
  if (/\+?\d{10,}/.test(window.replace(/[\s-]/g, ""))) return true;
  if (/\d{1,2}[/.\-]\d{1,2}[/.\-]\d{2,4}/.test(window)) return true;
  if (/\d{1,2}:\d{2}/.test(window)) return true;
  return false;
}

function digitsToNumber(raw: string): { value: number; ambiguousSeparator: boolean } {
  const cleaned = raw.replace(/[₹]/gi, "").replace(/\b(rs\.?|inr)\b/gi, "").trim();
  // "10.000" or "12,5": a separator used the wrong way for the grouping it's in.
  const ambiguousSeparator = /^\d{1,3}\.\d{3}$/.test(cleaned) || /^\d+,\d{1,2}$/.test(cleaned);
  const noCommas = cleaned.replace(/,/g, "");
  const value = Math.round(Number.parseFloat(noCommas));
  return { value, ambiguousSeparator };
}

/** "1.5k" -> 1500, "1.2L" -> 120000, "2 lakh" -> 200000. */
function parseNumberWithUnit(numPart: string, unitPart: string): number | null {
  const unit = UNIT_MULTIPLIERS.find(([re]) => re.test(unitPart));
  if (!unit) return null;
  const n = Number.parseFloat(numPart);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * unit[1]);
}

function tokenizeWords(text: string): string[] {
  return text.toLowerCase().split(/[\s,]+/).filter(Boolean);
}

/** English/Hindi number words up to the thousands (8.3). */
function parseNumberWords(text: string): { value: number; span: string } | null {
  const tokens = tokenizeWords(text);
  for (let start = 0; start < tokens.length; start++) {
    let total = 0;
    let matched = 0;
    let i = start;
    let current = 0;
    while (i < tokens.length) {
      const tok = tokens[i].replace(/,$/, "");
      const en = ENGLISH_WORDS[tok];
      const hi = HINDI_WORDS[tok];
      const val = en !== undefined ? en : hi;
      if (val === undefined) break;
      if (val === 100 || val === 1_000 || val === 100_000 || val === 10_000_000) {
        current = (current === 0 ? 1 : current) * val;
        if (val >= 1_000) {
          total += current;
          current = 0;
        }
      } else {
        current += val;
      }
      matched++;
      i++;
    }
    // A bare small number word ("do" = 2 in Hindi, "one", "ten") is almost
    // always ordinary prose ("I can't do this one"), not a fee: only a word
    // number that reaches the hundreds is a plausible fee. Keep scanning.
    if (matched > 0 && total + current >= 100) {
      return { value: total + current, span: tokens.slice(start, start + matched).join(" ") };
    }
    if (matched > 1) start += matched - 1;
  }
  return null;
}

/**
 * Phone numbers and calendar dates are digits, not fees: a signature line like
 * "+91 98765 43210 | 2026-12-05" must not turn a plain "Yes" into several
 * competing amounts. Matches are blanked with spaces (same length) so every
 * index and context window computed afterwards is unchanged.
 */
const NON_FEE_DIGITS: RegExp[] = [
  /\+\d{1,3}[\s.-]?\(?\d{2,5}\)?(?:[\s.-]?\d{2,6}){1,3}/g, // +91 98765 43210, +1 (415) 555-0100
  /\b[6-9]\d{9}\b/g, // a bare 10-digit Indian mobile number
  /\b\d{4}-\d{2}-\d{2}\b/g, // 2026-12-05
  /\b\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b/g, // 05/12/2026, 5-12-26
  /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}\b/gi, // Dec 5, 2026
  /\b\d{1,2}(?:st|nd|rd|th)?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?,?\s+\d{4}\b/gi, // 5 Dec 2026
];

function blankNonFeeDigits(text: string): string {
  let out = text;
  for (const re of NON_FEE_DIGITS) out = out.replace(re, (m) => " ".repeat(m.length));
  return out;
}

export function parseAmountCandidates(rawCleanText: string): AmountCandidate[] {
  const cleanText = blankNonFeeDigits(rawCleanText);
  const candidates: AmountCandidate[] = [];
  let nextId = 1;

  // Relative asks: "20% more", "2k more", "add 1k", "500 higher".
  const relPctRe = /(\d+(?:\.\d+)?)\s*%\s*(more|extra|higher|higher than that|on top)/gi;
  for (const m of cleanText.matchAll(relPctRe)) {
    candidates.push({
      id: nextId++,
      kind: "relative_pct",
      pct: Number.parseFloat(m[1]),
      rawText: m[0],
      context: contextAround(cleanText, m.index ?? 0, (m.index ?? 0) + m[0].length),
      flags: [],
    });
  }
  const relAddRe =
    /(?:add\s+)?(₹|rs\.?|inr)?\s*(\d+(?:[.,]\d+)?\s*(?:k|l|lac|lakh|cr|crore)?)\s*(more|extra|higher|on top)/gi;
  for (const m of cleanText.matchAll(relAddRe)) {
    const unitMatch = /(\d+(?:[.,]\d+)?)\s*(k|l|lac|lakh|cr|crore)?/i.exec(m[2]);
    if (!unitMatch) continue;
    const value = unitMatch[2] ? parseNumberWithUnit(unitMatch[1], unitMatch[2]) : Math.round(Number.parseFloat(unitMatch[1]));
    if (value === null || !Number.isFinite(value)) continue;
    candidates.push({
      id: nextId++,
      kind: "relative_add",
      delta: value,
      rawText: m[0],
      context: contextAround(cleanText, m.index ?? 0, (m.index ?? 0) + m[0].length),
      flags: [],
    });
  }

  // Absolute numerals, with optional currency prefix, grouping, units, /-.
  const absRe =
    // The "rs"/"inr" prefix and the k/l/lac/cr unit must stand as their own words: otherwise the "rs" that ends
    // "followers" reads as a currency prefix, and the "l" of "5000 likes" / "2 lovely reels" reads as lakh.
    /((?<![A-Za-z])(?:rs\.?|inr)|[₹$€£])?\s?(\d[\d,]*(?:\.\d+)?)\s*((?:k|K|thousand|hazaar|l|L|lac|lakh|cr|crore)(?=s?(?![A-Za-z])))?s?\s*(\/-)?/g;
  for (const m of cleanText.matchAll(absRe)) {
    const [full, prefix, numPart, unitPart] = m;
    if (!numPart || /^0+$/.test(numPart.replace(/[.,]/g, ""))) continue;
    const start = m.index ?? 0;
    const end = start + full.length;
    if (looksLikePhoneOrDate(cleanText, start, end)) continue;
    const nearbyWindow = cleanText.slice(Math.max(0, start - 20), Math.min(cleanText.length, end + 20));
    if (
      FOLLOWER_AFTER.test(cleanText.slice(end)) ||
      FOLLOWER_BEFORE.test(cleanText.slice(Math.max(0, start - 30), start)) ||
      COUNT_OF_REELS.test(cleanText.slice(end))
    ) continue;
    if (/^\s*%/.test(cleanText.slice(end, end + 3))) continue; // a percentage: "20% more" is read as a relative ask above, never as ₹20

    const flags: AmountFlag[] = [];
    let value: number;
    if (unitPart) {
      const v = parseNumberWithUnit(numPart.replace(/,/g, ""), unitPart);
      if (v === null) continue;
      value = v;
    } else {
      const { value: v, ambiguousSeparator } = digitsToNumber(numPart);
      if (!Number.isFinite(v)) continue;
      value = v;
      if (ambiguousSeparator) flags.push("ambiguous_separator");
      if (v < 1000 && !prefix) flags.push("assumed_thousands");
    }

    if (!prefix && FOREIGN_SYMBOLS.test(cleanText.slice(Math.max(0, start - 3), end + 3))) {
      flags.push("foreign_currency");
    } else if (prefix && /[$€£]/.test(prefix)) {
      flags.push("foreign_currency");
    }
    if (/\bper\s+(item|post|reel|story|video)\b/i.test(nearbyWindow)) flags.push("per_item");
    if (/\bper\s+month\b|\bmonthly\b/i.test(nearbyWindow)) flags.push("per_month");
    if (/\bplus\s+(gst|tax)\b|\+\s*gst/i.test(nearbyWindow)) flags.push("plus_tax");

    candidates.push({
      id: nextId++,
      kind: "absolute",
      value,
      rawText: full.trim(),
      context: contextAround(cleanText, start, end),
      flags,
    });
  }

  // Number words (only when no numeral candidates already cover this text,
  // to avoid double-counting "10000 (ten thousand)"-style repeats).
  if (candidates.length === 0) {
    const words = parseNumberWords(cleanText);
    if (words && words.value > 0) {
      candidates.push({
        id: nextId++,
        kind: "absolute",
        value: words.value,
        rawText: words.span,
        context: words.span,
        flags: [],
      });
    }
  }

  return candidates;
}

/** Resolves a relative candidate against the offer currently on the table. */
export function resolveRelative(candidate: AmountCandidate, offerOnTable: number): number | null {
  if (candidate.kind === "absolute") return candidate.value;
  if (candidate.kind === "relative_add") return offerOnTable + candidate.delta;
  if (candidate.kind === "relative_pct") return Math.round(offerOnTable * (1 + candidate.pct / 100));
  return null;
}
