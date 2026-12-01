import { describe, expect, it, vi } from "vitest";

vi.mock("juice", () => ({
  default: () => {
    throw new Error("simulated juice failure");
  },
}));

describe("cleanMessage fails closed on a juice exception", () => {
  it("propagates the exception instead of falling back to unresolved markup", async () => {
    const { cleanMessage } = await import("../src/mail/clean.js");
    expect(() => cleanMessage({ bodyHtml: "<style>.h{display:none}</style><div class=\"h\">secret</div>" })).toThrow(
      "simulated juice failure",
    );
  });
});
