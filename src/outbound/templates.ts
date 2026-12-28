// Creator-facing message catalogue (PRD 9.1, Appendix B). The agent writes
// no prose (3.3, C3): every word here is fixed, only slots vary.

import type { TemplateId } from "../policy/types.js";

export interface RenderedMessage {
  subject: string;
  body: string;
}

export interface CreatorTemplateVars {
  firstName: string;
  campaign: string;
  deliverables: string;
  deadline: string; // "15 December 2026"
  offer?: string; // "₹10,000"
  ask?: string;
  bestOffer?: string;
  fee?: string;
  replyBy?: string; // "4:30 pm"
  topicLabel?: string;
  campaignList?: string;
  inviteId: string;
  name: string; // for subject, may differ from firstName when blank -> "there"
  /** The deal is already locked: nothing may ask the creator to say yes again. */
  confirmed?: boolean;
}

const BUDGET_FIELD: Record<TemplateId, "clarification" | "reminder" | "counter" | "hold" | "none"> = {
  T02: "none",
  T04: "counter",
  T05: "none",
  T06: "clarification",
  T06b: "clarification",
  T06c: "clarification",
  T06d: "clarification",
  T08: "hold",
  T11: "none",
  T12: "none",
  T13: "none",
  T14: "none",
  T15: "none",
};

/**
 * Which phase a template is consistent with at guard time (G3). Section 6
 * requires the phase transition and the outbox row to commit in the same
 * transaction as each other — i.e. before the actual send — so by the time
 * the guard re-reads the invitation (11.1's "re-reads at send time"), the
 * phase has *already* moved to the template's resulting phase. This table
 * is therefore the post-transition phase (matching 7.1's phase meanings —
 * "OFFERED: offer sent", "CLARIFYING: the one clarification sent", etc.),
 * not the pre-condition phase the 9.1 "sent when" column describes in
 * prose.
 */
export const ALLOWED_PHASES: Record<string, string[]> = {
  T01: ["OFFERED"],
  T02: ["CONFIRMED"],
  T04: ["COUNTERED"],
  T05: ["DECLINED"],
  T06: ["CLARIFYING"],
  T06b: ["CLARIFYING"],
  T06c: ["CLARIFYING"],
  T06d: ["CLARIFYING"],
  T07: ["OFFERED", "CLARIFYING", "COUNTERED"], // no phase change
  T08: ["OFFERED", "CLARIFYING", "COUNTERED", "CONFIRMED"], // no definitive change
  T09: ["CONFIRMED"],
  T10: ["OFFERED", "CLARIFYING", "COUNTERED", "CONFIRMED"], // returns to normal negotiation; a confirmed deal stays confirmed
  T11: ["DECLINED"],
  T12: ["OFFERED", "CLARIFYING", "COUNTERED", "CONFIRMED"], // no required change
  T13: ["OFFERED", "CLARIFYING", "COUNTERED", "CONFIRMED"],
  T14: ["OFFERED", "CLARIFYING", "COUNTERED", "CONFIRMED"],
  T15: ["OFFERED", "CLARIFYING", "COUNTERED"],
};

export function budgetFieldFor(template: string): "clarification" | "reminder" | "counter" | "hold" | "none" {
  if (template === "T07") return "reminder";
  return BUDGET_FIELD[template as TemplateId] ?? "none";
}

/** T04/T05 are the only templates allowed to mention max_fee (as "best offer"); G4 checks this. */
export function maxFeeAllowedIn(template: string): boolean {
  return template === "T04" || template === "T05";
}

// ---------------------------------------------------------------------------
// Voice. The agent still writes no free prose (3.3, C3): every sentence below is
// fixed and reviewed. What varies is only WHICH reviewed phrasing a given creator
// gets, chosen by a hash of (invite, template), so a retry or a replay always
// renders the identical email, while two creators do not receive identical text.
// Nothing here may use a word on the guard's banned list (maximum, max, ceiling,
// cap, limit, budget, approved, up to, stretch, roster), a rupee figure other than
// the ones passed in, a URL, or more than ~120 words (G4, G5, G9).
// ---------------------------------------------------------------------------

function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function pick<T>(seed: string, salt: string, options: readonly T[]): T {
  return options[hash(`${seed}|${salt}`) % options.length];
}

