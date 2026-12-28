// Policy types (PRD 7, 8.4, 8.5). `decide()` is pure and I/O-free (3.1, 4):
// every field it reads is passed in, and it returns a list of Actions for
// the caller to apply inside one transaction.

export type Phase = "QUEUED" | "OFFERED" | "CLARIFYING" | "COUNTERED" | "CONFIRMED" | "DECLINED" | "NO_RESPONSE";

export type DeclineReason = "creator_declined" | "price" | "unclear" | "opt_out" | "manager_drop" | "roster_fault";

export type EscalationReason =
  | `EXTRA_TERM:${string}`
  | "TAX_TERM"
  | "SCOPE_CHANGE"
  | "FEE_CHANGE_AFTER_CONFIRM"
  | "INFO_REQUEST"
  | "THIRD_PARTY"
  | "PAYMENT_ROUTE"
  | "UNVERIFIED_SENDER"
  | "LEGAL_OR_COMPLIANCE"
  | "SAFETY"
  | "DISPUTE"
  | "ROSTER_FAULT"
  | "AGENT_UNCERTAIN"
  | "AGENT_ERROR";

export type TemplateId =
  | "T02" | "T04" | "T05" | "T06" | "T06b" | "T06c" | "T06d" | "T08" | "T11" | "T12" | "T13" | "T14" | "T15";

export interface Budgets {
  clarificationCap: number;
  reminderCap: number;
  counterCap: number;
  holdCap: number;
  outboundCap: number;
}

export const DEFAULT_BUDGETS: Budgets = {
  clarificationCap: 1,
  reminderCap: 1,
  counterCap: 1,
  holdCap: 1,
  outboundCap: 6,
};

export interface InvitationState {
  phase: Phase;
  standardFee: number;
  maxFee: number;
  /** The fee currently on the table: standardFee until a counter is sent, then maxFee. */
  offerFee: number;
  lockedFee: number | null;
  pendingFee: number | null;
  escalationOpen: boolean;
  countersSent: number;
  clarificationsSent: number;
  remindersSent: number;
  holdsSent: number;
  outboundCount: number;
  condolenceSent: boolean;
  calmCloseSent: boolean;
  /** Why a DECLINED invitation closed; decides whether a late reply may reopen it (7.6). */
  declineReason?: string | null;
  /** True once LATE_REPLY_HOURS have passed since the close. */
  lateWindowClosed?: boolean;
}

export type FeeStance = "AGREES_TO_OFFER" | "PROPOSES_FEE" | "DECLINES" | "NO_FEE_POSITION";
export type PricingStructure = "SINGLE_TOTAL" | "PER_ITEM" | "RECURRING" | "UNKNOWN";
export type Signal =
  | "OPT_OUT" | "HOSTILE" | "LEGAL_THREAT" | "SAFETY_COMPLAINT" | "MINOR" | "BEREAVEMENT"
  | "THIRD_PARTY" | "PAYMENT_ROUTE" | "QUESTION" | "BOT_QUESTION" | "DISCLOSURE_REQUEST"
  | "WRONG_PERSON" | "DATA_REQUEST" | "AUTO_REPLY";

/**
 * The reconciled reading `decide()` consumes (PRD 8.5 already applied: OR
 * for safety-direction signals, AND for closing-direction amounts). In M2
 * this is hand-written by tests; M5 wires it from the real LLM + detectors.
 */
export interface Reading {
  feeStance: FeeStance;
  /** Resolved rupee amount the model's chosen candidate AND the parser agree on; null means unclear (8.5). */
  resolvedAmount: number | null;
  conditional: boolean;
  pricingStructure: PricingStructure;
  uncoveredTopics: string[]; // EXCLUSIVITY | USAGE_RIGHTS | ... | OTHER_TERM
  signals: Set<Signal>;
  questionTopic?: "fee" | "deliverables" | "deadline" | "other";
  /** R12 branch selector when resolvedAmount is null and no decline/agree signal fired. */
  unclearKind?: "sentiment_only" | "no_fee" | "several_candidates" | "foreign_currency" | "ambiguous_separator" | "very_low" | "per_item" | "conditional_unverifiable";
  senderVerified: boolean;
  sourceKind: "human" | "auto" | "bounce";
  /** The reply names a figure or pushes back, however its stance was read. */
  disturbsAgreement?: boolean;
}

export type Action =
  /** A newer fee position replaces the one parked for PROCEED. */
  | { type: "CLEAR_PENDING_FEE" }
  | { type: "SEND_TEMPLATE"; template: TemplateId; vars?: Record<string, unknown> }
  | { type: "LOCK_FEE"; fee: number }
  | { type: "PARK_PENDING_FEE"; fee: number }
  | { type: "SET_PHASE"; phase: Phase }
  | { type: "CLOSE"; declineReason: DeclineReason }
  | { type: "OPEN_ESCALATION"; reason: EscalationReason; urgent: boolean }
  | { type: "SUPPRESS" }
  | { type: "APPEND_HOLD_CLAUSE"; topic: string }
  | { type: "RECORD_ONLY" }
  | { type: "NO_OP" };
