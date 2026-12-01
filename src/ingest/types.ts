// Shapes produced by ingest (PRD section 5). `Issue` is a T2 blocking row;
// `Note` is a T1 non-blocking one. Both feed the validation/evidence report.

export interface Issue {
  code: string; // V01..V16
  sheet: string;
  row: number | null; // 1-based data row, or null for file/sheet-level issues
  column: string | null;
  value: string | null;
  problem: string;
  fix: string;
}

export interface Note {
  sheet: string;
  row: number | null;
  column: string | null;
  text: string;
}

export interface CreatorRow {
  creatorId: string;
  name: string; // "" means blank -> greeting "there"
  email: string;
  niche: string;
  standardFee: number;
  maxFee: number;
}

export interface InvitationRow {
  inviteId: string;
  creatorId: string;
  campaign: string;
  deliverables: string;
  postDeadline: string; // ISO yyyy-mm-dd (IST calendar date)
  managerEmail: string;
}

export interface RunPlan {
  creators: CreatorRow[];
  invitations: InvitationRow[];
}

export type ValidationOutcome =
  | { status: "BLOCKED"; issues: Issue[]; notes: Note[] }
  | { status: "OK"; plan: RunPlan; notes: Note[] };
