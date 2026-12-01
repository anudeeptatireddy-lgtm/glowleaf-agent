import { sql } from "../../src/store/db.js";

export function dbClient() {
  const neonClient = sql();
  return (text: string, params: unknown[] = []) => neonClient(text, params) as unknown as Promise<any[]>;
}