const TITLES = new Set(["dr", "dr.", "mr", "mr.", "mrs", "mrs.", "ms", "ms.", "miss", "prof", "prof.", "shri", "smt", "smt.", "sir"]);

function nameCase(token: string): string {
  const letters = token.replace(/[^\p{L}]/gu, "");
  if (letters.length > 1 && (letters === letters.toUpperCase() || letters === letters.toLowerCase())) {
    return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
  }
  return token;
}

/**
 * How a person would greet this creator: "Riya Sharma" -> "Riya", "Dr. Anu Rao" -> "Anu".
 * A longer name ("Glow With Anu") is more likely a channel than a person, so it is kept whole.
 * Whatever this returns is roster text, and the guard treats it as such (see rosterText).
 */
export function friendlyFirstName(raw: string | null | undefined): string {
  const tokens = String(raw ?? "").trim().split(/\s+/).filter(Boolean);
  while (tokens.length > 1 && TITLES.has(tokens[0].toLowerCase())) tokens.shift();
  if (tokens.length === 0) return "there";
  if (tokens.length <= 2) return nameCase(tokens[0]);
  return tokens.map(nameCase).join(" ");
}

/** "8000" -> "8,000", "120000" -> "1,20,000". Anything that is not a plain whole number is left alone. */
export function formatRupees(amount: string | number | undefined): string {
  const s = String(amount ?? "").trim();
  return /^\d+$/.test(s) ? Number(s).toLocaleString("en-IN") : s;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/**
 * A deadline as a person writes it: "15 January 2027". The database hands back a JS Date for a
 * date column, and String(date) is "Fri Jan 15 2027 00:00:00 GMT+0000 (Coordinated Universal Time)",
 * which is what creators were being sent.
 */
export function formatDeadline(raw: unknown): string {
  const longDate = (d: Date, local: boolean) =>
    local ? `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}` : `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    return longDate(raw, raw.getHours() === 0 && raw.getMinutes() === 0);
  }
  const s = String(raw ?? "").trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (iso) return `${Number(iso[3])} ${MONTHS[Number(iso[2]) - 1]} ${iso[1]}`;
  if (/\b(GMT|UTC)\b/.test(s)) {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) return longDate(d, d.getHours() === 0 && d.getMinutes() === 0);
  }
  return s;
}

const GREETINGS = ["Hi", "Hi", "Hello", "Hey"] as const;
const SIGNOFFS = ["Thanks,", "Best,", "Warmly,", "Cheers,"] as const;
const WARM_SIGNOFFS = ["All the best,", "Best wishes,", "Warmly,"] as const;
const SOFT_SIGNOFFS = ["Warmly,", "Take care,"] as const;

/** The sign-off block at the end of a body, so a clause can be slotted in just above it. */
const SIGNOFF_RE = /\n\n(?:[A-Z][A-Za-z ]*,\n)?Team Glowleaf$/;

export function insertBeforeSignoff(body: string, clause: string): string {
  return SIGNOFF_RE.test(body) ? body.replace(SIGNOFF_RE, (tail) => `\n\n${clause}${tail}`) : `${body}\n\n${clause}`;
}

/**
 * Puts one short personal sentence (see src/reading/ack.ts, already validated) directly under the greeting.
 * Returns the body unchanged when there is no greeting line to sit under or the email would get long enough to
 * crowd the guard's 120-word limit.
 */
export function withAck(body: string, ack: string | null | undefined): string {
  if (!ack) return body;
  const m = /^([^\n]{1,80},)\n\n/.exec(body);
  if (!m) return body;
  const out = `${m[1]}\n\n${ack}\n\n${body.slice(m[0].length)}`;
  return out.trim().split(/\s+/).length > 105 ? body : out;
}

type Tone = "normal" | "warm" | "soft";

function frame(v: { firstName: string; inviteId: string }, id: string, paragraphs: string, tone: Tone = "normal", opts: { greeting?: boolean } = {}): string {
  const seed = `${v.inviteId}|${id}`;
  const who = friendlyFirstName(v.firstName);
  const greet = opts.greeting === false ? "" : `${pick(seed, "greet", GREETINGS)} ${who},\n\n`;
  const sign = pick(seed, "sign", tone === "warm" ? WARM_SIGNOFFS : tone === "soft" ? SOFT_SIGNOFFS : SIGNOFFS);
  return `${greet}${paragraphs}\n\n${sign}\nTeam Glowleaf`;
}

/** How a hold/decline note refers to what the creator raised. null = nothing specific worth repeating back. */
const TOPIC_PHRASES: Record<string, string | null> = {
  exclusivity: "exclusivity",
  "usage rights": "usage rights",
  "advance or payment terms": "payment terms",
  "deadline change": "the deadline change",
  "deliverable change": "the change to the deliverables",
  "contract or legal doc": "the contract",
  "barter or free": "barter or free products",
  "long term": "a longer-term arrangement",
  "tax term": "tax terms",
  "scope change": "the change in scope",
  "payment route": "the payment details",
  "the fee change": "the fee change",
};

function topicPhrase(label: string | undefined): string | null {
  const key = String(label ?? "").trim().toLowerCase();
  if (key in TOPIC_PHRASES) return TOPIC_PHRASES[key];
  return null; // an internal reason (unverified sender, legal, agent error...) is never read back to a creator
}

export function creatorSubject(vars: CreatorTemplateVars, isReply: boolean): string {
  const base = `[${vars.inviteId}] Glowleaf x ${vars.name}: ${vars.campaign}`;
  return isReply ? `Re: ${base}` : base;
}

interface Slots {
  who: string;
  offer: string;
  fee: string;
  ask: string;
  best: string;
  deliverables: string;
  deadline: string;
  campaign: string;
}

function slots(v: CreatorTemplateVars): Slots {
  return {
    who: friendlyFirstName(v.firstName),
    offer: formatRupees(v.offer),
    fee: formatRupees(v.fee),
    ask: formatRupees(v.ask),
    best: formatRupees(v.bestOffer),
    deliverables: v.deliverables,
    deadline: formatDeadline(v.deadline),
    campaign: v.campaign,
  };
}

export function renderCreatorTemplate(id: TemplateId, v: CreatorTemplateVars): RenderedMessage {
  // TemplateId never includes "T01" (it has its own renderT01, below) or
  // T07/T09/T10 (likewise) — everything this function renders is a reply.
  const subject = creatorSubject(v, true);
  const seed = `${v.inviteId}|${id}`;
  const s = slots(v);
  let body: string;

  switch (id) {
    case "T02":
      body = frame(
        v,
        id,
        pick(seed, "body", [
          `Wonderful, we're all set! That's ₹${s.fee} for ${s.deliverables} on ${s.campaign}, going live by ${s.deadline}.\n\nIf anything there doesn't match what you had in mind, just reply and tell us. Our team will be in touch soon with next steps.`,
          `Great, thank you! We've got you down for ${s.deliverables} on ${s.campaign} at ₹${s.fee}, posted by ${s.deadline}.\n\nIf something looks off, reply and let us know. Our team will follow up with the next steps shortly.`,
          `Perfect, that's agreed: ₹${s.fee} for ${s.deliverables} on ${s.campaign}, live by ${s.deadline}.\n\nShout if any of that isn't how you remember it. Someone from our team will be in touch about next steps.`,
        ]),
      );
      break;
    case "T04":
      body = frame(
        v,
        id,
        pick(seed, "body", [
          `Thanks for sharing your rate. We can't do ₹${s.ask} on this one, but the best we can offer is ₹${s.best} for ${s.deliverables}, posted by ${s.deadline}.\n\nIf that works for you, reply "Yes, ₹${s.best}" and we'll confirm right away.`,
          `Appreciate you being upfront about your rate. ₹${s.ask} is a bit above what we can do here. Our best offer is ₹${s.best} for ${s.deliverables}, with posting by ${s.deadline}.\n\nIf you're happy with that, just reply "Yes, ₹${s.best}" and we'll get it confirmed.`,
          `Thanks for coming back to us with that. ₹${s.ask} is more than we're able to offer for this campaign, so the best we can do is ₹${s.best} for ${s.deliverables}, by ${s.deadline}.\n\nIf that sounds fair, reply "Yes, ₹${s.best}" and we'll lock it in.`,
        ]),
      );
      break;
    case "T05":
      body = frame(
        v,
        id,
        pick(seed, "body", [
          `Thanks for thinking it over. We aren't able to go beyond ₹${s.best} on this one, so we'll leave it here. We'd love to work together another time, and we wish you all the best with your content.`,
          `Totally understand. ₹${s.best} is as far as we can go on this campaign, so we'll step back for now. Thank you for your time, and best of luck with everything you're creating.`,
        ]),
        "warm",
      );
      break;
    case "T06":
      body = frame(
        v,
        id,
        pick(seed, "body", [
          `Thanks for getting back to us so quickly. Just so we're on the same page: are you happy with ${s.deliverables} for ₹${s.offer}, posted by ${s.deadline}? A quick "Yes, ₹${s.offer}" is all we need to confirm.`,
          `Thanks for the reply! Before we lock anything in, can you confirm you're good with ₹${s.offer} for ${s.deliverables}, posting by ${s.deadline}? Reply "Yes, ₹${s.offer}" and we're set.`,
          `Appreciate the reply. To make sure we've understood you correctly: ₹${s.offer} for ${s.deliverables}, live by ${s.deadline}. Does that work for you? A simple "Yes, ₹${s.offer}" will do.`,
        ]),
      );
      break;
    case "T06b":
      body = frame(
        v,
        id,
        pick(seed, "body", [
          `Thanks for your reply. We want to make sure we read it right. Could you tell us the single total fee you have in mind for ${s.deliverables}, in rupees?`,
          `Thanks for getting back to us. So we don't get it wrong, what's the one total fee, in rupees, you'd like for ${s.deliverables}?`,
          `Appreciate the reply! To avoid any mix-up, could you share your fee as one total amount in rupees for ${s.deliverables}?`,
        ]),
      );
      break;
    case "T06c":
      body = frame(
        v,
        id,
        pick(seed, "body", [
          `Thanks for your message. We have a few things going with you right now (${v.campaignList}), so which one are you replying about?`,
          `Thanks for writing in! Just so we match this up properly, which of these collaborations is your message about: ${v.campaignList}?`,
        ]),
      );
      break;
    case "T06d":
      body = frame(
        v,
        id,
        pick(seed, "body", [
          `Thanks for your reply. Could you give us a single total fee for ${s.deliverables}, instead of a rate per item? That makes it easier for us to take forward.`,
          `Thanks for getting back to us. We'd need one total fee for ${s.deliverables} rather than a price for each item. What total did you have in mind?`,
        ]),
      );
      break;
    case "T11":
      body = frame(
        v,
        id,
        pick(seed, "body", [
          `Understood, and thanks for letting us know. We'll close this out on our side. If things change, we'd be glad to hear from you.`,
          `No problem at all. Thanks for your time, and we'll leave it here.`,
        ]),
        "warm",
      );
      break;
    case "T12":
      body = frame(
        v,
        id,
        pick(seed, "body", [
          `We're so sorry to hear this. Please don't worry about anything on our side, and take all the time you need. There's nothing for you to do right now.`,
          `We're very sorry to hear this. There's nothing you need to do on our end, so please take whatever time you need.`,
        ]),
        "soft",
      );
      break;
    case "T13":
      if (v.confirmed) {
        body = frame(v, id, `Good question. I'm an automated assistant working with the Glowleaf team, and a person from the team can step in whenever you need one.\n\nWe're all confirmed: ₹${s.offer} for ${s.deliverables}, posted by ${s.deadline}.`);
        break;
      }
      body = frame(
        v,
        id,
        pick(seed, "body", [
          `Good question. I'm an automated assistant working with the Glowleaf team, and a person from the team can step in on anything beyond this offer.\n\nOn the offer itself: ₹${s.offer} for ${s.deliverables}, posted by ${s.deadline}. If that works, reply "Yes, ₹${s.offer}".`,
          `Fair thing to ask! Yes, I'm an automated assistant helping the Glowleaf team with these emails, and a person from the team can step in on anything beyond the offer.\n\nThe offer is ₹${s.offer} for ${s.deliverables}, posted by ${s.deadline}. Reply "Yes, ₹${s.offer}" if you're happy with it.`,
        ]),
      );
      break;
    case "T14":
      if (v.confirmed) {
        body = frame(v, id, `Happy to clarify. We're confirmed for ${s.deliverables}, posted by ${s.deadline}, at ₹${s.offer}. There's nothing more you need to reply with.`);
        break;
      }
      body = frame(
        v,
        id,
        pick(seed, "body", [
          `Happy to clarify. It's ${s.deliverables}, posted by ${s.deadline}, and the fee on offer is ₹${s.offer}. If that works for you, just reply "Yes, ₹${s.offer}".`,
          `Sure thing. The details: ${s.deliverables}, going live by ${s.deadline}, for ₹${s.offer}. Reply "Yes, ₹${s.offer}" whenever you're ready to go ahead.`,
        ]),
      );
      break;
    case "T15":
      body = frame(
        v,
        id,
        pick(seed, "body", [
          `We can't share how fees are set or what other creators are paid, but we're always happy to talk about your rate for this campaign. What figure did you have in mind?`,
          `That's not something we're able to share, unfortunately, but we're glad to discuss your own rate for this campaign. What number did you have in mind?`,
        ]),
      );
      break;
    default:
      throw new Error(`renderCreatorTemplate: unhandled template ${id}`);
  }

  return { subject, body };
}

