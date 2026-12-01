-- Glowleaf data model (PRD section 6), translated from the SQLite spec to
-- Neon Postgres. Column lists are the contract; this file is the source of
-- truth for types and indexes.

CREATE TABLE IF NOT EXISTS runs (
  run_id          TEXT PRIMARY KEY,
  uploader        TEXT NOT NULL,
  file_sha256     TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('BLOCKED','ACTIVE','SUMMARISED','HALTED')),
  first_send_at   TIMESTAMPTZ,
  summary_sent_at TIMESTAMPTZ,
  config_json     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- file_sha256 unique only among accepted (non-BLOCKED) runs (section 5.6.3).
CREATE UNIQUE INDEX IF NOT EXISTS runs_file_sha256_accepted_uidx
  ON runs (file_sha256) WHERE status <> 'BLOCKED';

CREATE TABLE IF NOT EXISTS invitations (
  invite_id          TEXT PRIMARY KEY,
  run_id             TEXT NOT NULL REFERENCES runs (run_id),
  creator_id         TEXT NOT NULL,
  creator_email      TEXT NOT NULL,
  creator_name       TEXT NOT NULL,
  campaign           TEXT NOT NULL,
  deliverables       TEXT NOT NULL,
  post_deadline      DATE NOT NULL,
  manager_email      TEXT NOT NULL,
  standard_fee       INTEGER NOT NULL,
  max_fee            INTEGER NOT NULL CHECK (max_fee >= standard_fee),
  phase              TEXT NOT NULL DEFAULT 'QUEUED'
                       CHECK (phase IN ('QUEUED','OFFERED','CLARIFYING','COUNTERED',
                                         'CONFIRMED','DECLINED','NO_RESPONSE')),
  escalation_open    BOOLEAN NOT NULL DEFAULT false,
  escalation_reason  TEXT,
  pending_fee        INTEGER,
  locked_fee         INTEGER CHECK (locked_fee IS NULL OR locked_fee <= max_fee),
  decline_reason     TEXT,
  counters_sent      INTEGER NOT NULL DEFAULT 0,
  clarifications_sent INTEGER NOT NULL DEFAULT 0,
  reminders_sent     INTEGER NOT NULL DEFAULT 0,
  holds_sent         INTEGER NOT NULL DEFAULT 0,
  outbound_count     INTEGER NOT NULL DEFAULT 0,
  last_outbound_at   TIMESTAMPTZ,
  last_inbound_at    TIMESTAMPTZ,
  close_at           TIMESTAMPTZ,
  reopen_until       TIMESTAMPTZ,
  flags_json         JSONB NOT NULL DEFAULT '{}'::jsonb,
  version            INTEGER NOT NULL DEFAULT 0,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS invitations_run_id_idx ON invitations (run_id);
CREATE INDEX IF NOT EXISTS invitations_creator_email_idx ON invitations (lower(creator_email));

CREATE TABLE IF NOT EXISTS messages (
  id               BIGSERIAL PRIMARY KEY,
  direction        TEXT NOT NULL CHECK (direction IN ('inbound','outbound')),
  invite_id        TEXT REFERENCES invitations (invite_id),
  message_id_header TEXT NOT NULL UNIQUE,
  in_reply_to      TEXT,
  "references"     TEXT,
  "from"           TEXT NOT NULL,
  "to"             TEXT NOT NULL,
  subject          TEXT,
  received_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  raw_sha256       TEXT,
  clean_text       TEXT,
  source_kind      TEXT CHECK (source_kind IN ('human','auto','bounce','unknown')),
  sender_verified  BOOLEAN,
  processed_at     TIMESTAMPTZ,
  attempts         INTEGER NOT NULL DEFAULT 0,
  analysis_json    JSONB
);

CREATE INDEX IF NOT EXISTS messages_unprocessed_idx
  ON messages (received_at) WHERE processed_at IS NULL;

CREATE TABLE IF NOT EXISTS outbox (
  id                BIGSERIAL PRIMARY KEY,
  invite_id         TEXT REFERENCES invitations (invite_id),
  kind              TEXT NOT NULL,
  "to"              TEXT NOT NULL,
  subject           TEXT NOT NULL,
  body              TEXT NOT NULL,
  idempotency_key   TEXT NOT NULL UNIQUE,
  message_id_header TEXT,
  status            TEXT NOT NULL DEFAULT 'PENDING'
                       CHECK (status IN ('PENDING','SENDING','SENT','FAILED','BLOCKED')),
  lease_until       TIMESTAMPTZ,
  attempts          INTEGER NOT NULL DEFAULT 0,
  sent_at           TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS outbox_pending_idx ON outbox (status) WHERE status IN ('PENDING','SENDING');

CREATE TABLE IF NOT EXISTS events (
  id            BIGSERIAL PRIMARY KEY,
  at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  invite_id     TEXT REFERENCES invitations (invite_id),
  actor         TEXT NOT NULL CHECK (actor IN ('system','creator','manager','uploader')),
  type          TEXT NOT NULL,
  rule_id       TEXT,
  evidence_json JSONB
);

CREATE TABLE IF NOT EXISTS escalations (
  id                     BIGSERIAL PRIMARY KEY,
  invite_id              TEXT NOT NULL REFERENCES invitations (invite_id),
  reason                 TEXT NOT NULL,
  urgent                 BOOLEAN NOT NULL DEFAULT false,
  opened_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  thread_root_message_id TEXT,
  status                 TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED')),
  decision               TEXT,
  decided_at             TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS escalations_one_open_per_invite_uidx
  ON escalations (invite_id) WHERE status = 'OPEN';

CREATE TABLE IF NOT EXISTS suppression (
  email_norm       TEXT PRIMARY KEY,
  reason           TEXT,
  source_message_id TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS mail_cursor (
  folder       TEXT PRIMARY KEY,
  uidvalidity  BIGINT,
  last_uid     BIGINT
);

CREATE TABLE IF NOT EXISTS quota (
  key          TEXT PRIMARY KEY,
  window_start TIMESTAMPTZ NOT NULL,
  count        INTEGER NOT NULL DEFAULT 0
);

-- Single-instance lock for the tick (11.1 "two agent processes started").
CREATE TABLE IF NOT EXISTS tick_lock (
  id          INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  locked_at   TIMESTAMPTZ,
  lease_until TIMESTAMPTZ
);
INSERT INTO tick_lock (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
