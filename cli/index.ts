#!/usr/bin/env node
// Admin CLI (PRD section 15 cli.py), run locally against Neon directly.
// M0+M1 wire `tick`, `status` and `ingest`; `run`, `halt`, `resume`,
// `export-evidence`, `suppress` and `selftest` land with later milestones.

import { readFileSync } from "node:fs";
import { sql } from "../src/store/db.js";
import { tick } from "../src/sched/tick.js";
import { SystemClock } from "../src/clock.js";
import { ingestRun } from "../src/ingest/ingestRun.js";
import { config } from "../src/config.js";
import { buildChainFromConfig } from "../src/reading/buildChain.js";
import { buildPrompt } from "../src/reading/prompt.js";

async function main() {
  const [, , cmd, ...rest] = process.argv;

  switch (cmd) {
    case "ingest": {
      const [filePath, uploaderFlag, uploaderValue] = rest;
      if (!filePath) {
        console.error("Usage: npm run cli -- ingest <file.xlsx> [--uploader <email>]");
        process.exit(1);
      }
      const uploader = uploaderFlag === "--uploader" ? uploaderValue : (config.uploaders[0] ?? "cli");
      const client = sql();
      const outcome = await ingestRun({
        client: client as unknown as Parameters<typeof ingestRun>[0]["client"],
        fileBuffer: readFileSync(filePath),
        uploader,
        now: new Date(),
        config: {
          minLeadDays: config.minLeadDays,
          feeHardMax: config.feeHardMax,
          maxToStdRatio: config.maxToStdRatio,
          maxInvitations: config.maxInvitations,
          mailUser: config.mailUser,
        },
      });
      if (outcome.kind === "BLOCKED") {
        console.log(outcome.reportText);
      } else {
        console.log(JSON.stringify(outcome, null, 2));
      }
      break;
    }
    case "tick": {
      const client = sql();
      const result = await tick({
        clock: new SystemClock(),
        db: { query: (text, params = []) => client(text, params) as unknown as Promise<any[]> },
      });
      console.log(JSON.stringify(result, null, 2));
      break;
    }
    case "selftest": {
      // Calls each configured LLM provider once with a harmless prompt and
      // reports success/failure (13: "run a startup self-test that calls
      // each provider once and reports the limits it observes" — rate/quota
      // limits aren't reliably discoverable from one call, so this reports
      // reachability and latency; read the provider's dashboard for quotas).
      const chain = buildChainFromConfig();
      if (chain.length === 0) {
        console.log("No LLM provider is configured (check GEMINI_API_KEY/GEMINI_MODEL, GROQ_API_KEY/GROQ_MODEL, LLM_CHAIN).");
        console.log("This is a safe, supported state: the agent falls back to the rules-only reader (8.4).");
        break;
      }
      const prompt = buildPrompt("Yes, that works for me!", []);
      for (const { provider } of chain) {
        const startedAt = Date.now();
        try {
          const raw = await provider.call(prompt, config.llmTimeoutS * 1000);
          console.log(`${provider.name}: OK (${Date.now() - startedAt}ms) — raw keys: ${Object.keys(raw as object).join(", ")}`);
        } catch (err) {
          console.log(`${provider.name}: FAILED (${Date.now() - startedAt}ms) — ${(err as Error).message}`);
        }
      }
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
          "  ingest <file.xlsx> [--uploader <email>]   validate and ingest a roster",
          "  tick                                      run one tick immediately",
          "  status                                    list recent runs",
          "  selftest                                  call each configured LLM provider once",
          "",
          "Coming in later milestones: run, halt, resume, simulate, export-evidence, suppress.",
        ].join("\n"),
      );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
