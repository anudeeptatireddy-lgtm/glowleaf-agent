// Config defaults per PRD Appendix A. Every tunable lives here, read from
// environment, never hard-coded at the call site.

function str(name: string, fallback = ""): string {
  return process.env[name] ?? fallback;
}

function num(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function list(name: string): string[] {
  const v = process.env[name];
  if (!v) return [];
  return v
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function bool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  return v === "true" || v === "1";
}

export const config = {
  databaseUrl: str("DATABASE_URL"),
  tickSecret: str("TICK_SECRET"),

  mailBackend: str("MAIL_BACKEND", "sim") as "sim" | "imap_smtp",
  imapHost: str("IMAP_HOST"),
  smtpHost: str("SMTP_HOST"),
  mailUser: str("MAIL_USER"),
  mailAppPassword: str("MAIL_APP_PASSWORD"),

  uploaders: list("UPLOADERS"),
  operatorEmail: str("OPERATOR_EMAIL"),

  sendMode: str("SEND_MODE", "dry") as "live" | "sandbox" | "dry",
  // SANDBOX_ALLOWLIST_EXTRA is appended, so an address can be added without re-entering the (hidden) base list.
  sandboxAllowlist: [...list("SANDBOX_ALLOWLIST"), ...list("SANDBOX_ALLOWLIST_EXTRA")],
  // The people the professor uploads ARE the recipients: a roster row's creator and manager addresses may receive mail
  // even in sandbox mode. Set ROSTER_RECIPIENTS=off to go back to the allowlist only.
  trustRoster: str("ROSTER_RECIPIENTS", "on").toLowerCase() !== "off",

  remindMin: num("REMIND_MIN", 60),
  closeMin: num("CLOSE_MIN", 105),
  hardCloseMin: num("HARD_CLOSE_MIN", 115),
  slaMin: num("SLA_MIN", 120),
  lateReplyHours: num("LATE_REPLY_HOURS", 24),
  lateReplyMode: str("LATE_REPLY_MODE", "reopen") as "reopen" | "notify",

  maxInvitations: num("MAX_INVITATIONS", 50),
  minLeadDays: num("MIN_LEAD_DAYS", 2),
  feeHardMax: num("FEE_HARD_MAX", 500000),
  maxToStdRatio: num("MAX_TO_STD_RATIO", 3),

  outboundCap: num("OUTBOUND_CAP", 6),
  sendQuotaStop: num("SEND_QUOTA_STOP", 450),
  msgRatePerSenderHr: num("MSG_RATE_PER_SENDER_HR", 20),

  // LLM_CHAIN=none runs the deterministic rules-only reader (no model calls,
  // no API keys used); unset means the default Gemini -> Groq chain.
  llmChain: list("LLM_CHAIN").includes("none") ? [] : list("LLM_CHAIN").length ? list("LLM_CHAIN") : ["gemini", "groq"],
  geminiApiKey: str("GEMINI_API_KEY"),
  geminiModel: str("GEMINI_MODEL"),
  // "openrouter": no direct Google AI Studio key, route Gemini calls through
  // OpenRouter instead (src/reading/providers/geminiOpenRouter.ts). In this
  // mode GEMINI_MODEL must be an OpenRouter model id ("google/gemini-...").
  geminiBackend: str("GEMINI_BACKEND", "google") as "google" | "openrouter",
  openRouterApiKey: str("OPENROUTER_API_KEY"),
  groqApiKey: str("GROQ_API_KEY"),
  groqModel: str("GROQ_MODEL"),
  llmTimeoutS: num("LLM_TIMEOUT_S", 20),

  healthcheckUrl: str("HEALTHCHECK_URL"),
  tz: str("TZ", "Asia/Kolkata"),
  rawRetentionDays: num("RAW_RETENTION_DAYS", 30),
  optoutAck: bool("OPTOUT_ACK", false),
  onBadFile: str("ON_BAD_FILE", "block") as "block",
  halted: bool("GLOWLEAF_HALT", false),
};

export type Config = typeof config;
