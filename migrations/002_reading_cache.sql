-- LLM response cache (PRD 8.4: keyed by hash of clean_text + prompt version).
CREATE TABLE IF NOT EXISTS reading_cache (
  text_hash    TEXT PRIMARY KEY,
  reading_json JSONB NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