export function renderT01(v: CreatorTemplateVars): RenderedMessage {
  const seed = `${v.inviteId}|T01`;
  const s = slots(v);
  const by = /\bIST\b/i.test(String(v.replyBy)) ? String(v.replyBy) : `${v.replyBy} IST`;
  const who = friendlyFirstName(v.firstName);
  const greet = `${pick(seed, "greet", GREETINGS)} ${who},`;
  const sign = pick(seed, "sign", SIGNOFFS);
  const main = pick(seed, "body", [
    `We'd really like to work with you on ${s.campaign}. The plan is ${s.deliverables}, posted by ${s.deadline}, and we're offering ₹${s.offer} for it.\n\nIf that sounds good, just reply "Yes, ₹${s.offer}" and we'll take it from there. Want to talk it over first? Tell us what figure you had in mind.\n\nIt'd be great to hear back by ${by}.`,
    `Hope you're doing well! We have a collaboration in mind for ${s.campaign}: ${s.deliverables}, live by ${s.deadline}, for ₹${s.offer}.\n\nIf you're in, reply "Yes, ₹${s.offer}" and we'll get started. If you'd like something different, just tell us the figure you have in mind.\n\nCould you let us know by ${by}?`,
    `We'd love to have you on board for ${s.campaign}. We're looking at ${s.deliverables}, posted by ${s.deadline}, for ₹${s.offer}.\n\nHappy to go ahead? Just reply "Yes, ₹${s.offer}" and we'll lock it in. If you'd prefer to discuss, send us the number you're thinking of.\n\nA reply by ${by} would be perfect.`,
  ]);
  return {
    subject: creatorSubject(v, false),
    body: [
      greet,
      "",
      main,
      "",
      sign,
      "Team Glowleaf",
      "",
      "(If you'd rather not hear from us about collaborations, just reply and let us know.)",
    ].join("\n"),
  };
}

