import { describe, expect, it } from "vitest";
import { extractTrustedAuthenticationResults, normalizeCursorRow } from "../src/mail/imapSmtp.js";

describe("normalizeCursorRow (BIGINT-as-string coercion)", () => {
  it("coerces string uidvalidity/last_uid (as Neon's serverless driver returns BIGINT columns) to numbers", () => {
    expect(normalizeCursorRow({ uidvalidity: "1", last_uid: "41073" })).toEqual({ uidvalidity: 1, lastUid: 41073 });
  });

  it("still works when the driver returns plain numbers instead", () => {
    expect(normalizeCursorRow({ uidvalidity: 1, last_uid: 41073 })).toEqual({ uidvalidity: 1, lastUid: 41073 });
  });

  it("a stored uidvalidity equal to the live one (both coerced) must compare equal, not trigger a resync", () => {
    const { uidvalidity: stored } = normalizeCursorRow({ uidvalidity: "7", last_uid: "0" });
    const liveUidvalidity = 7; // as read off the IMAP connection: Number(status.uidValidity)
    expect(stored).toBe(liveUidvalidity); // the bug: "7" !== 7 is true; 7 !== 7 is false
  });

  it("maps a null last_uid to 0 and a missing row's null uidvalidity through unchanged", () => {
    expect(normalizeCursorRow({ uidvalidity: null, last_uid: null })).toEqual({ uidvalidity: null, lastUid: 0 });
  });
});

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

  it("captures a folded (real-world multi-line) header in full, not just its first physical line", () => {
    // A bare `$` lookahead under the /m flag would stop right after "pass"
    // on line 1, silently losing the "spf=fail" token folded onto line 2.
    const raw = rawMessage([
      "Authentication-Results: mx.google.com;\r\n" +
        " dkim=pass header.i=@example.com header.s=20230601 header.b=abc123;\r\n" +
        " spf=fail smtp.mailfrom=riya@example.com;\r\n" +
        " dmarc=fail (p=REJECT sp=REJECT dis=NONE) header.from=example.com",
    ]);
    const result = extractTrustedAuthenticationResults(raw, "mx.google.com");
    expect(result).toMatch(/dkim=pass/);
    expect(result).toMatch(/spf=fail/);
    expect(result).toMatch(/dmarc=fail/);
  });

  it("flags a present-but-unparseable header as UNPARSEABLE rather than silently treating it as absent", () => {
    const raw = rawMessage(["Authentication-Results: this has no semicolon at all so no authserv-id"]);
    const result = extractTrustedAuthenticationResults(raw, "mx.google.com");
    expect(result).toMatch(/^UNPARSEABLE:/);
  });

  it("still unfolds correctly when the body right after the header block uses bare LF, not CRLF", () => {
    const raw = [
      "Authentication-Results: mx.google.com;\n dkim=pass;\n spf=pass",
      "From: riya@example.com",
      "Subject: test",
      "",
      "Hi there",
    ].join("\n");
    const result = extractTrustedAuthenticationResults(raw, "mx.google.com");
    expect(result).toMatch(/dkim=pass/);
    expect(result).toMatch(/spf=pass/);
  });
});
