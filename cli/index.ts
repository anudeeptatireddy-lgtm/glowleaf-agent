#!/usr/bin/env node
// Admin CLI (PRD section 15 cli.py), run locally against Neon directly.
// M0 wires only `tick` and `status`; `ingest`, `halt`, `resume`,
// `export-evidence`, `suppress` and `selftest` land with their milestones.

import { sql } from "../src/store/db.js";
import { tick } from "../src/sched/tick.js";
import { SystemClock } from "../src/clock.js";

async function main() {
  const [, , cmd] = process.argv;

  switch (cmd) {
    case "tick": {
      const client = sql();
      const result = await tick({
        clock: new SystemClock(),
        db: { query: (text, params = []) => client(text, params) as unknown as Promise<any[]> },
      });
      console.log(JSON.stringify(result, null, 2));
      break;
    }
    case "status": {
      const client = sql();
      const runs = await client(
        "SELECT run_id, status, first_send_at, summary_sent_at FROM runs ORDER BY created_at DESC LIMIT 20",
      );
      console.table(runs);
      break;
    }
    default:
      console.log(
        [
          "Usage: npm run cli -- <command>",
          "",
          "Available now:",
          "  tick     run one tick immediately",
          "  status   list recent runs",
          "",
          "Coming in later milestones: ingest, run, halt, resume, simulate,",
          "export-evidence, suppress, selftest.",
        ].join("\n"),
      );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
