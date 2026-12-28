// What breaks when a tick dies part-way, a reply backlog builds up, or roster text is unusual (second review, 28 Dec 2026).

import { describe, expect, it } from "vitest";
import { addInvitation, blocked, cfg, outboxOf, reply, sentTo, tick, world, type World } from "./harness/edgeKit.js";
import { enqueueOutbox } from "../src/outbound/outbox.js";

const row = (w: World, inv: any) => w.db.invitations.find((i: any) => i.invite_id === inv.invite_id)!;

/** A mailbox that, like IMAP, hands a message out again until the agent says it is done with it. */
function durableMail(w: World) {
  const inbox: any[] = [];
  const done = new Set<unknown>();
  Object.assign(w.mail, {
    deliver: (m: any) => void inbox.push(m),
    fetchNew: async () => inbox.filter((m) => !done.has(m.messageId)).map((m) => ({ ...m, cursorToken: m.messageId })),
    confirmProcessed: async (token: unknown) => void done.add(token),
  });
  return { done };
}

/** Makes the database fail on statements starting with `prefix`, `times` times. */
function failOn(w: World, prefix: string, times = 1) {
  const real = w.db.client;
  let left = times;
  (w.db as any).client = async (text: string, params?: unknown[]) => {
    if (left > 0 && text.replace(/\s+/g, " ").trim().startsWith(prefix)) {
      left--;
      throw new Error("database unavailable");
    }
    return real(text, params);
  };
}

describe("the guard does not block mail that has to go out", () => {
  it("sends a validation report that quotes a rule containing >=", async () => {
    const w = world();
    await enqueueOutbox(w.db.client, {
      inviteId: null, kind: "M1", to: "boss@glowleaf.com", subject: "Roster problems",
      body: "Row 3: Set max_fee >= standard_fee.", idempotencyKey: "RUN1:M1",
    });
    await tick(w);
    expect(blocked(w)).toHaveLength(0);
    expect(sentTo(w, "boss@glowleaf.com")).toHaveLength(1);
  });

  it("sends the offer for a detailed brief", async () => {
    const w = world();
    const inv = addInvitation(w, { phase: "QUEUED", deliverables: Array.from({ length: 80 }, (_, i) => `item${i}`).join(" ") });
    await tick(w);
    expect(blocked(w)).toHaveLength(0);
    expect(sentTo(w, inv.creator_email)).toHaveLength(1);
  });

  it("still refuses a mail padded past 400 words by the roster", async () => {
    const w = world();
    const inv = addInvitation(w, { phase: "QUEUED", deliverables: Array.from({ length: 500 }, (_, i) => `item${i}`).join(" ") });
    await tick(w);
    expect(sentTo(w, inv.creator_email)).toHaveLength(0);
  });

  it("holds mail over the daily quota and sends it later", async () => {
    const w = world();
    const inv = addInvitation(w, { phase: "QUEUED" });
    await tick(w, { ...cfg, sendQuotaStop: 0 });
    expect(outboxOf(w, inv.invite_id)[0].status).toBe("PENDING");
    await tick(w);
    expect(sentTo(w, inv.creator_email)).toHaveLength(1);
  });
});

describe("a tick that dies part-way loses nothing", () => {
  it("leaves an invitation queued when its offer could not be queued", async () => {
    const w = world();
    const inv = addInvitation(w, { phase: "QUEUED" });
    failOn(w, "INSERT INTO outbox");
    await expect(tick(w)).rejects.toThrow();
    expect(row(w, inv).phase).toBe("QUEUED");
    await tick(w);
    expect(row(w, inv).phase).toBe("OFFERED");
    expect(sentTo(w, inv.creator_email)).toHaveLength(1);
  });

  it("reads a reply again when applying it failed, and answers it once", async () => {
    const w = world();
    const { done } = durableMail(w);
    const inv = addInvitation(w);
    reply(w, inv, "Yes, 8000 works for me");
    failOn(w, "UPDATE invitations SET phase = COALESCE");
    await expect(tick(w)).rejects.toThrow();
    expect(done.size).toBe(0);
    await tick(w);
    expect(row(w, inv).phase).toBe("CONFIRMED");
    expect(sentTo(w, inv.creator_email)).toHaveLength(1);
    expect(done.size).toBe(1);
  });

  it("sets a reply aside after three failures and tells the operator", async () => {
    const w = world();
    const { done } = durableMail(w);
    const inv = addInvitation(w);
    reply(w, inv, "Yes, 8000 works for me");
    failOn(w, "UPDATE invitations SET phase = COALESCE", 4);
    for (let i = 0; i < 4; i++) await tick(w).catch(() => undefined);
    await tick(w);
    expect(done.size).toBe(1);
    expect(sentTo(w, "operator@glowleaf.example").some((m) => /could not be processed/i.test(m.subject))).toBe(true);
  });

  it("applies a manager's command again when the creator's email could not be queued", async () => {
    const w = world();
    durableMail(w);
    const inv = addInvitation(w);
    reply(w, inv, "Yes, 8000 works for me");
    await tick(w);
    reply(w, inv, "Can I get an advance payment?");
    await tick(w);
    const m2 = w.mail.sent.find((m) => /^ESCALATION/.test(m.subject))!;
    w.mail.deliver({
      messageId: "<dx-outage@mgr>", inReplyTo: m2.messageId, references: m2.messageId, from: inv.manager_email,
      to: "agent@glowleaf.example", subject: `Re: ESCALATION [${inv.invite_id}]`, bodyText: "DECLINE_EXTRA", headers: {}, attachments: [],
    } as any);
    failOn(w, "INSERT INTO outbox");
    await tick(w);
    expect(w.db.escalations.filter((e: any) => e.status === "OPEN")).toHaveLength(1);
    await tick(w);
    expect(w.db.escalations.filter((e: any) => e.status === "OPEN")).toHaveLength(0);
    expect(outboxOf(w, inv.invite_id).filter((o: any) => o.kind === "T10")).toHaveLength(1);
  });

  it("marks the run summarised when an earlier tick queued the summary and died", async () => {
    const w = world();
    addInvitation(w);
    w.clock.advanceMinutes(121);
    failOn(w, "UPDATE runs SET status = 'SUMMARISED'");
    await expect(tick(w)).rejects.toThrow();
    await tick(w);
    expect(w.db.runs[0].status).toBe("SUMMARISED");
    expect(sentTo(w, "boss@glowleaf.com")).toHaveLength(1);
  });
});

