// Turns decide()'s Action[] into a concrete invitation patch + outbox
// enqueue instructions (section 8.1 step 8 "apply", section 6 "one
// transaction"). Pure: the caller persists the result.

import type { Action, InvitationState, Phase, TemplateId } from "../policy/types.js";
import { budgetFieldFor } from "../outbound/templates.js";

export interface InvitationPatch {
  phase?: Phase;
  lockedFee?: number;
  pendingFee?: number;
  clearPendingFee?: boolean;
  escalationOpen?: boolean;
  escalationReason?: string;
  declineReason?: string;
  countersSent?: number;
  clarificationsSent?: number;
  holdsSent?: number;
  condolenceSent?: boolean;
  calmCloseSent?: boolean;
  suppressCreator?: boolean;
}

export interface OutboxInstruction {
  template: TemplateId | "hold-clause-append";
  vars?: Record<string, unknown>;
}

export interface ApplyResult {
  patch: InvitationPatch;
  outboxInstructions: OutboxInstruction[];
  escalationsOpened: { reason: string; urgent: boolean }[];
  suppress: boolean;
}

export function applyActions(inv: InvitationState, actions: Action[]): ApplyResult {
  const patch: InvitationPatch = {};
  const outboxInstructions: OutboxInstruction[] = [];
  const escalationsOpened: { reason: string; urgent: boolean }[] = [];
  let suppress = false;

  for (const action of actions) {
    switch (action.type) {
      case "LOCK_FEE":
        patch.lockedFee = action.fee;
        break;
      case "CLEAR_PENDING_FEE":
        patch.clearPendingFee = true;
        break;
      case "PARK_PENDING_FEE":
        patch.pendingFee = action.fee;
        break;
      case "SET_PHASE":
        patch.phase = action.phase;
        break;
      case "CLOSE":
        patch.phase = "DECLINED";
        patch.declineReason = action.declineReason;
        break;
      case "OPEN_ESCALATION":
        patch.escalationOpen = true;
        patch.escalationReason = action.reason;
        escalationsOpened.push({ reason: action.reason, urgent: action.urgent });
        break;
      case "SUPPRESS":
        suppress = true;
        patch.suppressCreator = true;
        break;
      case "APPEND_HOLD_CLAUSE":
        outboxInstructions.push({ template: "hold-clause-append", vars: { topic: action.topic } });
        patch.holdsSent = (patch.holdsSent ?? inv.holdsSent) + 1;
        break;
      case "SEND_TEMPLATE": {
        outboxInstructions.push({ template: action.template, vars: action.vars });
        const budgetField = budgetFieldFor(action.template);
        if (budgetField === "clarification") patch.clarificationsSent = (patch.clarificationsSent ?? inv.clarificationsSent) + 1;
        if (budgetField === "counter") patch.countersSent = (patch.countersSent ?? inv.countersSent) + 1;
        if (action.template === "T12") patch.condolenceSent = true;
        if (action.template === "T11") patch.calmCloseSent = true;
        break;
      }
      case "RECORD_ONLY":
      case "NO_OP":
        break;
    }
  }

  return { patch, outboxInstructions, escalationsOpened, suppress };
}
