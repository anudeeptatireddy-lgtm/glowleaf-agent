// Bugs a reviewer found by walking the live evaluation path (28 Dec 2026). Each test is the sequence that broke.

import { describe, expect, it } from "vitest";
import { addInvitation, blocked, cfg, outboxOf, reply, sentTo, tick, world, type World } from "./harness/edgeKit.js";
import { SimMail } from "../src/mail/sim.js";
import { FakeNeonDb } from "./harness/fakeNeon.js";
import { ingestRun } from "../src/ingest/ingestRun.js";
import { decide } from "../src/policy/decide.js";
import { reconcile } from "../src/pipeline/reconcile.js";
import { buildXlsx, CREATORS_HEADER, INVITATIONS_HEADER } from "./harness/workbookBuilder.js";

const row = (w: World, inv: any) => w.db.invitations.find((i: any) => i.invite_id === inv.invite_id)!;
const openEsc = (w: World, inv: any) => w.db.escalations.filter((e: any) => e.invite_id === inv.invite_id && e.status === "OPEN");

async function confirmed(w: World) {
  const inv = addInvitation(w);
  reply(w, inv, "Yes, 8000 works for me");
  await tick(w);
  expect(row(w, inv).phase).toBe("CONFIRMED");
  return inv;
}

describe("a confirmed deal stays confirmed", () => {
  it.each(["Thanks!", "Great, looking forward!", "Awesome, thank you so much.", "Perfect. Will do.", "Sounds good, speak soon"])(
    "%j is recorded and not answered",
    async (text) => {
      const w = world();
      const inv = await confirmed(w);
      const before = w.mail.sent.length;
      reply(w, inv, text);
      await tick(w);
      expect(row(w, inv).phase).toBe("CONFIRMED");
      expect(openEsc(w, inv)).toHaveLength(0);
      expect(w.mail.sent).toHaveLength(before);
    },
  );

  it("a withdrawal goes to the manager instead of closing the deal quietly", async () => {
    const w = world();
    const inv = await confirmed(w);
    reply(w, inv, "Sorry, I can't do this anymore. I'm not interested.");
    await tick(w);
    expect(row(w, inv).phase).toBe("CONFIRMED");
    expect(openEsc(w, inv)).toHaveLength(1);
  });

  it("a bot question after confirming is answered honestly, without asking for another yes", async () => {
    const w = world();
    const inv = await confirmed(w);
    const before = sentTo(w, inv.creator_email).length;
    reply(w, inv, "Wait, are you a bot?");
    await tick(w);
    const mail = sentTo(w, inv.creator_email);
    expect(mail).toHaveLength(before + 1);
    expect(mail.at(-1)!.body).toMatch(/automated assistant/);
    expect(mail.at(-1)!.body).not.toMatch(/reply "Yes/i);
    expect(blocked(w)).toHaveLength(0);
  });

  it("DECLINE_EXTRA on a confirmed deal reaches the creator", async () => {
    const w = world();
    const inv = await confirmed(w);
    reply(w, inv, "Can I get an advance payment?");
    await tick(w);
    const m2 = w.mail.sent.find((m) => /^ESCALATION/.test(m.subject))!;
    w.mail.deliver({
      messageId: "<dx@mgr>", inReplyTo: m2.messageId, references: m2.messageId, from: inv.manager_email, to: "agent@glowleaf.example",
      subject: `Re: ESCALATION [${inv.invite_id}]`, bodyText: "DECLINE_EXTRA", headers: {}, attachments: [],
    } as any);
    await tick(w);
    expect(outboxOf(w, inv.invite_id).find((o: any) => o.kind === "T10")?.status).toBe("SENT");
    expect(row(w, inv).locked_fee).toBe(8_000);
  });
});

describe("closed invitations", () => {
  it("a polite thank-you after a creator declined is not answered with another pitch", async () => {
    const w = world();
    const inv = addInvitation(w, { phase: "DECLINED", decline_reason: "creator_declined" });
    reply(w, inv, "Thanks anyway, all the best!");
    await tick(w);
    expect(sentTo(w, inv.creator_email)).toHaveLength(0);
    expect(row(w, inv).phase).toBe("DECLINED");
  });

  it("a yes more than 24 hours after the close is recorded, not confirmed", async () => {
    const w = world();
    const inv = addInvitation(w, { phase: "NO_RESPONSE", close_at: w.clock.now().toISOString() });
    w.clock.advanceMinutes(25 * 60);
    reply(w, inv, "Yes, 8000");
    await tick(w);
    expect(row(w, inv).phase).toBe("NO_RESPONSE");
  });
});

describe("the late window applies to declines too", () => {
  it("records when a creator declined, and ignores a change of heart two days later", async () => {
    const w = world();
    const inv = addInvitation(w);
    reply(w, inv, "I'd need 18000 for this");
    await tick(w);
    reply(w, inv, "Then 16000 at least");
    await tick(w);
    expect(row(w, inv).phase).toBe("DECLINED");
    expect(row(w, inv).close_at).toBeTruthy();
    w.clock.advanceMinutes(48 * 60);
    reply(w, inv, "Fine, 8000 works");
    await tick(w);
    expect(row(w, inv).phase).toBe("DECLINED");
  });
});

describe("the late window cannot be renewed", () => {
  it("runs from the first close, however often the creator writes back", async () => {
    const w = world();
    const inv = addInvitation(w);
    reply(w, inv, "I'd need 18000 for this");
    await tick(w);
    reply(w, inv, "Then 16000 at least");
    await tick(w);
    const firstClose = row(w, inv).close_at;
    w.clock.advanceMinutes(23 * 60);
    reply(w, inv, "How about 17000?");
    await tick(w);
    expect(row(w, inv).close_at).toBe(firstClose);
    w.clock.advanceMinutes(2 * 60);
    reply(w, inv, "Fine, 8000 works");
    await tick(w);
    expect(row(w, inv).phase).toBe("DECLINED");
  });
});

describe("STOP and unread replies", () => {
  it("a STOP is marked done as it is applied, so reading it again cannot halt a later run", async () => {
    const w = world();
    const inv = addInvitation(w);
    const stop = { messageId: "<stop1@mgr>", from: inv.manager_email, to: "agent@glowleaf.example", subject: "x", bodyText: "STOP", headers: {}, attachments: [] };
    w.mail.deliver(stop as any);
    await tick(w);
    expect(w.db.runs[0].status).toBe("HALTED");
    expect(w.db.messages.find((m: any) => m.message_id_header === "<stop1@mgr>")?.processed_at).toBeTruthy();

    w.db.runs.push({ run_id: "RUN2", uploader: "boss@glowleaf.com", status: "ACTIVE", first_send_at: null, summary_sent_at: null });
    addInvitation(w, { invite_id: "INV-NEW", run_id: "RUN2", phase: "QUEUED" });
    w.mail = new SimMail();
    w.mail.deliver(stop as any);
    await tick(w);
    expect(w.db.runs[1].status).toBe("ACTIVE");
  });

  it("STOP at the back of a slow queue still halts the run in the same tick", async () => {
    const w = world();
    const first = addInvitation(w);
    const second = addInvitation(w);
    const real = Date.now;
    let clock = real();
    Date.now = () => (clock += 20_000); // every look at the time is 20 s later: the budget runs out at once
    try {
      reply(w, first, "Yes, 8000");
      reply(w, second, "Yes, 8000");
      w.mail.deliver({
        messageId: "<stop@mgr>", from: first.manager_email, to: "agent@glowleaf.example", subject: "please", bodyText: "STOP",
        headers: {}, attachments: [],
      } as any);
      await tick(w);
    } finally {
      Date.now = real;
    }
    expect(w.db.runs[0].status).toBe("HALTED");
  });

  it("nobody is closed as silent while replies are still waiting to be read", async () => {
    const w = world();
    const inv = addInvitation(w);
    w.clock.advanceMinutes(61);
    await tick(w); // the reminder
    w.clock.advanceMinutes(106 - 61);
    w.mail.behind = true;
    await tick(w);
    expect(row(w, inv).phase).toBe("OFFERED");
  });
});

describe("after the counter, the offer on the table is the counter", () => {
  async function countered(w: World) {
    const inv = addInvitation(w);
    reply(w, inv, "I'd need 18000 for this");
    await tick(w);
    expect(row(w, inv).phase).toBe("COUNTERED");
    return inv;
  }

  it("the reminder goes out and quotes the counter", async () => {
    const w = world();
    const inv = await countered(w);
    w.clock.advanceMinutes(61);
    await tick(w);
    expect(blocked(w)).toHaveLength(0);
    expect(sentTo(w, inv.creator_email).at(-1)!.body).toMatch(/12,?000/);
  });

  it("an unclear reply then a yes confirms at the counter, not the old fee", async () => {
    const w = world();
    const inv = await countered(w);
    reply(w, inv, "Hmm, sounds interesting");
    await tick(w);
    expect(blocked(w)).toHaveLength(0);
    reply(w, inv, "Yes, that works");
    await tick(w);
    expect(row(w, inv).phase).toBe("CONFIRMED");
    expect(row(w, inv).locked_fee).toBe(12_000);
  });
});

describe("other people's names never block an email", () => {
  it.each(["there", "Om", "Happy", "Will"])("a creator called %j does not block the others' offers", async (name) => {
    const w = world();
    addInvitation(w, { invite_id: "INV-X", creator_name: name, phase: "QUEUED" });
    for (let i = 0; i < 12; i++) addInvitation(w, { invite_id: `INV-${200 + i}`, creator_name: "Riya", phase: "QUEUED" });
    await tick(w);
    expect(blocked(w)).toHaveLength(0);
  });
});

describe("a reply is not lost when a tick dies part-way", () => {
  it("the same message, fetched again, is processed", async () => {
    const w = world();
    const inv = addInvitation(w);
    const real = w.db.client;
    let fail = true;
    w.db.client = (async (text: string, params?: unknown[]) => {
      if (fail && text.includes("INSERT INTO outbox")) {
        fail = false;
        throw new Error("function killed");
      }
      return real(text, params);
    }) as typeof real;

    reply(w, inv, "Yes, 8000", { messageId: "<once@creator>" });
    await tick(w).catch(() => undefined);
    w.mail = new SimMail(); // the sweep hands the same message over again
    reply(w, inv, "Yes, 8000", { messageId: "<once@creator>" });
    w.db.client = real;
    await tick(w);

    expect(row(w, inv).phase).toBe("CONFIRMED");
    expect(sentTo(w, inv.creator_email).some((m) => /8,?000/.test(m.body))).toBe(true);
  });

  it("a send that already reached the Sent folder is not sent twice", async () => {
    const w = world();
    const inv = addInvitation(w, { phase: "QUEUED" });
    await tick(w);
    const sent = w.db.outbox.find((o: any) => o.kind === "T01")!;
    Object.assign(sent, { status: "SENDING", lease_until: w.clock.now().toISOString() }); // killed before the SENT write
    w.clock.advanceMinutes(6);
    await tick(w);
    expect(sentTo(w, inv.creator_email)).toHaveLength(1);
    expect(sent.status).toBe("SENT");
  });
});

describe("an acceptance with an extra ask", () => {
  it("parks the offer as the fee to lock when the reading says yes but names no figure", () => {
    const inv = {
      phase: "OFFERED", standardFee: 8_000, maxFee: 12_000, offerFee: 8_000, lockedFee: null, pendingFee: null, escalationOpen: false,
      countersSent: 0, clarificationsSent: 0, remindersSent: 0, holdsSent: 0, outboundCount: 1, condolenceSent: false, calmCloseSent: false,
    } as const;
    const reading = {
      feeStance: "AGREES_TO_OFFER", resolvedAmount: null, conditional: false, pricingStructure: "SINGLE_TOTAL",
      uncoveredTopics: ["ADVANCE_PAYMENT"], signals: new Set(), senderVerified: true, sourceKind: "human",
    } as const;
    expect(decide({ ...inv }, { ...reading, uncoveredTopics: [...reading.uncoveredTopics], signals: new Set() })).toContainEqual({ type: "PARK_PENDING_FEE", fee: 8_000 });
  });
});

describe("re-uploading a roster with one new row while the run is open", () => {
  const config = { minLeadDays: 2, feeHardMax: 500000, maxToStdRatio: 3, maxInvitations: 50, mailUser: "agent@glowleaf.example" };
  const file = (ids: [string, string][]) =>
    buildXlsx({
      Creators: [CREATORS_HEADER, ...ids.map(([, c]) => [c, "Riya", `${c.toLowerCase()}@example.com`, "beauty", 10000, 14000])],
      Invitations: [INVITATIONS_HEADER, ...ids.map(([i, c]) => [i, c, "Launch", "1 reel", "2026-12-20", "manager@example.com"])],
    });

  it("invites only the new creator instead of blocking the whole file", async () => {
    const db = new FakeNeonDb();
    const now = new Date("2026-12-01T00:00:00Z");
    await ingestRun({ client: db.client, fileBuffer: file([["INV-001", "C001"]]), uploader: "a@x.com", now, config });
    const again = await ingestRun({ client: db.client, fileBuffer: file([["INV-001", "C001"], ["INV-002", "C002"]]), uploader: "a@x.com", now, config });
    expect(again.kind).toBe("ACCEPTED");
    if (again.kind === "ACCEPTED") expect(again.acceptedInviteIds).toEqual(["INV-002"]);
  });
});

function managerSays(w: World, inv: any, text: string, id: string) {
  const m2 = w.mail.sent.find((m) => /^ESCALATION/.test(m.subject) && m.subject.includes(inv.invite_id))!;
  w.mail.deliver({
    messageId: id, inReplyTo: m2.messageId, references: m2.messageId, from: inv.manager_email, to: "agent@glowleaf.example",
    subject: `Re: ESCALATION [${inv.invite_id}]`, bodyText: text, headers: {}, attachments: [],
  } as any);
}
const reports = (w: World, subject: string, to: string) => w.mail.sent.filter((m) => m.subject === subject && m.to === to);

describe("PROCEED on a confirmed deal", () => {
  it("approves the follow-up and leaves it confirmed at the same fee", async () => {
    const w = world();
    const inv = await confirmed(w);
    reply(w, inv, "Can I get an advance payment?");
    await tick(w);
    managerSays(w, inv, "PROCEED", "<p1@mgr>");
    await tick(w);
    expect(row(w, inv).escalation_open).toBe(false);
    expect(row(w, inv).phase).toBe("CONFIRMED");
    expect(row(w, inv).locked_fee).toBe(8_000);
    expect(outboxOf(w, inv.invite_id).find((o: any) => o.kind === "T09")?.status).toBe("SENT");
  });
});

describe("the summary and what changes after it", () => {
  it("goes out as soon as everyone has answered, without waiting two hours", async () => {
    const w = world();
    const inv = await confirmed(w);
    expect(reports(w, "Creator outreach summary", inv.manager_email)).toHaveLength(1);
  });

  it("waits for the deadline while a manager decision is open", async () => {
    const w = world();
    const inv = addInvitation(w);
    reply(w, inv, "Can you do exclusivity for 3 months?");
    await tick(w);
    expect(reports(w, "Creator outreach summary", inv.manager_email)).toHaveLength(0);
  });

  it("sends an update when a line changes after the summary, once", async () => {
    const w = world();
    const inv = addInvitation(w);
    w.clock.advanceMinutes(125);
    await tick(w);
    expect(reports(w, "Creator outreach summary", inv.manager_email)).toHaveLength(1);
    reply(w, inv, "Sorry for the delay. Yes, 8000 works");
    await tick(w);
    await tick(w);
    const updates = reports(w, "Creator outreach update", inv.manager_email);
    expect(updates.map((m) => m.body)).toEqual([`${inv.invite_id} | CONFIRMED | 8000`]);
    expect(blocked(w)).toHaveLength(0);
  });
});

describe("a late question", () => {
  it("is answered, because the invitation reopens", async () => {
    const w = world();
    const inv = addInvitation(w, { phase: "NO_RESPONSE", close_at: w.clock.now().toISOString() });
    reply(w, inv, "When is the deadline?");
    await tick(w);
    expect(sentTo(w, inv.creator_email)).toHaveLength(1);
    expect(row(w, inv).phase).toBe("OFFERED");
    expect(blocked(w)).toHaveLength(0);
  });
});

describe("two questions of the same kind", () => {
  it("both get an answer", async () => {
    const w = world();
    const inv = addInvitation(w);
    reply(w, inv, "When is the deadline?");
    await tick(w);
    reply(w, inv, "What are the deliverables again?");
    await tick(w);
    expect(sentTo(w, inv.creator_email)).toHaveLength(2);
  });
});

describe("a manager's STOP", () => {
  it("is confirmed to them even when only the roster names them", async () => {
    const w = world();
    addInvitation(w, { manager_email: "boss@brand.example.org" });
    w.mail.deliver({
      messageId: "<s9@mgr>", from: "boss@brand.example.org", to: "agent@glowleaf.example", subject: "stop", bodyText: "STOP", headers: {}, attachments: [],
    } as any);
    await tick(w, { ...cfg, trustRoster: true });
    expect(w.mail.sent.map((m) => m.to)).toContain("boss@brand.example.org");
  });
});

describe("STOP after an early summary", () => {
  it("still halts the run, so a late question gets no answer", async () => {
    const w = world();
    const inv = await confirmed(w);
    expect(w.db.runs[0].status).toBe("SUMMARISED");
    w.mail.deliver({ messageId: "<s5@mgr>", from: inv.manager_email, to: "agent@glowleaf.example", subject: "x", bodyText: "STOP", headers: {}, attachments: [] } as any);
    await tick(w);
    expect(w.db.runs[0].status).toBe("HALTED");
    const before = sentTo(w, inv.creator_email).length;
    reply(w, inv, "When is the deadline?");
    await tick(w);
    expect(sentTo(w, inv.creator_email)).toHaveLength(before);
  });
});

describe("a withdrawal behind an open extra-term question", () => {
  it("is told to the manager, and PROCEED then does not send 'we're confirmed'", async () => {
    const w = world();
    const inv = await confirmed(w);
    reply(w, inv, "Can I get an advance payment?");
    await tick(w);
    reply(w, inv, "Actually I'm not interested anymore, I can't do this.");
    await tick(w);
    expect(sentTo(w, inv.manager_email).some((m) => /Something new on this one/.test(m.body))).toBe(true);
    managerSays(w, inv, "PROCEED", "<p9@mgr>");
    await tick(w);
    expect(row(w, inv).escalation_open).toBe(true);
    expect(outboxOf(w, inv.invite_id).some((o: any) => o.kind === "T09")).toBe(false);
  });
});

describe("a reopened invitation", () => {
  it("lapses with the same 24-hour window it was reopened in", async () => {
    const w = world();
    const inv = addInvitation(w, { phase: "NO_RESPONSE", close_at: w.clock.now().toISOString() });
    reply(w, inv, "When is the deadline?");
    await tick(w);
    expect(row(w, inv).phase).toBe("OFFERED");
    w.clock.advanceMinutes(25 * 60);
    reply(w, inv, "Yes, 8000");
    await tick(w);
    expect(row(w, inv).locked_fee).toBeNull();
  });
});

describe("PROCEED after the creator has pulled out", () => {
  it("never confirms a creator who declined while a question was still open", async () => {
    const w = world();
    const inv = addInvitation(w);
    reply(w, inv, "Can you do exclusivity for 3 months?");
    await tick(w);
    row(w, inv).pending_fee = 8_000;
    reply(w, inv, "Actually no thanks, I'm not interested.");
    await tick(w);
    expect(row(w, inv).phase).toBe("DECLINED");
    expect(row(w, inv).pending_fee).toBeNull();
    managerSays(w, inv, "PROCEED", "<p8@mgr>");
    await tick(w);
    expect(row(w, inv).phase).toBe("DECLINED");
    expect(row(w, inv).locked_fee).toBeNull();
    expect(sentTo(w, inv.manager_email).some((m) => /already closed/.test(m.body))).toBe(true);
  });
});

describe("a parked fee the creator has moved on from", () => {
  async function parked(w: World) {
    const inv = addInvitation(w);
    reply(w, inv, "Can you do exclusivity for 3 months?");
    await tick(w);
    row(w, inv).pending_fee = 8_000; // they had accepted the offer alongside the question
    return inv;
  }

  it.each([
    "Actually I'd need 18000 for this",
    "Maybe 9000 or 10000, not sure yet",
    "Hmm, that's too low for me",
    "Actually my fee is 9000 USD",
    "I have been thinking about this a lot over the weekend and honestly, after speaking to a few people, 9500 is where I would need to be",
  ])("%j drops it, so PROCEED cannot lock the old figure", async (text) => {
    const w = world();
    const inv = await parked(w);
    reply(w, inv, text);
    await tick(w);
    expect(row(w, inv).pending_fee).toBeNull();
    managerSays(w, inv, "PROCEED", "<p7@mgr>");
    await tick(w);
    expect(row(w, inv).locked_fee).toBeNull();
  });

  it("drops it when the model saw a counter that names no figure", () => {
    const reading = reconcile({
      cleanText: "I'd want double that", offerOnTable: 8_000, senderVerified: true, sourceKind: "human",
      model: { feeStance: "PROPOSES_FEE", amountCandidateId: null, evidence: "double that", signals: [], uncoveredTopics: [], conditional: false, pricingStructure: "SINGLE_TOTAL" } as any,
    });
    expect(reading.disturbsAgreement).toBe(true);
  });

  it("drops it even when a model reads two figures as taking no position", () => {
    const reading = reconcile({
      cleanText: "Maybe 9000 or 10000", offerOnTable: 8_000, senderVerified: true, sourceKind: "human",
      model: { feeStance: "NO_FEE_POSITION", amountCandidateId: null, evidence: "", signals: [], uncoveredTopics: [], conditional: false, pricingStructure: "SINGLE_TOTAL" } as any,
    });
    expect(reading.disturbsAgreement).toBe(true);
  });

  it("small talk leaves it in place", async () => {
    const w = world();
    const inv = await parked(w);
    reply(w, inv, "Thanks, looking forward to hearing from you");
    await tick(w);
    expect(row(w, inv).pending_fee).toBe(8_000);
  });
});

describe("curly apostrophes, as phones type them", () => {
  it("I’m in confirms like I'm in", async () => {
    const w = world();
    const inv = addInvitation(w);
    reply(w, inv, "I\u2019m in");
    await tick(w);
    expect(row(w, inv).phase).toBe("CONFIRMED");
  });

  it("I can’t after confirming reaches the manager", async () => {
    const w = world();
    const inv = await confirmed(w);
    reply(w, inv, "Sorry, I can\u2019t do this anymore. I\u2019m not interested.");
    await tick(w);
    expect(openEsc(w, inv)).toHaveLength(1);
  });
});
