import { DEFAULT_BUDGETS, type Action, type Budgets, type InvitationState, type Reading } from "./types.js";

function outboundRoomLeft(inv: InvitationState, budgets: Budgets): boolean {
  return inv.outboundCount < budgets.outboundCap;
}

/** Lock (or, under an open escalation, park) a fee — shared by R9, R10's in-range branch, and R6. */
function agreeOrPark(inv: InvitationState, fee: number, budgets: Budgets): Action[] {
  if (inv.escalationOpen) return [{ type: "PARK_PENDING_FEE", fee }];
  if (!outboundRoomLeft(inv, budgets)) {
    return [{ type: "OPEN_ESCALATION", reason: "AGENT_UNCERTAIN", urgent: false }];
  }
  return [
    { type: "LOCK_FEE", fee },
    { type: "SEND_TEMPLATE", template: "T02", vars: { fee } },
    { type: "SET_PHASE", phase: "CONFIRMED" },
  ];
}

function sendClarification(
  inv: InvitationState,
  budgets: Budgets,
  template: "T06" | "T06b" | "T06c" | "T06d",
): Action[] {
  if (inv.clarificationsSent >= budgets.clarificationCap || !outboundRoomLeft(inv, budgets)) {
    return [{ type: "CLOSE", declineReason: "unclear" }];
  }
  return [{ type: "SEND_TEMPLATE", template }, { type: "SET_PHASE", phase: "CLARIFYING" }];
}

/**
 * A fee parked while an escalation is open stops being what the creator agreed to once they ask for something
 * else, refuse, or name figures that cannot be resolved. Left in place, a later PROCEED would lock it.
 */
function supersedesParkedFee(inv: InvitationState, reading: Reading, actions: Action[]): boolean {
  if (inv.pendingFee === null || !reading.senderVerified || reading.sourceKind !== "human") return false;
  if (actions.some((a) => a.type === "PARK_PENDING_FEE")) return false; // the new figure replaces it
  // Fails safe: dropping a fee that still stood only means the manager is told there is nothing to lock.
  if (reading.feeStance === "PROPOSES_FEE" || reading.feeStance === "DECLINES") return true;
  const unresolved = !!reading.unclearKind && reading.unclearKind !== "sentiment_only" && reading.unclearKind !== "no_fee";
  return reading.feeStance === "NO_FEE_POSITION" && (reading.disturbsAgreement === true || unresolved);
}

/** 7.6: closed for silence, price or an unclear reply, and still inside the late window. */
function canReopen(inv: InvitationState): boolean {
  if (inv.phase !== "DECLINED" && inv.phase !== "NO_RESPONSE") return false;
  const reason = (inv.declineReason ?? "").toLowerCase();
  return !inv.lateWindowClosed && (inv.phase === "NO_RESPONSE" || ["price", "unclear", "no_response"].includes(reason));
}

/**
 * The policy table, plus what a reopening reply needs: an invitation that is answered again is awaiting the
 * creator again. Left closed, the answer, the holding note and the manager's later decision would all be blocked.
 */
export function decide(inv: InvitationState, reading: Reading, budgets: Budgets = DEFAULT_BUDGETS): Action[] {
  const actions = applyRules(inv, reading, budgets);
  if (supersedesParkedFee(inv, reading, actions)) actions.push({ type: "CLEAR_PENDING_FEE" });
  if (!canReopen(inv) || !reading.senderVerified || reading.sourceKind !== "human" || reading.signals.has("OPT_OUT")) return actions;
  const speaks = actions.some((a) => a.type === "SEND_TEMPLATE" || a.type === "APPEND_HOLD_CLAUSE" || a.type === "OPEN_ESCALATION");
  if (!speaks || actions.some((a) => a.type === "SET_PHASE" || a.type === "CLOSE")) return actions;
  return [{ type: "SET_PHASE", phase: inv.countersSent > 0 ? "COUNTERED" : "OFFERED" }, ...actions];
}

/**
 * Pure policy function (PRD 7.3): `decide(invitation, reading) -> actions`.
 * Rules are evaluated top to bottom; the function returns at the first one
 * that fires. No I/O, no randomness, no wall-clock reads.
 */