export function renderT07(v: CreatorTemplateVars): RenderedMessage {
  const seed = `${v.inviteId}|T07`;
  const s = slots(v);
  return {
    subject: creatorSubject(v, true),
    body: frame(
      v,
      "T07",
      pick(seed, "body", [
        `Just a gentle nudge on the ${s.campaign} offer: ₹${s.offer} for ${s.deliverables}, posted by ${s.deadline}. If it's a yes, reply "Yes, ₹${s.offer}". And if it's not for you, no worries at all.`,
        `Circling back on ${s.campaign} in case it got buried: we're offering ₹${s.offer} for ${s.deliverables}, with posting by ${s.deadline}. Reply "Yes, ₹${s.offer}" if you're in, or let us know if it's not the right fit.`,
        `Following up on our note about ${s.campaign}. The offer is ₹${s.offer} for ${s.deliverables}, posted by ${s.deadline}. Happy to hear a yes, a counter, or a no, whatever suits you.`,
      ]),
    ),
  };
}

/** A sentence for "we noted what you raised; the team will come back; nothing is agreed". Works alone or slotted above a sign-off. */
export function renderT08HoldClause(v: { topicLabel: string; inviteId?: string }): string {
  const seed = `${v.inviteId ?? ""}|T08`;
  const topic = topicPhrase(v.topicLabel);
  if (!topic) {
    return pick(seed, "clause", [
      `Thanks for your message. We've passed it on to our team and they'll come back to you directly. Nothing's been agreed on it yet.`,
      `Thanks for flagging that. Our team will take a look and get back to you, and nothing is agreed on it until they do.`,
    ]);
  }
  return pick(seed, "clause", [
    `On ${topic}: we've passed that on to our team and they'll come back to you. Nothing's agreed on it yet.`,
    `We've noted what you said about ${topic}. Our team will get back to you on it, and nothing is agreed on that until they do.`,
  ]);
}

