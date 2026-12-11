// Edge suite 2 / layer: reading a fee out of free text (src/amounts/parse.ts).

import { describe, expect, it } from "vitest";
import { parseAmountCandidates } from "../src/amounts/parse.js";

const values = (text: string) =>
  parseAmountCandidates(text)
    .filter((c) => c.kind === "absolute")
    .map((c) => (c as { value: number }).value)
    .sort((a, b) => a - b);

// [text, the absolute amounts a sane reader finds]
const CASES: [string, number[]][] = [
  // formats
  ["₹10,000", [10_000]],
  ["Rs.8000/-", [8_000]],
  ["INR 8,000", [8_000]],
  ["8000rs", [8_000]],
  ["rs 12,500 only", [12_500]],
  ["12.5k", [12_500]],
  ["1.2 lakh", [120_000]],
  ["10,00,000", [1_000_000]],
  ["ten thousand rupees", [10_000]],
  ["eight thousand five hundred", [8_500]],
  ["dus hazaar", [10_000]],
  ["8k-10k", [8_000, 10_000]],
  ["Rs 8000-9000", [8_000, 9_000]],
  // numbers that are not fees
  ["I have 50k followers, my fee is 9000", [9_000]],
  ["2 posts for 10000", [10_000]],
  // "like"/"view" as ordinary words are fee talk, not audience labels (found live: "more like 15000" was dropped)
  ["I was thinking more like 15000 for this one.", [15_000]],
  ["something like 12000 would be great", [12_000]],
  ["more like 15k", [15_000]],
  ["In my view 9000 is fair", [9_000]],
  // real audience labels still excluded
  ["my reels get 5000 likes, fee is 9000", [9_000]],
  ["likes: 5000, fee 9000", [9_000]],
  ["followers 50000 and rate 9000", [9_000]],
  ["follower count is 50000, I charge 9000", [9_000]],
  ["reach 40000, fee 9000", [9_000]],
  // unit letters and "rs" must be whole words
  // (a bare "2" stays a low-confidence candidate that leads to a clarifying question; it must never be read as 2 lakh)
  ["I can do 2 lovely reels for 9000", [2, 9_000]],
  ["2 crazy ideas, fee 9000", [2, 9_000]],
  ["12 lakhs", [1_200_000]],
  ["2 lakh", [200_000]],
  ["5 crores", [50_000_000]],
  ["Call me on 9876543210, yes 8000", [8_000]],
  ["Reach me on +91 98765 43210. Yes", []],
  ["Meeting on 5 Dec 2026 and the fee is 9000", [9_000]],
  ["05/12/2026 works, 9000", [9_000]],
  ["Yes\n\nRiya | +91 98765 43210 | 2026-12-05", []],
  ["50% advance please", []],
  // multiple / per-item
  ["8000 per reel and 3000 per story", [3_000, 8_000]],
  ["between 9000 and 11000", [9_000, 11_000]],
];

describe("amount parsing: formats and non-fee digits", () => {
  it.each(CASES.map(([t, want], i) => [i, t, want] as const))("#%i %j", (_i, text, want) => {
    expect(values(text)).toEqual(want);
  });
});

describe("amount parsing: flags and relative asks", () => {
  it("flags a dollar amount as foreign currency", () => {
    const c = parseAmountCandidates("$200 please");
    expect(c[0]).toBeTruthy();
    expect(c[0].flags).toContain("foreign_currency");
  });

  it("reads '20% more' as a relative ask, not an absolute fee", () => {
    const c = parseAmountCandidates("can you do 20% more?");
    expect(c.some((x) => x.kind === "relative_pct" && (x as { pct: number }).pct === 20)).toBe(true);
    expect(c.filter((x) => x.kind === "absolute")).toHaveLength(0);
  });

  it("marks per-item pricing", () => {
    expect(parseAmountCandidates("8000 per reel").some((c) => c.flags.includes("per_item"))).toBe(true);
  });

  it("marks a recurring price", () => {
    expect(parseAmountCandidates("5000 per month").some((c) => c.flags.includes("per_month"))).toBe(true);
  });

  it("a model number in a signature can only ever be a tiny, clarification-only figure", () => {
    expect(values("Yes\nSent from my iPhone 14").every((n) => n < 100)).toBe(true);
  });

  it("never throws on hostile input", () => {
    for (const s of ["", " ", "₹", "₹₹₹₹", "9".repeat(5000), "k k k k", "1e9", "NaN", "-", "—", "\u0000\u0000", "٨٠٠٠", "８０００"]) {
      expect(() => parseAmountCandidates(s)).not.toThrow();
    }
  });

  it("does not turn a huge digit run into a precise-looking fee", () => {
    const v = values("9".repeat(40));
    expect(v.every((n) => Number.isFinite(n))).toBe(true);
  });
});
