import { canonicalizeHeader } from "./text.js";

// PRD 5.2: aliases accepted silently, matched after canonicalization.
const HEADER_ALIASES: Record<string, string> = {
  deliverable: "deliverables",
  posting_deadline: "post_deadline",
  maximum_fee: "max_fee",
  "max fee": "max_fee", // already space->underscore by canonicalizeHeader, kept for clarity
  creator_id: "creator_id",
  "creator id": "creator_id",
};

export function resolveHeader(rawHeader: string): string {
  const canon = canonicalizeHeader(rawHeader);
  return HEADER_ALIASES[canon] ?? canon;
}

export const CREATORS_REQUIRED = ["creator_id", "email", "standard_fee", "max_fee"] as const;
export const CREATORS_OPTIONAL = ["name", "niche"] as const;

export const INVITATIONS_REQUIRED = [
  "invite_id",
  "creator_id",
  "campaign",
  "deliverables",
  "post_deadline",
  "manager_email",
] as const;

export function matchSheetName(name: string, target: "creators" | "invitations"): boolean {
  return canonicalizeHeader(name) === target;
}

export const SENSITIVE_COLUMN_RE = /^(phone|mobile|pan|bank|account_number|ifsc|aadhaar)/;
