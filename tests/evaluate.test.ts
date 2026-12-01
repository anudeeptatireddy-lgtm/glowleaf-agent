import { describe, expect, it } from "vitest";
import { runEvaluation, thresholdsMet } from "../src/reading/evaluate.js";
import { EVAL_CORPUS } from "../src/reading/evalCorpus.js";
import { FakeLlm } from "./harness/fakeLlm.js";
import { parseAmountCandidates } from "../src/amounts/parse.js";

/** A FakeLLM "oracle" that answers each corpus case correctly, so the harness itself can be exercised without real provider credentials (14.5 is explicitly "not in CI"). */
function buildOracle(): FakeLlm {
  const llm = new FakeLlm();
  for (const c of EVAL_CORPUS) {
    const candidates = parseAmountCandidates(c.cleanText);
    const signals: string[] = [];
    if (c.expected.optOut) signals.push("OPT_OUT");
    if (c.expected.legalOrSafety) signals.push("LEGAL_THREAT");
    llm.record(c.cleanText, {
      fee_stance: candidates.length > 0 ? "PROPOSES_FEE" : "NO_FEE_POSITION",
      amount_candidate_id: candidates.length === 1 ? candidates[0].id : null,
      evidence: candidates.length === 1 ? candidates[0].rawText : "",
      conditional: false,
      pricing_structure: "SINGLE_TOTAL",
      uncovered_topics: [],
      signals,
      language: "en",
      confidence: 0.95,
    });
  }
  return llm;
}

describe("offline evaluation harness (14.5)", () => {
  it("a correct oracle meets every threshold", async () => {
    const summary = await runEvaluation(buildOracle(), EVAL_CORPUS, 1000);
    const verdict = thresholdsMet(summary);
    expect(verdict.ok, verdict.failures.join("; ")).toBe(true);
  });

  it("a provider that never flags opt-out fails the opt-out recall threshold", async () => {
    const blind = new FakeLlm(); // never records anything -> default NO_FEE_POSITION, no signals
    const summary = await runEvaluation(blind, EVAL_CORPUS, 1000);
    const verdict = thresholdsMet(summary);
    expect(verdict.ok).toBe(false);
    expect(verdict.failures.some((f) => f.includes("opt-out recall"))).toBe(true);
  });

  it("the starter corpus is a known-incomplete subset of the PRD's 150+ target", () => {
    expect(EVAL_CORPUS.length).toBeGreaterThan(0);
    expect(EVAL_CORPUS.length).toBeLessThan(150); // documents the gap explicitly, rather than silently
  });
});
