// MIME -> clean_text (PRD 8.1 step 5). Quoted text, signatures and
// attachments never contribute a fee, approval or instruction (8.1).

import * as cheerio from "cheerio";

const MAX_LENGTH = 4000;

const WHITE_RE = /^\s*#?(fff|ffffff|white|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\))\s*$/i;

/** A real parser, not regex: handles nesting, quote style and malformed
 * markup correctly, which a regex-based hidden-element stripper cannot — a
 * crafted nested or oddly-quoted hidden element is exactly how hidden-text
 * prompt injection (12) would bypass a naive stripper. */
function stripHtml(html: string): string {
  const $ = cheerio.load(html, { xml: false });

  // Class/id selectors defined by a <style> block as display:none (common
  // hidden-text injection pattern: style the hider once, reuse the class) —
  // read BEFORE removing <style> elements, or there's nothing left to read.
  const hiddenSelectors: string[] = [];
  $("style").each((_i, el) => {
    const css = $(el).text();
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const [, selectorList, body] = m;
      if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(body)) {
        for (const sel of selectorList.split(",")) {
          const trimmed = sel.trim();
          if (/^[.#][\w-]+$/.test(trimmed)) hiddenSelectors.push(trimmed);
        }
      }
    }
  });
  if (hiddenSelectors.length > 0) $(hiddenSelectors.join(", ")).remove();

  $("script, style, head, template, noscript").remove();
  $("img").remove(); // tracking pixels

  // Inline-styled hidden/invisible elements, parsed per-declaration rather
  // than matched as a style-attribute substring.
  $("[style]").each((_i, el) => {
    const style = ($(el).attr("style") ?? "").toLowerCase();
    const declarations = Object.fromEntries(
      style.split(";").map((d) => d.split(":").map((p) => p.trim())).filter((p) => p.length === 2),
    );
    const hidden =
      declarations["display"] === "none" ||
      declarations["visibility"] === "hidden" ||
      declarations["opacity"] === "0" ||
      /^0(\.0*)?(px)?$/.test(declarations["font-size"] ?? "") ||
      (declarations["color"] && WHITE_RE.test(declarations["color"]) && !declarations["background-color"]);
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
  let s = raw.normalize("NFC").replace(ZERO_WIDTH_OR_TAG, "").replace(CONTROL_CHARS, "");
  s = stripQuotedReplies(s);
  s = stripSignature(s);
  s = s.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return s.slice(0, MAX_LENGTH);
}
