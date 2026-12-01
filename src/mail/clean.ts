// MIME -> clean_text (PRD 8.1 step 5). Quoted text, signatures and
// attachments never contribute a fee, approval or instruction (8.1).

const MAX_LENGTH = 4000;

function stripHtml(html: string): string {
  let s = html;
  s = s.replace(/<!--[\s\S]*?-->/g, "");
  s = s.replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, "");
  // Hidden elements and white-on-white / display:none text.
  s = s.replace(/<[^>]+style="[^"]*(display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0)[^"]*"[^>]*>[\s\S]*?<\/[^>]+>/gi, "");
  s = s.replace(/<[^>]+style="[^"]*color\s*:\s*#?(fff|ffffff|white)[^"]*"[^>]*>[\s\S]*?<\/[^>]+>/gi, "");
  // Tracking pixels: 1x1 images contribute nothing textual anyway once tags are stripped.
  s = s.replace(/<img[^>]*>/gi, "");
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<\/p>/gi, "\n\n");
  s = s.replace(/<[^>]+>/g, "");
  s = s.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  return s;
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

const ZERO_WIDTH_OR_TAG = /[​-‏﻿⁠0-F]/gu;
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
