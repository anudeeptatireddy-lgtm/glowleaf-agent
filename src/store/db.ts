import { neon } from "@neondatabase/serverless";
import { config } from "../config.js";

// One HTTP-based client per invocation; Neon's serverless driver is designed
// for exactly this short-lived, stateless-connection pattern (no pool to
// exhaust across frequent cold starts).
export function sql() {
  if (!config.databaseUrl) {
    throw new Error("DATABASE_URL is not set");
  }
  return neon(config.databaseUrl);
}
