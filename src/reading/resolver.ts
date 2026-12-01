import { readWithChain, toModelReading, type ChainMember } from "./chain.js";
import type { ReadingCache } from "./cache.js";
import type { ModelResolver } from "../sched/pipelineTick.js";

/** Builds the `ModelResolver` processMessage/pipelineTick expect from a configured provider chain. */
export function makeModelResolver(chain: ChainMember[], cache: ReadingCache, timeoutMs: number): ModelResolver {
  return async (cleanText, candidates) => {
    if (chain.length === 0) return null;
    const result = await readWithChain({ cleanText, candidates, chain, cache, timeoutMs });
    return result.output ? toModelReading(result.output) : null;
  };
}
