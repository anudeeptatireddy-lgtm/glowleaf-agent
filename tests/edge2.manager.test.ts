// Edge suite 2 / layer: the manager-command round trip through the whole
// pipeline (escalation brief -> manager reply -> effect), including how real
// mail clients thread their replies. Found live: a reply to the agent's own
// help message (or to the manager's earlier reply) was silently ignored.

import { describe, expect, it } from "vitest";
import { addInvitation, outboxOf, reply, sentTo, tick, world, type World } from "./harness/edgeKit.js";

const AGENT = "agent@glowleaf.example";
let n = 0;

async function escalated(w: World, over: Record<string, unknown> = {}) {
  const inv = addInvitation(w, over);
  reply(w, inv, "Can you do exclusivity for 3 months?");
  await tick(w);
  const m2 = w.mail.sent.find((m) => m.to.includes(inv.manager_email) && /^ESCALATION/.test(m.subject));
  if (!m2) throw new Error("no manager brief was sent");
  return { inv, m2 };
}

/** A manager reply. `chain` is what the client puts in References (a full chain, or just the parent). */
function managerReply(w: World, inv: any, parent: { messageId: string }, text: string, o: Record<string, unknown> = {}) {
  n += 1;
  const messageId = `<mgr${n}@mail.example>`;
  w.mail.deliver({
    messageId, inReplyTo: parent.messageId, references: parent.messageId, from: inv.manager_email, to: AGENT,
    subject: `Re: ESCALATION [${inv.invite_id}]`, bodyText: text, headers: {}, attachments: [], ...o,
  } as any);
  return { messageId };
}

const row = (w: World, id: string) => w.db.invitations.find((i: any) => i.invite_id === id)!;
const esc = (w: World, id: string) => w.db.escalations.find((e: any) => e.invite_id === id);
const creatorMail = (w: World, inv: any) => sentTo(w, inv.creator_email);

