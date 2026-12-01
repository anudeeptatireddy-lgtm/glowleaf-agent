import { describe, expect, it } from "vitest";
import { verifyCreatorSender, verifyManagerCommandSender } from "../src/pipeline/verify.js";

describe("sender verification (8.1 step 4, 12)", () => {
  it("verifies a matching From address with no Authentication-Results header (the PRD baseline)", () => {
    expect(verifyCreatorSender("riya@example.com", "riya@example.com")).toBe(true);
  });

  it("rejects a non-matching From address regardless of authentication", () => {
    expect(verifyCreatorSender("impersonator@example.com", "riya@example.com")).toBe(false);
  });

  it("downgrades a matching From address to unverified on an explicit spf/dmarc fail with no dkim pass", () => {
    const authResults = "mx.google.com; spf=fail (sender IP mismatch) smtp.mailfrom=riya@example.com; dmarc=fail";
    expect(verifyCreatorSender("riya@example.com", "riya@example.com", authResults)).toBe(false);
  });

  it("keeps a matching From address verified when dkim passes even if spf is reported as fail", () => {
    const authResults = "mx.google.com; dkim=pass header.i=@example.com; spf=fail";
    expect(verifyCreatorSender("riya@example.com", "riya@example.com", authResults)).toBe(true);
  });

  it("fails closed on an unparseable Authentication-Results header (present but unreadable, not treated as absent)", () => {
    expect(verifyCreatorSender("riya@example.com", "riya@example.com", "UNPARSEABLE:garbage with no authserv-id")).toBe(false);
  });

  it("a manager command is also downgraded by an explicit auth failure", () => {
    const base = {
      from: "manager@example.com",
      managerEmail: "manager@example.com",
      threadRootMessageId: undefined,
      inReplyTo: "<esc-root@agent-domain>",
      references: undefined,
      escalationThreadRootMessageId: "<esc-root@agent-domain>",
    };
    expect(verifyManagerCommandSender(base)).toBe(true);
    expect(verifyManagerCommandSender({ ...base, authenticationResults: "dmarc=fail; spf=fail" })).toBe(false);
  });
});