/** A hold note sent on its own (T08), rather than appended to another template. */
export function renderT08(v: CreatorTemplateVars & { topicLabel: string }): RenderedMessage {
  return {
    subject: creatorSubject(v, true),
    body: frame(v, "T08", renderT08HoldClause({ topicLabel: v.topicLabel, inviteId: v.inviteId })),
  };
}

export function renderT09(v: CreatorTemplateVars): RenderedMessage {
  const seed = `${v.inviteId}|T09`;
  const s = slots(v);
  const about = topicPhrase(v.topicLabel) ?? "the next steps";
  return {
    subject: creatorSubject(v, true),
    body: frame(
      v,
      "T09",
      pick(seed, "body", [
        `Good news: we're confirmed at ₹${s.fee} for ${s.deliverables} on ${s.campaign}, posted by ${s.deadline}. Our team will be in touch with you directly about ${about}.`,
        `All sorted! ₹${s.fee} for ${s.deliverables} on ${s.campaign} is confirmed, with posting by ${s.deadline}. Someone from our team will reach out to you directly about ${about}.`,
      ]),
    ),
  };
}

export function renderT10(v: CreatorTemplateVars): RenderedMessage {
  const seed = `${v.inviteId}|T10`;
  const s = slots(v);
  const what = topicPhrase(v.topicLabel) ?? "that";
  if (v.confirmed) {
    return {
      subject: creatorSubject(v, true),
      body: frame(v, "T10", `Thanks for raising it. We're not able to take on ${what} on this campaign. What we confirmed stays as it is: ₹${s.offer} for ${s.deliverables}, posted by ${s.deadline}.`),
    };
  }
  return {
    subject: creatorSubject(v, true),
    body: frame(
      v,
      "T10",
      pick(seed, "body", [
        `Thanks for asking. We're not able to take on ${what} for this one, but the offer stands: ₹${s.offer} for ${s.deliverables}, posted by ${s.deadline}. If that works, reply "Yes, ₹${s.offer}".`,
        `Thanks for raising it. Unfortunately we can't do ${what} on this campaign. The offer is still open though: ₹${s.offer} for ${s.deliverables}, posting by ${s.deadline}. Just reply "Yes, ₹${s.offer}" if you're happy with that.`,
      ]),
    ),
  };
}