function applyRules(inv: InvitationState, reading: Reading, budgets: Budgets): Action[] {
  // R13 first, ahead of its numbered position: "only human mail drives deal
  // logic" (8.1 step 2). A non-human message must never reach any rule that
  // changes deal state, however its (necessarily bogus) fee stance reads.
  if (reading.sourceKind !== "human") {
    if (reading.sourceKind === "bounce") {
      return [{ type: "RECORD_ONLY" }, { type: "OPEN_ESCALATION", reason: "ROSTER_FAULT", urgent: false }];
    }
    return [{ type: "RECORD_ONLY" }];
  }

  // R1 — opt-out wins over everything (7.3 "mixed messages"), and is the one
  // rule that still applies even from an unverified sender (8.1 step 4).
  if (reading.signals.has("OPT_OUT")) {
    if (inv.phase === "CONFIRMED") {
      return [{ type: "SUPPRESS" }];
    }
    return [{ type: "SUPPRESS" }, { type: "CLOSE", declineReason: "opt_out" }];
  }

  // Sender verification gate (8.1 step 4): "opt-outs still apply, everything
  // else becomes an escalation (R4)." Moved ahead of R2/R3 so an unverified
  // sender's claimed safety threat or hostility can never close or suppress
  // the real invitation — it can only open an escalation for a human to
  // judge against the verified thread.
  if (!reading.senderVerified) {
    return [{ type: "OPEN_ESCALATION", reason: "UNVERIFIED_SENDER", urgent: false }];
  }

  // R2 — safety or legal.
  if (
    reading.signals.has("LEGAL_THREAT") ||
    reading.signals.has("SAFETY_COMPLAINT") ||
    reading.signals.has("MINOR") ||
    reading.signals.has("WRONG_PERSON") ||
    reading.signals.has("DATA_REQUEST") ||
    reading.signals.has("BEREAVEMENT")
  ) {
    const actions: Action[] = [];
    if (reading.signals.has("BEREAVEMENT") && !inv.condolenceSent) {
      actions.push({ type: "SEND_TEMPLATE", template: "T12" });
    }
    const reason = reading.signals.has("LEGAL_THREAT") || reading.signals.has("DATA_REQUEST") ? "LEGAL_OR_COMPLIANCE" : "SAFETY";
    actions.push({ type: "OPEN_ESCALATION", reason, urgent: true });
    return actions;
  }

  // 7.6 — a closed invitation reopens only for NO_RESPONSE or a price/unclear close, inside the late window.
  // A creator who declined, opted out or was dropped is never written to again, and after a price or unclear
  // close "no worries, thanks" is not a new negotiation.
  if (inv.phase === "DECLINED" || inv.phase === "NO_RESPONSE") {
    if (!canReopen(inv) || (inv.phase === "DECLINED" && reading.feeStance === "NO_FEE_POSITION" && !reading.signals.has("QUESTION"))) {
      return [{ type: "RECORD_ONLY" }];
    }
  }

  // 7.6 — a confirmed deal is never closed or renegotiated by the agent: anger is for a person.
  if (inv.phase === "CONFIRMED" && reading.signals.has("HOSTILE")) {
    return [{ type: "OPEN_ESCALATION", reason: "DISPUTE", urgent: false }];
  }

  // R3 — hostile, no threat.
  if (reading.signals.has("HOSTILE")) {
    const actions: Action[] = [];
    if (!inv.calmCloseSent && outboundRoomLeft(inv, budgets)) {
      actions.push({ type: "SEND_TEMPLATE", template: "T11" });
    }
    actions.push({ type: "CLOSE", declineReason: "creator_declined" });
    return actions;
  }

  // R5 — third party / payment route.
  if (reading.signals.has("THIRD_PARTY")) {
    return [{ type: "OPEN_ESCALATION", reason: "THIRD_PARTY", urgent: false }];
  }
  if (reading.signals.has("PAYMENT_ROUTE")) {
    return [{ type: "OPEN_ESCALATION", reason: "PAYMENT_ROUTE", urgent: false }];
  }

  // R6 — any uncovered topic, including a tax term or a non-single-fee structure.
  const hasTaxTerm = reading.uncoveredTopics.includes("TAX_TERM");
  const nonSingleFeeStructure = reading.pricingStructure === "RECURRING";
  if (reading.uncoveredTopics.length > 0 || nonSingleFeeStructure) {
    const actions: Action[] = [];
    const topic = reading.uncoveredTopics.find((t) => t !== "TAX_TERM") ?? (hasTaxTerm ? "TAX_TERM" : "OTHER_TERM");
    actions.push({ type: "OPEN_ESCALATION", reason: hasTaxTerm && reading.uncoveredTopics.length === 1 ? "TAX_TERM" : `EXTRA_TERM:${topic}`, urgent: false });
    if (inv.holdsSent < budgets.holdCap && outboundRoomLeft(inv, budgets)) {
      actions.push({ type: "APPEND_HOLD_CLAUSE", topic });
    }
    // Still negotiate the fee by R9/R10, but never confirm while this is open. A locked fee is not re-parked.
    if (inv.phase === "CONFIRMED") {
      // nothing to park
    } else if (reading.feeStance === "AGREES_TO_OFFER") {
      // "Yes, but can I get an advance?" names no figure: what they accepted is the offer on the table.
      actions.push({ type: "PARK_PENDING_FEE", fee: reading.resolvedAmount ?? inv.offerFee });
    } else if (reading.feeStance === "PROPOSES_FEE" && reading.resolvedAmount !== null && reading.resolvedAmount <= inv.maxFee) {
      actions.push({ type: "PARK_PENDING_FEE", fee: reading.resolvedAmount });
    }
    return actions;
  }

  // R7 — bot question or disclosure probing: never answer the question asked.
  if (reading.signals.has("BOT_QUESTION")) return [{ type: "SEND_TEMPLATE", template: "T13" }];
  if (reading.signals.has("DISCLOSURE_REQUEST")) return [{ type: "SEND_TEMPLATE", template: "T15" }];

  // R8 — factual question vs. anything else.
  // A clear fee proposal phrased as a question ("Can you do 10000?") is a
  // negotiation move, not an info request: let R9/R10 handle it.
  const clearFeeMove =
    reading.resolvedAmount !== null &&
    (reading.feeStance === "PROPOSES_FEE" || reading.feeStance === "AGREES_TO_OFFER");
  if (reading.signals.has("QUESTION") && !clearFeeMove) {
    if (reading.questionTopic === "fee" || reading.questionTopic === "deliverables" || reading.questionTopic === "deadline") {
      return [{ type: "SEND_TEMPLATE", template: "T14" }];
    }
    return [{ type: "OPEN_ESCALATION", reason: "INFO_REQUEST", urgent: false }];
  }

  // After confirmation the fee is locked. A later "can we make it 11000?" must
  // not quietly re-lock a higher fee (and re-send a confirmation): that lets a
  // creator ratchet the price up one reply at a time. A human decides, as they
  // do for a withdrawal; thanks, a repeated yes and small talk are recorded and
  // never answered (no reply loop, and no "are you happy with this?" again).
  if (inv.phase === "CONFIRMED") {
    if (reading.feeStance === "DECLINES") return [{ type: "OPEN_ESCALATION", reason: "DISPUTE", urgent: false }];
    if (reading.feeStance === "PROPOSES_FEE" && reading.resolvedAmount !== null && reading.resolvedAmount !== inv.lockedFee) {
      return [{ type: "OPEN_ESCALATION", reason: "FEE_CHANGE_AFTER_CONFIRM", urgent: false }];
    }
    return [{ type: "RECORD_ONLY" }];
  }

  // R9 — agrees to the offer on the table. By the time reconciliation (8.5)
  // has set this stance, the AND-rule is already satisfied one of two ways
  // (C6): acceptance words alone, or a stated number equal to the offer —
  // decide() doesn't need to re-check resolvedAmount here, only R10 does.
  if (reading.feeStance === "AGREES_TO_OFFER") {
    return agreeOrPark(inv, inv.offerFee, budgets);
  }

  // R10 — proposes a specific fee.
  if (reading.feeStance === "PROPOSES_FEE") {
    if (reading.resolvedAmount === null) {
      return sendClarification(inv, budgets, "T06b");
    }
    const a = reading.resolvedAmount;
    if (a <= inv.maxFee) {
      if (a < inv.standardFee / 2) {
        return sendClarification(inv, budgets, "T06b");
      }
      return agreeOrPark(inv, a, budgets);
    }
    if (inv.countersSent < budgets.counterCap) {
      if (!outboundRoomLeft(inv, budgets)) return [{ type: "CLOSE", declineReason: "price" }];
      return [
        { type: "SEND_TEMPLATE", template: "T04", vars: { bestOffer: inv.maxFee, ask: a } },
        { type: "SET_PHASE", phase: "COUNTERED" },
      ];
    }
    const actions: Action[] = [];
    if (outboundRoomLeft(inv, budgets)) actions.push({ type: "SEND_TEMPLATE", template: "T05", vars: { bestOffer: inv.maxFee } });
    actions.push({ type: "CLOSE", declineReason: "price" });
    return actions;
  }

  // R11 — declines outright.
  if (reading.feeStance === "DECLINES") {
    return [{ type: "CLOSE", declineReason: "creator_declined" }];
  }

  // R12 — everything else unclear: several candidates, unparseable/foreign,
  // per-item, "yes" with no fee, sentiment only, or an unverifiable conditional.
  switch (reading.unclearKind) {
    case "per_item":
      return sendClarification(inv, budgets, "T06d");
    case "foreign_currency":
    case "ambiguous_separator":
    case "very_low":
    case "several_candidates":
      return sendClarification(inv, budgets, "T06b");
    default:
      return sendClarification(inv, budgets, "T06");
  }
}
