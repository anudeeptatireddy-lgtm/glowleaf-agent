import { describe, expect, it } from "vitest";
import { parseManagerCommand } from "../src/pipeline/managerCommands.js";
import { verifyManagerCommandSender } from "../src/pipeline/verify.js";

describe("manager commands (7.5, C13, C14)", () => {
  it("recognises each of the four commands on the first line only", () => {
    expect(parseManagerCommand("PROCEED\nextra text below")).toBe("PROCEED");
    expect(parseManagerCommand("DECLINE_EXTRA")).toBe("DECLINE_EXTRA");
    expect(parseManagerCommand("drop")).toBe("DROP"); // case-insensitive
    expect(parseManagerCommand("HANDLE this one")).toBe("HANDLE");
  });

  it("free text with no command returns null (-> M7 help)", () => {
    expect(parseManagerCommand("Sure, go ahead and proceed with it")).toBeNull();
    expect(parseManagerCommand("")).toBeNull();
  });

  it("a command is never read from the second line", () => {
    expect(parseManagerCommand("Hi there\nPROCEED")).toBeNull();
  });

  it("accepted only from manager_email, inside the escalation thread (C14)", () => {
    const base = {
      from: "manager@example.com",
      managerEmail: "manager@example.com",
      escalationThreadRootMessageId: "<esc-root@agent-domain>",
    };
    expect(verifyManagerCommandSender({ ...base, threadRootMessageId: undefined, inReplyTo: "<esc-root@agent-domain>", references: undefined })).toBe(true);
    expect(verifyManagerCommandSender({ ...base, threadRootMessageId: undefined, inReplyTo: "<some-other@agent-domain>", references: undefined })).toBe(false);
    expect(
      verifyManagerCommandSender({ ...base, from: "impersonator@example.com", threadRootMessageId: undefined, inReplyTo: "<esc-root@agent-domain>", references: undefined }),
    ).toBe(false);
  });

  it("a forged subject tag alone never authorises a command (12: thread headers only)", () => {
    // No In-Reply-To/References at all — only a subject tag would claim
    // authority, which verifyManagerCommandSender never consults.
    const ok = verifyManagerCommandSender({
      from: "manager@example.com",
      managerEmail: "manager@example.com",
      threadRootMessageId: undefined,
      inReplyTo: undefined,
      references: undefined,
      escalationThreadRootMessageId: "<esc-root@agent-domain>",
    });
    expect(ok).toBe(false);
  });
});