// ---------------------------------------------------------------------------
// The templates' own words, for G14.
// ---------------------------------------------------------------------------

let vocabulary: Set<string> | null = null;

/**
 * True when the fixed wording itself uses this word, capitalised or not as given. Another invitation's creator or
 * campaign of that name ("Happy", or the stand-in "there") cannot be told apart from our own text, so it is no
 * evidence of a leak and must not block the email.
 */
export function isTemplateWord(word: string): boolean {
  if (!vocabulary) {
    const words = new Set<string>();
    const ids: TemplateId[] = ["T02", "T04", "T05", "T06", "T06b", "T06c", "T06d", "T11", "T12", "T13", "T14", "T15"];
    const blank = { firstName: "", name: "", campaign: "", deliverables: "", deadline: "", offer: "", ask: "", bestOffer: "", fee: "", replyBy: "", topicLabel: "that", campaignList: "" };
    for (let seed = 0; seed < 24; seed++) {
      for (const confirmed of [false, true]) {
        const v = { ...blank, inviteId: `V${seed}`, confirmed };
        const bodies = [
          ...ids.map((id) => renderCreatorTemplate(id, v).body),
          ...[renderT01, renderT07, renderT09, renderT10].map((render) => render(v).body),
          renderT08(v).body,
          renderT08HoldClause(v),
        ];
        for (const body of bodies) for (const w of body.match(/[\p{L}']+/gu) ?? []) words.add(w);
      }
    }
    vocabulary = words;
  }
  return vocabulary.has(word);
}
