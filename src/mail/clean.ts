// MIME -> clean_text (PRD 8.1 step 5). Quoted text, signatures and
// attachments never contribute a fee, approval or instruction (8.1).

import * as cheerio from "cheerio";
import juice from "juice";

const MAX_LENGTH = 4000;

function parseColorToRgb(raw: string): [number, number, number] | null {
  const v = raw.trim().toLowerCase();
  if (v === "white") return [255, 255, 255];
  let m = /^#([0-9a-f]{3})$/.exec(v);
  if (m) {
    const [r, g, b] = m[1];
    return [parseInt(r + r, 16), parseInt(g + g, 16), parseInt(b + b, 16)];
  }
  m = /^#([0-9a-f]{6})$/.exec(v);
  if (m) {
    const n = m[1];
    return [parseInt(n.slice(0, 2), 16), parseInt(n.slice(2, 4), 16), parseInt(n.slice(4, 6), 16)];
  }
  m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(v);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
  return null;
}

/** Near-white (not just literally #fff) is hidden-on-white-background text, a common injection trick. */
function isNearWhite(raw: string): boolean {
  const rgb = parseColorToRgb(raw);
  return rgb !== null && rgb.every((c) => c >= 250);
}

function isZeroish(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  return /^0+(\.0+)?(px|%)?$/.test(raw.trim());
}

/**
 * A later `display: block` must not silently override an earlier
 * `display: none !important` in the same style attribute — real CSS
 * cascade order means !important always wins regardless of declaration
 * order, so parsing this as "last write wins" is exactly the kind of
 * bypass hidden-text injection would use (`style="display:none
 * !important; display:block"`).
 *
 * `!important` only counts as the marker when it's the last token of the
 * declaration's value, the way a real CSS parser requires — not merely
 * present anywhere in it. Treating `display:block !important garbage;
 * display:none` as an *important* "block" (because the substring
 * "!important" appears, trailing garbage and all) would let that bogus,
 * syntactically-invalid "show" declaration block the real, later "hide"
 * declaration from ever being recorded — exactly backwards. A browser
 * discards a malformed declaration like that entirely, so this does too.
 */
function parseDeclarations(style: string): Record<string, string> {
  const out: Record<string, string> = {};
  const important = new Set<string>();
  for (const decl of style.toLowerCase().split(";")) {
    const idx = decl.indexOf(":");
    if (idx === -1) continue;
    const prop = decl.slice(0, idx).trim();
    if (!prop) continue;
    const rawValue = decl.slice(idx + 1).trim();

    const importantMatch = /^(.*?)\s*!\s*important\s*$/.exec(rawValue);
    const hasImportantMarkerAnywhere = /!\s*important/.test(rawValue);
    if (hasImportantMarkerAnywhere && !importantMatch) continue; // malformed ("!important" not trailing) -> discard, like a real parser would

    const isImportant = importantMatch !== null;
    const value = (importantMatch ? importantMatch[1] : rawValue).trim();
    if (!value) continue;

    if (important.has(prop) && !isImportant) continue; // an important value already set for this property wins
    out[prop] = value;
    if (isImportant) important.add(prop);
  }
  return out;
}

/**
 * A real parser, not regex: handles nesting, quote style and malformed
 * markup correctly, which a regex-based hidden-element stripper cannot — a
 * crafted nested or oddly-quoted hidden element is exactly how hidden-text
 * prompt injection (12) would bypass a naive stripper.
 *
 * `juice` inlines every <style> rule onto the elements it actually matches,
 * using a real CSS selector engine — not just simple class/id selectors —
 * so a hiding rule behind a descendant, attribute or compound selector is
 * resolved the same way a mail client's renderer would resolve it, rather
 * than being silently missed.
 */
function stripHtml(html: string): string {
  // Fail closed, not open: if juice can't resolve the stylesheet, we can no
  // longer tell which elements a hiding rule meant to hide, so emitting the
  // raw markup's text anyway would be exactly the hidden-text bypass this
  // module exists to prevent. The caller (the pipeline's per-message
  // handling, 8.1 step 1 / 11.3) is expected to catch this, retry, and
  // escalate AGENT_ERROR after repeated failures — the same path already
  // designed for an unparseable message — rather than this module guessing.
  const inlined = juice(html);
  const $ = cheerio.load(inlined, { xml: false });
  $("script, style, head, template, noscript").remove();
  $("img").remove(); // tracking pixels

  $("[style]").each((_i, el) => {
    const declarations = parseDeclarations($(el).attr("style") ?? "");
    const hidden =
      declarations["display"] === "none" ||
      declarations["visibility"] === "hidden" ||
      isZeroish(declarations["opacity"]) ||
      isZeroish(declarations["font-size"]) ||
      (declarations["color"] !== undefined &&
        isNearWhite(declarations["color"]) &&
        !(declarations["background-color"] && !isNearWhite(declarations["background-color"])));
    if (hidden) $(el).remove();
  });
  $('[hidden], [aria-hidden="true"]').remove();

  $("br").replaceWith("\n");
  $("p, div, li, tr").each((_i, el) => {
    $(el).append("\n");
  });

  return $.root().text();
}

function stripQuotedReplies(text: string): string {
  const lines = text.split("\n");
  const kept: string[] = [];
  for (const line of lines) {
    if (/^\s*>/.test(line)) continue;
    if (/^On .+ wrote:\s*$/.test(line.trim())) break;
    if (/^-{2,}\s*Original Message\s*-{2,}/i.test(line.trim())) break;
    if (/^From:\s.+<.+@.+>\s*$/.test(line.trim()) && kept.length > 0) break; // Outlook header block
    if (/^Sent:\s/.test(line.trim())) break;
    kept.push(line);
  }
  return kept.join("\n");
}

function stripSignature(text: string): string {
  const markers = [/^--\s*$/, /^Thanks,?\s*$/i, /^Regards,?\s*$/i, /^Best,?\s*$/i, /^Sent from my iPhone\s*$/i];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (markers.some((m) => m.test(lines[i].trim())) && i < lines.length - 1 && i > 0) {
      return lines.slice(0, i).join("\n");
    }
  }
  return text;
}

// \uE0000-\uE007F (Unicode tag characters, used to smuggle invisible text)
// is OUTSIDE the BMP and needs a code-point escape -- plain \uE0000 is a
// 4-hex-digit \u escape followed by a literal "0", which turned this into
// a range from "0" to \uE007 and matched almost every character in the
// message, silently wiping out real text along with the invisible kind.
const ZERO_WIDTH_OR_TAG = /[\u200B-\u200F\uFEFF\u2060\u{E0000}-\u{E007F}]/gu;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export interface CleanInput {
  bodyText?: string;
  bodyHtml?: string;
}

export function cleanMessage(input: CleanInput): string {
  const raw = input.bodyHtml ? stripHtml(input.bodyHtml) : (input.bodyText ?? "");
  // Phones type a curly apostrophe; every word list downstream ("can't", "I'm in") is written with the plain one.
  let s = raw.normalize("NFC").replace(ZERO_WIDTH_OR_TAG, "").replace(CONTROL_CHARS, "").replace(/[\u2018\u2019\u02BC\u2032]/g, "'");
  s = stripQuotedReplies(s);
  s = stripSignature(s);
  s = s.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return s.slice(0, MAX_LENGTH);
}
