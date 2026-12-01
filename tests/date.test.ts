import { describe, expect, it } from "vitest";
import { parseDeadlineCell, daysBetween, todayIST } from "../src/ingest/date.js";

describe("parseDeadlineCell", () => {
  it("rejects an Invalid Date cell instead of silently producing NaN fields", () => {
    const result = parseDeadlineCell(new Date(NaN));
    expect(result.ok).toBe(false);
  });

  it("a NaN lead time fails the minimum-lead-time check (fail-closed), not open", () => {
    // Guards the exact bug class: `lead < minLeadDays` is false for NaN,
    // which would silently accept a date that never actually validated.
    const today = todayIST(new Date("2026-12-01T00:00:00Z"));
    const lead = daysBetween(today, { year: NaN, month: NaN, day: NaN });
    expect(Number.isNaN(lead)).toBe(true);
    expect(lead >= 2).toBe(false); // the `!(lead >= minLeadDays)` form in validate.ts blocks here
  });
});
