// One inbound message end to end (PRD 8.1): clean -> classify -> verify ->
// reconcile -> decide. Pure given already-fetched state; the DB/transport
// wiring lives in sched/tick.ts.

import { cleanMessage, type CleanInput } from "../mail/clean.js";
import { classifySource, type ClassifyInput } from "../mail/classify.js";
import { verifyCreatorSender } from "./verify.js";
import { reconcile, type ModelReading } from "./reconcile.js";
import { parseAmountCandidates, type AmountCandidate } from "../amounts/parse.js";
import { decide } from "../policy/decide.js";
import type { Action, Budgets, InvitationState } from "../policy/types.js";

export interface InboundEnvelope {
  from: string;
  subject: string;
  headers: Record<string, string>;
  contentType?: string;
  bodyText?: string;
  bodyHtml?: string;
}

export interface ProcessMessageParams {
  envelope: InboundEnvelope;
  invitation: InvitationState;
  creatorEmail: string;
  /** A resolved reading, or a resolver (the provider chain, M5) called with the cleaned text + parsed candidates. Omit/null for the rules-only fallback (8.4). */
  model: ModelReading | null | ((cleanText: string, candidates: AmountCandidate[]) => Promise<ModelReading | null>);
  budgets: Budgets;
  /** The invitation's deliverables text, so "2 reels" can be told apart from the "1 reel" on offer. */
  deliverables?: string;
}

export interface ProcessMessageResult {
  cleanText: string;
  sourceKind: "human" | "auto" | "bounce";
  senderVerified: boolean;
  actions: Action[];
}

export async function processMessage(params: ProcessMessageParams): Promise<ProcessMessageResult> {
  const { envelope, invitation, creatorEmail, model, budgets, deliverables } = params;

  const sourceKind = classifySource({
    headers: envelope.headers,
    from: envelope.from,
    subject: envelope.subject,
    contentType: envelope.contentType,
  } satisfies ClassifyInput);

  const cleanText = cleanMessage({ bodyText: envelope.bodyText, bodyHtml: envelope.bodyHtml } satisfies CleanInput);
  const senderVerified = verifyCreatorSender(envelope.from, creatorEmail, envelope.headers["authentication-results"]);

  const resolvedModel = typeof model === "function" ? await model(cleanText, parseAmountCandidates(cleanText)) : model;

  const reading = reconcile({
    cleanText,
    model: resolvedModel,
    offerOnTable: invitation.offerFee,
    senderVerified,
    sourceKind,
    deliverables,
  });

  const actions = decide(invitation, reading, budgets);
  return { cleanText, sourceKind, senderVerified, actions };
}
