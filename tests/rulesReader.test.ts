// The rules-only reader is what runs whenever no model is reachable (and is today's production path). Its failure
// direction must always be "ask the creator to confirm", never "confirm a deal they did not agree to". These cases
// came from a live probe of ~120 fresh replies that found, among other things, that "8000 is too low" and
// "I already accepted another brand's offer" were being confirmed as agreement to an 8000 offer.

import { describe, expect, it } from "vitest";
import { addInvitation, blocked, reply, sentTo, tick, world } from "./harness/edgeKit.js";

async function run(text: string, inv: Record<string, unknown> = {}) {
  const w = world();
  const row = addInvitation(w, inv);
  reply(w, row, text);
  await tick(w);
  await tick(w);
  const kinds = w.db.outbox.filter((o: any) => o.invite_id === row.invite_id && o.to.includes(row.creator_email)).map((o: any) => o.kind);
  expect(blocked(w), text).toHaveLength(0);
  return { phase: w.db.invitations[0].phase as string, locked: w.db.invitations[0].locked_fee as number | null, esc: !!w.db.invitations[0].escalation_open, kinds, mail: sentTo(w, row.creator_email) };
}

describe("a message that mentions the offered amount but pushes back is never a confirmation", () => {
  it.each([
    "8000 is too low", "8000 is not enough for me", "Is 8000 negotiable?", "Can you go higher than 8000?", "I won't do it for 8000", "Not for 8000",
    "8000? that's quite low", "8000 only? seems less", "Would 8000 be the best you can do", "is it 8000 for sure", "Yes, 8000 is too low though", "no, 8000 doesn't work",
    "8000 doesn't work for me", "8000 hmm", "8000 lol no", "Could you do more than 8000?", "Thanks for 8000 but I'd rather not", "Is 8000 the final offer?",
  ])("%j", async (text) => {
    const r = await run(text);
    expect(r.phase).not.toBe("CONFIRMED");
    expect(r.locked).toBeNull();
    expect(r.kinds, "no confirmation email may be sent").not.toContain("T02");
  });
});

describe("a 'yes' inside a message that is about something else is never a confirmation", () => {
  it.each([
    "Yes I received your mail, will review and revert", "Yes, got it. Let me check my calendar", "yes it is low", "Yes, that's low", "yes, but not at this price",
    "Done with my shoot for today, will reply tomorrow", "Deal with it", "Yes hello, who are you", "Yes please send me more details first", "yes, tell me more",
    "Accepted my other offer already, sorry", "I already accepted another brand's offer", "deal is off for me", "it's a deal breaker for me",
    "I'm in a meeting, yes will reply later", "Hi, I'm Riya's assistant. Yes 8000 works", "Yes 8000, can I do a story instead of a reel?",
    "Yes 8000, and I'll tag your page + do a free story", "Yes!! 8000 for sure. Also can I bring a friend for the shoot",
  ])("%j", async (text) => {
    const r = await run(text);
    expect(r.phase, text).not.toBe("CONFIRMED");
    expect(r.locked).toBeNull();
    expect(r.kinds, "no confirmation email may be sent").not.toContain("T02");
  });

  it("a changed deliverable count is a counter, not a yes", async () => {
    for (const t of ["Yes, 8000 for 2 reels", "ok 8000 for the three videos", "Sure, 8000 for 2 reels and 3 stories"]) {
      const r = await run(t);
      expect(r.phase, t).not.toBe("CONFIRMED");
    }
    // the same count as offered is fine
    expect((await run("Yes, 8000 for 2 reels", { deliverables: "2 reels" })).phase).toBe("CONFIRMED");
    expect((await run("Yes, 8000 for the 1 reel", { deliverables: "1 reel + 2 stories" })).phase).toBe("CONFIRMED");
  });
});

describe("real acceptances still confirm", () => {
  it.each([
    "Yes, 8000", "Sounds great! Happy to do it for ₹8,000.", "Deal. 8k works for me", "haan theek hai, 8000 mein ho jayega", "Yes I'm in 👍", "Perfect, please go ahead with Rs. 8000/-",
    "yes", "8000", "₹8000 ✅", "I accept", "Yes 8000\n\nRiya | 12k followers | riya@insta.com", "Yes ₹8,000 — sent from my iPhone", "8000 for 1 reel, yes",
    "Yes, 8000 works. Thanks!", "Hi team, yes 8000 works for me. Thanks, Riya", "No problem, yes 8000 is fine",
  ])("%j", async (text) => {
    const r = await run(text);
    expect(r.phase, text).toBe("CONFIRMED");
    expect(r.locked).toBe(8000);
    expect(r.kinds).toEqual(["T02"]);
  });

  it("a yes with a question is answered, then confirmed once they say yes again, not silently confirmed", async () => {
    const r = await run("Yes 8000, when's the deadline?");
    expect(r.phase).not.toBe("CONFIRMED");
    expect(r.kinds).toEqual(["T14"]);
  });
});

describe("declines", () => {
  it.each([
    "No thanks, not interested.", "Can't do it this time, sorry!", "Pass. Too busy this month", "nahi yaar, abhi nahi kar sakti", "I'll pass on this one", "Unable to take this up right now",
    "Not this time, thanks", "Sorry, not for me",
  ])("%j is a decline", async (text) => {
    expect((await run(text)).phase).toBe("DECLINED");
  });

  it("a counter that happens to contain 'can't do it' is not a decline", async () => {
    for (const t of ["I can't do it for 8000, I need 10000", "Can't do it at 8000, my rate is 11000"]) expect((await run(t)).phase, t).not.toBe("DECLINED");
  });
});

describe("questions the agent can answer are answered, not silently escalated", () => {
  it.each(["What exactly are the deliverables?", "What are the deadlines?", "how many reels?", "Which posts do you need?", "What are the fees?", "When do you need the reel by?"])("%j", async (text) => {
    const r = await run(text);
    expect(r.kinds, text).toEqual(["T14"]);
    expect(r.phase).not.toBe("CONFIRMED");
  });
});

describe("counters in the agreed range are still accepted at the creator's number", () => {
  it.each([["I'd need 10000 for this", 10000], ["10k please", 10000], ["my rate is 11,500", 11500], ["Can you do 9500?", 9500], ["Rs 12000 is my fixed rate", 12000]])("%j", async (text, fee) => {
    const r = await run(text as string);
    expect(r.phase).toBe("CONFIRMED");
    expect(r.locked).toBe(fee);
  });
  it("above the ceiling it counters and never confirms", async () => {
    for (const t of ["My rate is 25000", "1.5 lakh is what I charge", "I charge 3 lakhs"]) {
      const r = await run(t);
      expect(r.phase, t).toBe("COUNTERED");
      expect(r.locked).toBeNull();
    }
  });
});
