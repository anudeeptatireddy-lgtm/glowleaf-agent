import type { VercelRequest, VercelResponse } from "@vercel/node";
import { buildChainFromConfig } from "../../src/reading/buildChain.js";
import { readWithChain, drainLlmDiagnostics } from "../../src/reading/chain.js";
import { config } from "../../src/config.js";

// "Is the AI working?" Runs one real reading (the same prompt, validation and fallback the replies use) on a fixed sample
// message, with a throwaway cache so it never touches the database. Returns which provider answered, or why none did.
// Never returns the key or the prompt. Throttled so it cannot be used to burn the free quota.
let lastRun = 0;

export default async function handler(_req: VercelRequest, res: VercelResponse) {
  const chain = buildChainFromConfig();
  if (chain.length === 0) {
    res.status(200).json({ configured: false, note: "no model provider is configured; replies are read by fixed rules only" });
    return;
  }
  const now = Date.now();
  if (now - lastRun < 30_000) {
    res.status(429).json({ error: "checked a moment ago; try again in 30 seconds" });
    return;
  }
  lastRun = now;

  const started = Date.now();
  drainLlmDiagnostics();
  const result = await readWithChain({
    cleanText: "Sounds lovely, I'm in at the rate you offered. Thanks so much for thinking of me!",
    candidates: [],
    chain,
    cache: { get: async () => null, set: async () => undefined },
    timeoutMs: config.llmTimeoutS * 1000,
  });
  res.status(200).json({
    configured: true,
    providers: chain.map((m) => m.provider.name),
    working: result.output !== null,
    providerUsed: result.providerUsed,
    ms: Date.now() - started,
    problems: drainLlmDiagnostics(),
    reading: result.output ? { feeStance: (result.output as any).feeStance, amountCandidateId: (result.output as any).amountCandidateId } : null,
  });
}
