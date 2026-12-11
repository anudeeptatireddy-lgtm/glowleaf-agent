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
  T10: ["OFFERED", "CLARIFYING", "COUNTERED"], // returns to normal negotiation
  T11: ["DECLINED"],
  T12: ["OFFERED", "CLARIFYING", "COUNTERED", "CONFIRMED"], // no required change
  T13: ["OFFERED", "CLARIFYING", "COUNTERED"],
  T14: ["OFFERED", "CLARIFYING", "COUNTERED"],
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

function sign(body: string): string {
  return `${body}\n\nTeam Glowleaf`;
}

export function creatorSubject(vars: CreatorTemplateVars, isReply: boolean): string {
  const base = `[${vars.inviteId}] Glowleaf x ${vars.name}: ${vars.campaign}`;
  return isReply ? `Re: ${base}` : base;
}

export function renderCreatorTemplate(id: TemplateId, v: CreatorTemplateVars): RenderedMessage {
  // TemplateId never includes "T01" (it has its own renderT01, below) or
  // T07/T09/T10 (likewise) — everything this function renders is a reply.
  const subject = creatorSubject(v, true);
  let body: string;

  switch (id) {
    case "T02":
      body = sign(
        `Hi ${v.firstName},\n\nConfirmed: ₹${v.fee} for ${v.deliverables} on ${v.campaign}, posting by ${v.deadline}.\n\nIf anything here differs from what you expected, just reply and tell us. Our team will follow up with next steps.`,
      );
      break;
    case "T04":
      body = sign(
        `Hi ${v.firstName},\n\nThanks for sharing your rate. ₹${v.ask} is more than we can offer for this campaign. Our best offer is ₹${v.bestOffer} for ${v.deliverables}, posting by ${v.deadline}.\n\nIf that works, reply "Yes, ₹${v.bestOffer}" and we'll confirm.`,
      );
      break;
    case "T05":
      body = sign(
        `Hi ${v.firstName},\n\nThank you for considering it. We're not able to go beyond ₹${v.bestOffer} on this one, so we'll leave it here. Wishing you all the best with your content.`,
      );
      break;
    case "T06":
      body = sign(
        `Hi ${v.firstName},\n\nThanks for the quick reply. Just to be sure we're aligned: are you happy to do ${v.deliverables} for ₹${v.offer}, posting by ${v.deadline}? A simple "Yes, ₹${v.offer}" is all we need.`,
      );
      break;
    case "T06b":
      body = sign(
        `Hi ${v.firstName},\n\nThanks for your reply. So we read it correctly, could you tell us the fee you have in mind as one total in rupees for ${v.deliverables}? Just one number is all we need.`,
      );
      break;
    case "T06c":
      body = sign(
        `Hi ${v.firstName},\n\nThanks for your message. Which collaboration is it about: ${v.campaignList}? A quick note on which one is all we need.`,
      );
      break;
    case "T06d":
      body = sign(
        `Hi ${v.firstName},\n\nThanks for your reply. Could you give us one total fee for ${v.deliverables}, rather than a price per item? Just one number is all we need.`,
      );
      break;
    case "T11":
      body = sign(`Understood, ${v.firstName}. We'll close this here. Thank you for your time.`);
      break;
    case "T12":
      body = `Dear ${v.firstName}, we're very sorry to hear this. Please take all the time you need. There is nothing to do on our side right now.\n\nTeam Glowleaf`;
      break;
    case "T13":
      body = sign(
        `Hi ${v.firstName},\n\nI'm an automated assistant working with the Glowleaf team, and a person from the team can step in on anything beyond this offer. On the offer itself: ₹${v.offer} for ${v.deliverables}, posting by ${v.deadline}. If that works, reply "Yes, ₹${v.offer}".`,
      );
      break;
    case "T14":
      body = sign(
        `Hi ${v.firstName},\n\nQuick answers: the deliverables are ${v.deliverables}; posting by ${v.deadline}; the fee on offer is ₹${v.offer}. Reply "Yes, ₹${v.offer}" if that works for you.`,
      );
      break;
    case "T15":
      body = sign(
        `Hi ${v.firstName},\n\nWe're not able to share how fees are set or what others are paid, but we're happy to talk about your rate for this campaign. What figure did you have in mind?`,
      );
      break;
    default:
      throw new Error(`renderCreatorTemplate: unhandled template ${id}`);
  }

  return { subject, body };
}

export function renderT01(v: CreatorTemplateVars): RenderedMessage {
  return {
    subject: creatorSubject(v, false),
    body: [
      `Hi ${v.firstName},`,
      "",
      `We'd love to work with you on ${v.campaign}: ${v.deliverables}, posting by ${v.deadline}, for ₹${v.offer}.`,
      "",
      `If that works, reply "Yes, ₹${v.offer}" and we'll take it from there. If you'd like to talk it through, tell us the figure you have in mind.`,
      "",
      `Could you reply by ${v.replyBy}?`,
      "",
      "Thanks,",
      "Team Glowleaf",
      "",
      "(If you'd rather not hear from us about collaborations, just reply and let us know.)",
    ].join("\n"),
  };
}

export function renderT07(v: CreatorTemplateVars): RenderedMessage {
  return {
    subject: creatorSubject(v, true),
    body: sign(
      `Hi ${v.firstName},\n\nA quick nudge on the ${v.campaign} offer: ₹${v.offer} for ${v.deliverables}, posting by ${v.deadline}. If it's a yes, reply "Yes, ₹${v.offer}". If it isn't for you, no worries at all.`,
    ),
  };
}

export function renderT08HoldClause(v: { topicLabel: string }): string {
  return `We've also noted your request about ${v.topicLabel}. Our team will come back to you on that, and nothing is agreed on it yet.`;
}

export function renderT09(v: CreatorTemplateVars): RenderedMessage {
  return {
    subject: creatorSubject(v, true),
    body: sign(
      `Hi ${v.firstName},\n\nConfirmed: ₹${v.fee} for ${v.deliverables} on ${v.campaign}, posting by ${v.deadline}. Our team will follow up with you directly on ${v.topicLabel}.`,
    ),
  };
}

export function renderT10(v: CreatorTemplateVars): RenderedMessage {
  return {
    subject: creatorSubject(v, true),
    body: sign(
      `Hi ${v.firstName},\n\nThanks for asking. We're not able to take on ${v.topicLabel} for this one. The offer stands: ₹${v.offer} for ${v.deliverables}, posting by ${v.deadline}. Reply "Yes, ₹${v.offer}" if that works.`,
    ),
  };
}
