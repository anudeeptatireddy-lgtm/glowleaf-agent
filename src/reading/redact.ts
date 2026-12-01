// Redaction before any text reaches an LLM provider (PRD 8.4: "emails,
// phone numbers and handles are redacted; only the creator's own words are
// sent"). Tokens are stable within one call so the model can still refer to
// "the email you gave" without ever seeing it.

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const PHONE_RE = /(?:\+?\d{1,3}[-.\s]?)?(?:\d[-.\s]?){9,12}\d/g;
const HANDLE_RE = /@[A-Za-z0-9_]{2,30}\b/g;

export function redactForModel(cleanText: string): string {
  let i = 0;
  let out = cleanText.replace(EMAIL_RE, () => `[EMAIL_${++i}]`);
  let j = 0;
  out = out.replace(HANDLE_RE, () => `[HANDLE_${++j}]`);
  let k = 0;
  out = out.replace(PHONE_RE, (m) => (m.replace(/\D/g, "").length >= 7 ? `[PHONE_${++k}]` : m));
  return out;
}
