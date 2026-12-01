// Response cache (PRD 8.4): "Responses are cached by a hash of clean_text
// plus the prompt version, so replays are identical." The interface is
// storage-agnostic; InMemoryReadingCache is what tests use, and a
// Neon-backed implementation (reading_cache table, migrations/002) is what
// production wiring passes once it exists.

import { createHash } from "node:crypto";
import type { ValidatedModelOutput } from "./schema.js";

export function cacheKey(cleanText: string, promptVersion: string): string {
  return createHash("sha256").update(promptVersion).update("\u0000").update(cleanText).digest("hex");
}

export interface ReadingCache {
  get(key: string): Promise<ValidatedModelOutput | null>;
  set(key: string, value: ValidatedModelOutput): Promise<void>;
}

export class InMemoryReadingCache implements ReadingCache {
  private store = new Map<string, ValidatedModelOutput>();
  async get(key: string): Promise<ValidatedModelOutput | null> {
    return this.store.get(key) ?? null;
  }
  async set(key: string, value: ValidatedModelOutput): Promise<void> {
    this.store.set(key, value);
  }
}

export interface NeonLike {
  (text: string, params?: unknown[]): Promise<any[]>;
}

export class NeonReadingCache implements ReadingCache {
  constructor(private client: NeonLike) {}

  async get(key: string): Promise<ValidatedModelOutput | null> {
    const rows = await this.client(`SELECT reading_json FROM reading_cache WHERE text_hash = $1`, [key]);
    return rows.length > 0 ? (rows[0].reading_json as ValidatedModelOutput) : null;
  }

  async set(key: string, value: ValidatedModelOutput): Promise<void> {
    await this.client(
      `INSERT INTO reading_cache (text_hash, reading_json) VALUES ($1, $2) ON CONFLICT (text_hash) DO NOTHING`,
      [key, JSON.stringify(value)],
    );
  }
}