describe("a retry finishes what the dead tick started", () => {
  it("sends a confirmation that was blocked before the invitation caught up", async () => {
    const w = world();
    const { done } = durableMail(w);
    const inv = addInvitation(w);
    reply(w, inv, "Yes, 8000 works for me");
    failOn(w, "UPDATE invitations SET phase = COALESCE");
    await expect(tick(w)).rejects.toThrow();
    const fetch = w.mail.fetchNew;
    w.mail.fetchNew = async () => {
      throw new Error("mailbox unreachable");
    };
    await tick(w); // flushes the queued confirmation while the invitation still says OFFERED
    w.mail.fetchNew = fetch;
    await tick(w);
    expect(row(w, inv).phase).toBe("CONFIRMED");
    expect(sentTo(w, inv.creator_email)).toHaveLength(1);
    expect(done.size).toBe(1);
  });

  it("sends the manager brief when the first attempt to queue it failed", async () => {
    const w = world();
    durableMail(w);
    const inv = addInvitation(w);
    reply(w, inv, "Can I get an advance payment?");
    failOn(w, "INSERT INTO outbox");
    await expect(tick(w)).rejects.toThrow();
    await tick(w);
    expect(sentTo(w, inv.manager_email).filter((m) => /^ESCALATION/.test(m.subject))).toHaveLength(1);
  });

  it("reports a change that happened between queueing the summary and marking the run", async () => {
    const w = world();
    const inv = addInvitation(w);
    w.clock.advanceMinutes(121);
    failOn(w, "UPDATE runs SET status = 'SUMMARISED'");
    await expect(tick(w)).rejects.toThrow();
    reply(w, inv, "Yes, 8000 works for me");
    await tick(w);
    expect(row(w, inv).phase).toBe("CONFIRMED");
    expect(sentTo(w, "boss@glowleaf.com").some((m) => m.subject === "Creator outreach update")).toBe(true);
  });
});

describe("records", () => {
  it("does not send the summary while replies are still waiting to be read", async () => {
    const w = world();
    addInvitation(w);
    w.clock.advanceMinutes(121);
    w.mail.behind = true;
    await tick(w);
    expect(w.db.runs[0].status).toBe("ACTIVE");
    w.mail.behind = false;
    await tick(w);
    expect(w.db.runs[0].status).toBe("SUMMARISED");
  });

  it("keeps the words and the quote behind a confirmation, and nothing from unrelated mail", async () => {
    const w = world();
    const inv = addInvitation(w);
    reply(w, inv, "Yes, 8000 works for me");
    w.mail.deliver({
      messageId: "<personal@x>", from: "friend@example.com", to: "agent@glowleaf.example", subject: "Dinner",
      bodyText: "private words", headers: {}, attachments: [],
    } as any);
    await tick(w);
    const stored = w.db.messages.filter((m: any) => m.direction === "inbound");
    expect(stored.find((m: any) => m.invite_id === inv.invite_id)!.clean_text).toContain("8000 works");
    expect(stored.find((m: any) => m.message_id_header === "<personal@x>")!.clean_text).toBeUndefined();
    expect(w.db.events).toHaveLength(1);
    expect(w.db.events[0].evidence_json.quote).toContain("8000 works");
    const kept = w.db.messages.filter((m: any) => m.direction === "outbound" && m.clean_text);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.every((m: any) => m.to === inv.creator_email)).toBe(true);
  });
});
