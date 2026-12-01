import { describe, expect, it } from "vitest";
import { extractTrustedAuthenticationResults } from "../src/mail/imapSmtp.js";

function rawMessage(authHeaders: string[], body = "Hi there"): string {
  return [...authHeaders, "From: riya@example.com", "Subject: test", "", body].join("\r\n");
}

describe("extractTrustedAuthenticationResults (auth-header spoofing)", () => {
  it("trusts the topmost header whose authserv-id matches ours", () => {
    const raw = rawMessage([
      "Authentication-Results: mx.google.com; dkim=pass header.i=@example.com; spf=pass",
      "Authentication-Results: evil-relay.example; dkim=pass header.i=@attacker.com",
    ]);
    const result = extractTrustedAuthenticationResults(raw, "mx.google.com");
    expect(result).toMatch(/^mx\.google\.com;/);
    expect(result).toMatch(/dkim=pass/);
  });

  it("ignores a forged header from an untrusted authserv-id even if it claims dkim=pass", () => {
    const raw = rawMessage(["Authentication-Results: attacker-mx.example; dkim=pass; spf=pass"]);
    expect(extractTrustedAuthenticationResults(raw, "mx.google.com")).toBeUndefined();
  });

  it("a sender-forged header BELOW the real one from our MTA is never consulted (topmost wins)", () => {
    // Headers are prepended, so "ours" (added last, by our receiving MTA)
    // is physically topmost; anything below could be the sender's own.
    const raw = rawMessage([
      "Authentication-Results: mx.google.com; spf=fail; dmarc=fail",
      "Authentication-Results: mx.google.com; dkim=pass; spf=pass", // a forged duplicate claiming to also be from mx.google.com, but added later in transit = below
    ]);
    const result = extractTrustedAuthenticationResults(raw, "mx.google.com");
    expect(result).toMatch(/spf=fail/);
  });

  it("returns undefined when no Authentication-Results header is present at all", () => {
    expect(extractTrustedAuthenticationResults(rawMessage([]), "mx.google.com")).toBeUndefined();
  });
});
