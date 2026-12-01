import * as XLSX from "xlsx";

/** Minimal workbook-fixture DSL (PRD 14.1 "workbook builder"): sheet name -> array-of-arrays. */
export function buildXlsx(sheets: Record<string, unknown[][]>): Buffer {
  const wb = XLSX.utils.book_new();
  for (const [name, aoa] of Object.entries(sheets)) {
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    XLSX.utils.book_append_sheet(wb, ws, name);
  }
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

export const CREATORS_HEADER = ["creator_id", "name", "email", "niche", "standard_fee", "max_fee"];
export const INVITATIONS_HEADER = [
  "invite_id",
  "creator_id",
  "campaign",
  "deliverables",
  "post_deadline",
  "manager_email",
];

export function oneCreatorOneInvitation(overrides?: {
  creator?: Partial<Record<string, unknown>>;
  invitation?: Partial<Record<string, unknown>>;
}): Buffer {
  const creator: Record<string, unknown> = {
    creator_id: "C001",
    name: "Riya",
    email: "riya@example.com",
    niche: "beauty",
    standard_fee: 10000,
    max_fee: 14000,
    ...overrides?.creator,
  };
  const invitation: Record<string, unknown> = {
    invite_id: "INV-001",
    creator_id: "C001",
    campaign: "Glowleaf Launch",
    deliverables: "1 reel, 2 stories",
    post_deadline: "2026-12-20",
    manager_email: "manager@example.com",
    ...overrides?.invitation,
  };
  return buildXlsx({
    Creators: [CREATORS_HEADER, CREATORS_HEADER.map((h) => creator[h])],
    Invitations: [INVITATIONS_HEADER, INVITATIONS_HEADER.map((h) => invitation[h])],
  });
}