describe("manager commands, end to end", () => {
  it("the brief goes to the manager and the thread root is remembered", async () => {
    const w = world();
    const { inv, m2 } = await escalated(w);
    expect(esc(w, inv.invite_id)?.thread_root_message_id).toBe(m2.messageId);
  });

  it("an unverified-sender brief does not read the reason out as a topic in its command menu", async () => {
    const w = world();
    const inv = addInvitation(w);
    reply(w, inv, "Yes, 8000 works", { from: "someone.else@example.com" });
    await tick(w);
    const m2 = w.mail.sent.find((m) => /^ESCALATION/.test(m.subject))!;
    expect(m2.body).not.toMatch(/unverified sender is not possible|follow up on unverified/i);
    expect(m2.body).toMatch(/DECLINE_EXTRA/);
  });

  it("PROCEED with nothing pending tells the manager so and leaves the escalation open (7.5)", async () => {
    const w = world();
    const { inv, m2 } = await escalated(w);
    const before = creatorMail(w, inv).length;
    managerReply(w, inv, m2, "PROCEED");
    await tick(w);
    expect(esc(w, inv.invite_id)?.status).toBe("OPEN");
    expect(row(w, inv.invite_id).escalation_open).toBe(true);
    expect(creatorMail(w, inv)).toHaveLength(before);
    expect(sentTo(w, inv.manager_email).some((m) => /nothing to lock/.test(m.body))).toBe(true);
  });

  it("PROCEED with a pending fee inside the max locks it and confirms", async () => {
    const w = world();
    const { inv, m2 } = await escalated(w);
    row(w, inv.invite_id).pending_fee = 9_000;
    managerReply(w, inv, m2, "PROCEED");
    await tick(w);
    expect(row(w, inv.invite_id).phase).toBe("CONFIRMED");
    expect(row(w, inv.invite_id).locked_fee).toBe(9_000);
    expect(creatorMail(w, inv).some((m) => /9000/.test(m.body) || /9,000/.test(m.body))).toBe(true);
  });

  it("PROCEED can never lock a pending fee above the approved max", async () => {
    const w = world();
    const { inv, m2 } = await escalated(w);
    row(w, inv.invite_id).pending_fee = 50_000;
    managerReply(w, inv, m2, "PROCEED");
    await tick(w);
    expect(row(w, inv.invite_id).locked_fee).toBeNull();
    expect(creatorMail(w, inv).every((m) => !/50000|50,000/.test(m.body))).toBe(true);
  });

  it("DROP declines the invitation and sends the creator nothing", async () => {
    const w = world();
    const { inv, m2 } = await escalated(w);
    const before = creatorMail(w, inv).length;
    managerReply(w, inv, m2, "DROP");
    await tick(w);
    expect(row(w, inv.invite_id).phase).toBe("DECLINED");
    expect(row(w, inv.invite_id).decline_reason).toBe("MANAGER_DROP");
    expect(creatorMail(w, inv).length).toBe(before);
  });

  it("DECLINE_EXTRA tells the creator the offer stands", async () => {
    const w = world();
    const { inv, m2 } = await escalated(w);
    managerReply(w, inv, m2, "DECLINE_EXTRA");
    await tick(w);
    expect(esc(w, inv.invite_id)?.decision).toBe("DECLINE_EXTRA");
    expect(outboxOf(w, inv.invite_id).some((o: any) => o.kind === "T10" && o.status === "SENT")).toBe(true);
  });

  it("HANDLE keeps the escalation open and the agent silent toward the creator", async () => {
    const w = world();
    const { inv, m2 } = await escalated(w);
    managerReply(w, inv, m2, "HANDLE\nI'll take this one myself.");
    await tick(w);
    expect(esc(w, inv.invite_id)?.decision).toBe("HANDLE");
    expect(esc(w, inv.invite_id)?.status).toBe("OPEN");
    const before = creatorMail(w, inv).length;
    reply(w, inv, "Hello? Any update?");
    await tick(w);
    expect(creatorMail(w, inv).length).toBe(before);
  });

  it.each(["Proceed.", "proceed, thanks", "PROCEED!"])("tolerates light punctuation: %j", async (text) => {
    const w = world();
    const { inv, m2 } = await escalated(w);
    row(w, inv.invite_id).pending_fee = 8_000;
    managerReply(w, inv, m2, text);
    await tick(w);
    expect(esc(w, inv.invite_id)?.decision).toBe("PROCEED");
  });

  it("a command only counts once: a second command after PROCEED does nothing", async () => {
    const w = world();
    const { inv, m2 } = await escalated(w);
    row(w, inv.invite_id).pending_fee = 8_000;
    managerReply(w, inv, m2, "PROCEED");
    await tick(w);
    const sent = w.mail.sent.length;
    managerReply(w, inv, m2, "DROP");
    await tick(w);
    expect(row(w, inv.invite_id).phase).not.toBe("DECLINED");
    expect(w.mail.sent.length).toBe(sent);
  });
});

