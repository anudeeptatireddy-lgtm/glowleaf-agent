// One inbound message end to end (PRD 8.1): clean -> classify -> verify ->
// reconcile -> decide. Pure given already-fetched state; the DB/transport
// wiring lives in sched/tick.ts.

import { cleanMessage, type CleanInput } from "../mail/clean.js";
import { classifySource, type ClassifyInput } from "../mail/classify.js";
import { verifyCreatorSender } from "./verify.js";
import { reconcile, type ModelReading } from "./reconcile.js";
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
  model: ModelReading | null;
  budgets: Budgets;
}

export interface ProcessMessageResult {
  cleanText: string;
  sourceKind: "human" | "auto" | "bounce";
  senderVerified: boolean;
  actions: Action[];
}

export function processMessage(params: ProcessMessageParams): ProcessMessageResult {
  const { envelope, invitation, creatorEmail, model, budgets } = params;

  const sourceKind = classifySource({
    headers: envelope.headers,
    from: envelope.from,
    subject: envelope.subject,
    contentType: envelope.contentType,
  } satisfies ClassifyInput);

  const cleanText = cleanMessage({ bodyText: envelope.bodyText, bodyHtml: envelope.bodyHtml } satisfies CleanInput);
  const senderVerified = verifyCreatorSender(envelope.from, creatorEmail, envelope.headers["authentication-results"]);

  const reading = reconcile({
    cleanText,
    model,
    offerOnTable: invitation.offerFee,
    senderVerified,
    sourceKind,
  });

  const actions = decide(invitation, reading, budgets);
  return { cleanText, sourceKind, senderVerified, actions };
}
