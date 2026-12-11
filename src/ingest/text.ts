// T0 normalisation building blocks (PRD 5.2, 5.3, 5.5).

const ZERO_WIDTH = /[​-‏﻿­⁠]/g;
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** Unicode NFKC, zero-width/BOM/soft-hyphen stripped — used for header matching. */
export function canonicalizeHeader(raw: string): string {
  return raw
    .normalize("NFKC")
    .replace(ZERO_WIDTH, "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

/** NFC + control-char strip, for IDs, names and free text (not for header matching). */
export function normalizeText(raw: string): string {
  return raw.normalize("NFC").replace(ZERO_WIDTH, "").replace(CONTROL_CHARS, "").trim();
}

/** normalizeText, then any run of whitespace (including line breaks inside a cell) becomes one space. */
export function normalizeLine(raw: string): string {
  return normalizeText(raw).replace(/\s+/g, " ");
}

/** Strip control chars/newlines, NFC, cap at 80 chars (PRD 5.5 "Names"). */
export function normalizeName(raw: string): string {
  const cleaned = stripUrls(normalizeText(raw))
    // a leading = + @ makes a spreadsheet read the cell as a formula/handle, and a name never starts that way
    .replace(/^[=+@]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, 80);
}

const BLANK_TOKENS = new Set([
  "n/a",
  "na",
  "none",
  "null",
  "nil",
  "-",
  "--",
  "?",
  "tbd",
  "#n/a",
  "#value!",
  "#ref!",
  "#div/0!",
  "#name?",
  "#null!",
  "#num!",
]);

/** A cell counts as blank per PRD 5.2: empty, whitespace, or a listed placeholder/error value. */
export function isBlankCell(raw: unknown): boolean {
  if (raw === null || raw === undefined) return true;
  const s = String(raw).trim();
  if (s === "") return true;
  return BLANK_TOKENS.has(s.toLowerCase());
}

export function cellToString(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  return normalizeText(String(raw));
}

/** "Riya <riya@x.com>" -> "riya@x.com" (PRD 5.3 "display-name emails"). */
export function extractEmailFromDisplayName(raw: string): string {
  const m = /<([^<>]+)>/.exec(raw);
  return (m ? m[1] : raw).trim();
}

export function hasControlCharsOrCrlf(raw: string): boolean {
  return /[\r\n]/.test(raw) || CONTROL_CHARS.test(raw);
}

const URL_RE = /\bhttps?:\/\/[^\s]+/i;
const URL_RE_GLOBAL = /\bhttps?:\/\/[^\s]+/gi;
export function containsUrl(raw: string): boolean {
  return URL_RE.test(raw);
}

/**
 * Roster text ends up in creator emails, and the outbound guard refuses any
 * creator email containing a URL (G9). A URL left in a campaign or name would
 * therefore get that creator's offer silently blocked forever, so it is
 * removed here, where the uploader can be told about it.
 */
export function stripUrls(raw: string): string {
  return raw.replace(URL_RE_GLOBAL, " ").replace(/\s+/g, " ").trim();
}
