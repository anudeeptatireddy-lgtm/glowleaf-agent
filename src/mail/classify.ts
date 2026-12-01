// Classify the source (PRD 8.1 step 2). Only human mail drives deal logic.

export type SourceKind = "human" | "auto" | "bounce";

export interface ClassifyInput {
  headers: Record<string, string>; // lower-cased keys
  from: string;
  subject: string;
  contentType?: string;
}

const OOO_SUBJECT_RE = /\b(out of office|automatic reply|auto-?reply|vacation (responder|reply))\b/i;
const BOUNCE_ADDRESS_RE = /^(mailer-daemon|postmaster)@/i;

export function classifySource(input: ClassifyInput): SourceKind {
  const headers = input.headers;
  if (
    (input.contentType ?? "").toLowerCase().includes("multipart/report") ||
    BOUNCE_ADDRESS_RE.test(input.from)
  ) {
    return "bounce";
  }
  if (headers["auto-submitted"] && headers["auto-submitted"].toLowerCase() !== "no") return "auto";
  if (headers["x-autoreply"] || headers["x-autorespond"]) return "auto";
  if ((headers["precedence"] ?? "").toLowerCase() === "bulk") return "auto";
  if (OOO_SUBJECT_RE.test(input.subject)) return "auto";
  return "human";
}