describe("manager commands: threading as real clients produce it", () => {
  it("a message with no command gets the help text, threaded inside the escalation", async () => {
    const w = world();
    const { inv, m2 } = await escalated(w);
    managerReply(w, inv, m2, "sounds good, thanks - looking into it");
    await tick(w);
    const help = w.mail.sent.find((m) => m.to.includes(inv.manager_email) && m !== m2 && /^Re: ESCALATION/.test(m.subject));
    expect(help, "help text sent to the manager").toBeTruthy();
    expect(help!.inReplyTo).toBe(m2.messageId);
    expect(help!.references).toContain(m2.messageId);
  });

  it("REGRESSION: replying to the help text with a command works (full References chain)", async () => {
    const w = world();
    const { inv, m2 } = await escalated(w);
    managerReply(w, inv, m2, "what do I do?");
    await tick(w);
    const help = w.mail.sent.find((m) => m.to.includes(inv.manager_email) && m !== m2 && /^Re: ESCALATION/.test(m.subject))!;
    row(w, inv.invite_id).pending_fee = 8_000;
    managerReply(w, inv, help, "PROCEED", { references: `${help.references} ${help.messageId}` });
    await tick(w);
    expect(esc(w, inv.invite_id)?.decision).toBe("PROCEED");
  });

  it("REGRESSION: replying to the help text works even when the client lists only the parent in References", async () => {
    const w = world();
    const { inv, m2 } = await escalated(w);
    managerReply(w, inv, m2, "what do I do?");
    await tick(w);
    const help = w.mail.sent.find((m) => m.to.includes(inv.manager_email) && m !== m2 && /^Re: ESCALATION/.test(m.subject))!;
    managerReply(w, inv, help, "DROP"); // references = help.messageId only
    await tick(w);
    expect(esc(w, inv.invite_id)?.decision).toBe("DROP");
  });

  it("REGRESSION: replying to the manager's own earlier reply works (parent-only References)", async () => {
    const w = world();
    const { inv, m2 } = await escalated(w);
    const first = managerReply(w, inv, m2, "sounds good, thanks");
    await tick(w);
    managerReply(w, inv, first, "DECLINE_EXTRA");
    await tick(w);
    expect(esc(w, inv.invite_id)?.decision).toBe("DECLINE_EXTRA");
  });
});

describe("manager commands: who is NOT allowed to act", () => {
  it("a command from anyone but the manager, inside the thread, changes nothing", async () => {
    const w = world();
    const { inv, m2 } = await escalated(w);
    managerReply(w, inv, m2, "DROP", { from: "attacker@example.com" });
    await tick(w);
    expect(esc(w, inv.invite_id)?.status).toBe("OPEN");
    expect(row(w, inv.invite_id).phase).not.toBe("DECLINED");
  });

  it("the creator typing PROCEED inside the thread changes nothing", async () => {
    const w = world();
    const { inv, m2 } = await escalated(w);
    managerReply(w, inv, m2, "PROCEED", { from: inv.creator_email });
    await tick(w);
    expect(esc(w, inv.invite_id)?.status).toBe("OPEN");
    expect(esc(w, inv.invite_id)?.decision ?? null).toBeNull();
  });

  it("the manager's command OUTSIDE the escalation thread changes nothing (no authority from content)", async () => {
    const w = world();
    const { inv } = await escalated(w);
    managerReply(w, inv, { messageId: "<unrelated@elsewhere>" }, "DROP");
    await tick(w);
    expect(esc(w, inv.invite_id)?.status).toBe("OPEN");
    expect(row(w, inv.invite_id).phase).not.toBe("DECLINED");
  });

  it("a command with no threading headers at all changes nothing", async () => {
    const w = world();
    const { inv } = await escalated(w);
    managerReply(w, inv, { messageId: "x" }, "DROP", { inReplyTo: undefined, references: undefined });
    await tick(w);
    expect(esc(w, inv.invite_id)?.status).toBe("OPEN");
  });

  it("a manager command for invitation A cannot act on invitation B (same manager, different thread)", async () => {
    const w = world();
    const a = await escalated(w);
    const b = await escalated(w);
    managerReply(w, a.inv, a.m2, "DROP");
    await tick(w);
    expect(row(w, a.inv.invite_id).phase).toBe("DECLINED");
    expect(row(w, b.inv.invite_id).phase).not.toBe("DECLINED");
    expect(esc(w, b.inv.invite_id)?.status).toBe("OPEN");
  });

  it("a failed-auth manager reply is ignored", async () => {
    const w = world();
    const { inv, m2 } = await escalated(w);
    managerReply(w, inv, m2, "DROP", { headers: { "authentication-results": "mx.google.com; spf=fail smtp.mailfrom=manager@example.com; dmarc=fail header.from=example.com" } });
    await tick(w);
    expect(esc(w, inv.invite_id)?.status).toBe("OPEN");
  });
});
