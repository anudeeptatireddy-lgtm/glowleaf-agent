import { config } from "../config.js";
import { GeminiProvider } from "./providers/gemini.js";
import { GeminiOpenRouterProvider } from "./providers/geminiOpenRouter.js";
import { GroqProvider } from "./providers/groq.js";
import { ProviderLimiter } from "./rateLimiter.js";
import type { ChainMember } from "./chain.js";
import type { LlmProvider } from "./providers/types.js";

// Defaults are deliberately conservative starting points (13: limits are
// volatile and must be verified at build time, not hard-coded as fact).
const DEFAULT_LIMITS: Record<string, { requestsPerMinute: number; dailyCap: number }> = {
  gemini: { requestsPerMinute: 10, dailyCap: 250 },
  groq: { requestsPerMinute: 30, dailyCap: 1000 },
};

export function buildChainFromConfig(): ChainMember[] {
  const members: ChainMember[] = [];
  for (const name of config.llmChain) {
    let provider: LlmProvider | null = null;
    if (name === "gemini" && config.geminiBackend === "openrouter" && config.openRouterApiKey && config.geminiModel) {
      provider = new GeminiOpenRouterProvider(config.openRouterApiKey, config.geminiModel);
    } else if (name === "gemini" && config.geminiBackend === "google" && config.geminiApiKey && config.geminiModel) {
      provider = new GeminiProvider(config.geminiApiKey, config.geminiModel);
    } else if (name === "groq" && config.groqApiKey && config.groqModel) {
      provider = new GroqProvider(config.groqApiKey, config.groqModel);
    }
    if (!provider) continue; // not configured: skipped, falls through the chain (8.4)

    const limits = DEFAULT_LIMITS[name] ?? { requestsPerMinute: 10, dailyCap: 100 };
    members.push({
      provider,
      limiter: new ProviderLimiter({ ...limits, failureThreshold: 3, cooldownMs: 5 * 60_000 }),
    });
  }
  return members;
}
