// Applies migrations/*.sql to the database in DATABASE_URL. The HTTP driver takes one statement per call.
import { readFileSync, readdirSync } from "node:fs";
import { neon } from "@neondatabase/serverless";

const sql = neon(process.env.DATABASE_URL);
for (const file of readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort()) {
  const text = readFileSync(`migrations/${file}`, "utf8").replace(/--.*$/gm, "");
  for (const statement of text.split(";").map((s) => s.trim()).filter(Boolean)) await sql(statement);
}
const [{ n }] = await sql("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'");
console.log(`Schema applied: ${n} tables.`);
