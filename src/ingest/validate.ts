import type { WorkbookReadResult, SheetTable } from "./workbook.js";
import { parseRosterFee } from "./amount.js";
import { parseDeadlineCell, todayIST, daysBetween, ymdToIso } from "./date.js";
import { parseSingleEmail, normalizeEmail, isRoleMailbox } from "./email.js";
import { isBlankCell, normalizeText, normalizeLine, normalizeName, containsUrl, stripUrls } from "./text.js";
import { CREATORS_REQUIRED, INVITATIONS_REQUIRED, SENSITIVE_COLUMN_RE } from "./schema.js";
import type { CreatorRow, InvitationRow, Issue, Note, ValidationOutcome } from "./types.js";

export interface ValidateContext {
  now: Date;
  minLeadDays: number;
  feeHardMax: number;
  maxToStdRatio: number;
  maxInvitations: number;
  agentMailbox: string;
  /** Normalised emails already suppressed (DB-aware; V14). */
  suppressedEmails: Set<string>;
}

function issue(code: string, sheet: string, row: number | null, column: string | null, value: unknown, problem: string, fix: string): Issue {
  return {
    code,
    sheet,
    row,
    column,
    value: value === null || value === undefined ? null : String(value).slice(0, 200),
    problem,
    fix,
  };
}

/** Two rows with identical content are one row typed twice: the second is dropped (with a note) rather than reported as a clash. */
function rowSignature(cells: Record<string, unknown>): string {
  return JSON.stringify(Object.entries(cells).map(([k, v]) => [k, v === null || v === undefined ? "" : String(v).trim().toLowerCase().replace(/\s+/g, " ")]));
}

export function validateWorkbook(result: WorkbookReadResult, ctx: ValidateContext): ValidationOutcome {
  const issues: Issue[] = [];
  const notes: Note[] = [];

  if (!result.ok) {
    issues.push(issue("V01", "(file)", null, null, null, result.reason, "Re-export as a plain, non-encrypted .xlsx with no macros."));
    return { status: "BLOCKED", issues, notes };
  }

  if (result.macroDetected) {
    issues.push(issue("V01", "(file)", null, null, null, "macro-enabled content", "Save without macros (.xlsx, not .xlsm with VBA)."));
  }

  for (const name of result.sheetNames) {
    const canon = name.trim().toLowerCase();
    if (canon !== "creators" && canon !== "invitations") {
      notes.push({ sheet: name, row: null, column: null, text: `extra sheet: ${name}` });
    }
  }

  if (!result.creators) {
    issues.push(issue("V02", "Creators", null, null, null, "sheet missing", "Add a sheet named Creators."));
  } else if (result.creators.rows.length === 0) {
    issues.push(issue("V02", "Creators", null, null, null, "no data rows", "Add at least one creator row."));
  }
  if (!result.invitations) {
    issues.push(issue("V02", "Invitations", null, null, null, "sheet missing", "Add a sheet named Invitations."));
  } else if (result.invitations.rows.length === 0) {
    issues.push(issue("V15", "Invitations", null, null, null, "no invitations", "Add at least one invitation row."));
  }

  const creators = result.creators;
  const invitations = result.invitations;

  checkRequiredColumns(creators, "Creators", CREATORS_REQUIRED, issues, notes);
  checkRequiredColumns(invitations, "Invitations", INVITATIONS_REQUIRED, issues, notes);

  const creatorsHeadersOk =
    creators && CREATORS_REQUIRED.every((c) => creators.headers.includes(c)) && creators.duplicateHeaders.length === 0;
  const invitationsHeadersOk =
    invitations &&
    INVITATIONS_REQUIRED.every((c) => invitations.headers.includes(c)) &&
    invitations.duplicateHeaders.length === 0;

  const parsedCreators = new Map<string, CreatorRow>(); // key: casefold(creatorId)
  const creatorEmailOwners = new Map<string, string>(); // normalised email -> creatorId
  const failedCreatorIds = new Set<string>(); // casefolded ids whose own Creators row has a problem
  const fees: FeeCell[] = [];

  if (creators && creatorsHeadersOk) {
    const seenCreatorRows = new Set<string>();
    for (const row of creators.rows) {
      const { fileRow, cells } = row;
      let rowOk = true;

      const sig = rowSignature(cells);
      if (seenCreatorRows.has(sig)) {
        notes.push({ sheet: "Creators", row: fileRow, column: null, text: "exact duplicate of an earlier row, ignored" });
        continue;
      }
      seenCreatorRows.add(sig);

      const creatorIdRaw = cells["creator_id"];
      if (isBlankCell(creatorIdRaw)) {
        issues.push(issue("V05", "Creators", fileRow, "creator_id", creatorIdRaw, "required field is blank", "Fill in a creator_id."));
        rowOk = false;
      }
      const creatorId = isBlankCell(creatorIdRaw) ? "" : normalizeLine(String(creatorIdRaw));
      const creatorKey = creatorId.toLowerCase();
      if (creatorId && parsedCreators.has(creatorKey)) {
        issues.push(issue("V06", "Creators", fileRow, "creator_id", creatorId, "duplicate creator_id", "Make each creator_id unique."));
        rowOk = false;
      }

      const emailRaw = cells["email"];
      let email = "";
      if (isBlankCell(emailRaw)) {
        issues.push(issue("V05", "Creators", fileRow, "email", emailRaw, "required field is blank", "Fill in an email address."));
        rowOk = false;
      } else {
        const parsed = parseSingleEmail(emailRaw, { rejectNoreply: true });
        if (!parsed.ok) {
          issues.push(issue("V07", "Creators", fileRow, "email", emailRaw, parsed.reason, "Fix the email address."));
          rowOk = false;
        } else {
          email = parsed.email;
          if (isRoleMailbox(email)) {
            notes.push({ sheet: "Creators", row: fileRow, column: "email", text: `role mailbox: ${email}` });
          }
          if (ctx.suppressedEmails.has(email)) {
            issues.push(issue("V14", "Creators", fileRow, "email", email, "creator is on the suppression list", "Remove this creator or obtain fresh consent outside this agent."));
            rowOk = false;
          }
          if (email === ctx.agentMailbox.toLowerCase()) {
            issues.push(issue("V08", "Creators", fileRow, "email", email, "equals the agent's own mailbox", "Use the creator's real address."));
            rowOk = false;
          }
          if (creatorEmailOwners.has(email)) {
            issues.push(issue("V08", "Creators", fileRow, "email", email, "shares an email with another creator", "Give each creator a unique email."));
            rowOk = false;
          } else {
            creatorEmailOwners.set(email, creatorId);
          }
        }
      }

      const nameRaw = cells["name"];
      const name = isBlankCell(nameRaw) ? "" : normalizeName(String(nameRaw));
      if (name === "") notes.push({ sheet: "Creators", row: fileRow, column: "name", text: "blank name" });

      const nicheRaw = cells["niche"];
      const niche = isBlankCell(nicheRaw) ? "" : normalizeLine(String(nicheRaw));

      const stdResult = parseFeeField(cells["standard_fee"], "Creators", fileRow, "standard_fee", ctx, issues);
      const maxResult = parseFeeField(cells["max_fee"], "Creators", fileRow, "max_fee", ctx, issues);
      if (!stdResult.ok || !maxResult.ok) rowOk = false;
      if (stdResult.ok) fees.push({ row: fileRow, column: "standard_fee", value: stdResult.value });
      if (maxResult.ok) fees.push({ row: fileRow, column: "max_fee", value: maxResult.value });

      if (stdResult.ok && maxResult.ok) {
        if (maxResult.value < stdResult.value) {
          issues.push(issue("V10", "Creators", fileRow, "max_fee", maxResult.value, "max_fee is below standard_fee", "Set max_fee >= standard_fee."));
          rowOk = false;
        } else if (maxResult.value > stdResult.value * ctx.maxToStdRatio) {
          issues.push(issue("V10", "Creators", fileRow, "max_fee", maxResult.value, `max_fee exceeds ${ctx.maxToStdRatio}x standard_fee`, "Lower max_fee or raise standard_fee."));
          rowOk = false;
        }
      }

      for (const [header, value] of Object.entries(cells)) {
        if (SENSITIVE_COLUMN_RE.test(header) && !isBlankCell(value)) {
          notes.push({ sheet: "Creators", row: fileRow, column: header, text: `sensitive column present (ignored, not echoed)` });
        }
      }

      if (rowOk && creatorId) {
        parsedCreators.set(creatorKey, {
          creatorId,
          name,
          email,
          niche,
          standardFee: stdResult.ok ? stdResult.value : 0,
          maxFee: maxResult.ok ? maxResult.value : 0,
        });
      } else if (creatorId) {
        failedCreatorIds.add(creatorKey);
      }
    }
  }

  checkFeeOutliers(fees, issues);

  const parsedInvitations: InvitationRow[] = [];
  const seenInviteIds = new Set<string>();
  const seenCreatorCampaign = new Set<string>();
  const referencedCreatorIds = new Set<string>();

  if (invitations && invitationsHeadersOk) {
    if (invitations.rows.length > ctx.maxInvitations) {
      issues.push(
        issue("V15", "Invitations", null, null, invitations.rows.length, `more than ${ctx.maxInvitations} invitations`, `Split the roster into runs of at most ${ctx.maxInvitations}.`),
      );
    }

    const seenInvitationRows = new Set<string>();
    for (const row of invitations.rows) {
      const { fileRow, cells } = row;
      let rowOk = true;

      const sig = rowSignature(cells);
      if (seenInvitationRows.has(sig)) {
        notes.push({ sheet: "Invitations", row: fileRow, column: null, text: "exact duplicate of an earlier row, ignored" });
        continue;
      }
      seenInvitationRows.add(sig);

      const inviteIdRaw = cells["invite_id"];
      let inviteId = "";
      if (isBlankCell(inviteIdRaw)) {
        issues.push(issue("V05", "Invitations", fileRow, "invite_id", inviteIdRaw, "required field is blank", "Fill in an invite_id."));
        rowOk = false;
      } else {
        inviteId = normalizeLine(String(inviteIdRaw));
        // Brackets, braces, colons and angle brackets would break the subject-line tag the replies are matched on; swap them for "-".
        if (/[[\]{}:<>]/.test(inviteId)) {
          const cleaned = inviteId.replace(/\s*[[\]{}:<>]+\s*/g, "-").replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "");
          notes.push({ sheet: "Invitations", row: fileRow, column: "invite_id", text: `characters not allowed in an invite_id were replaced: "${inviteId}" -> "${cleaned}"` });
          inviteId = cleaned;
          if (inviteId === "") {
            issues.push(issue("V16", "Invitations", fileRow, "invite_id", inviteIdRaw, "nothing is left of the invite_id once the disallowed characters are removed", "Give the invitation a plain id."));
            rowOk = false;
          }
        }
        const key = inviteId.toLowerCase();
        if (seenInviteIds.has(key)) {
          issues.push(issue("V06", "Invitations", fileRow, "invite_id", inviteId, "duplicate invite_id", "Make each invite_id unique."));
          rowOk = false;
        }
        seenInviteIds.add(key);
      }

      const creatorIdRaw = cells["creator_id"];
      let creatorId = "";
      if (isBlankCell(creatorIdRaw)) {
        issues.push(issue("V05", "Invitations", fileRow, "creator_id", creatorIdRaw, "required field is blank", "Fill in a creator_id."));
        rowOk = false;
      } else {
        creatorId = normalizeLine(String(creatorIdRaw));
        // Only claimed when the Creators sheet could be read, and never for a creator already reported there.
        const key = creatorId.toLowerCase();
        if (creatorsHeadersOk && !parsedCreators.has(key) && !failedCreatorIds.has(key)) {
          issues.push(issue("V06", "Invitations", fileRow, "creator_id", creatorId, "names a creator not on Creators", "Add this creator to the Creators sheet, or fix the creator_id."));
          rowOk = false;
        }
        referencedCreatorIds.add(creatorId.toLowerCase());
      }

      const campaignRaw = cells["campaign"];
      let campaign = "";
      if (isBlankCell(campaignRaw)) {
        issues.push(issue("V05", "Invitations", fileRow, "campaign", campaignRaw, "required field is blank", "Fill in a campaign."));
        rowOk = false;
      } else {
        campaign = normalizeLine(String(campaignRaw));
        if (containsUrl(campaign)) {
          campaign = stripUrls(campaign);
          notes.push({ sheet: "Invitations", row: fileRow, column: "campaign", text: "contained a URL, which was removed (creator emails never carry links)" });
          if (campaign === "") {
            issues.push(issue("V05", "Invitations", fileRow, "campaign", campaignRaw, "nothing is left of the campaign once the URL is removed", "Give the campaign a name."));
            rowOk = false;
          }
        }
      }

      const deliverablesRaw = cells["deliverables"];
      let deliverables = "";
      if (isBlankCell(deliverablesRaw)) {
        issues.push(issue("V05", "Invitations", fileRow, "deliverables", deliverablesRaw, "required field is blank", "Fill in deliverables."));
        rowOk = false;
      } else {
        deliverables = normalizeLine(String(deliverablesRaw));
        if (containsUrl(deliverables)) {
          deliverables = stripUrls(deliverables);
          notes.push({ sheet: "Invitations", row: fileRow, column: "deliverables", text: "contained a URL, which was removed (creator emails never carry links)" });
          if (deliverables === "") {
            issues.push(issue("V05", "Invitations", fileRow, "deliverables", deliverablesRaw, "nothing is left of the deliverables once the URL is removed", "Describe the deliverables."));
            rowOk = false;
          }
        }
      }

      for (const [column, text, limit] of [["campaign", campaign, 200], ["deliverables", deliverables, 1000]] as const) {
        if (text.length > limit) {
          issues.push(issue("V05", "Invitations", fileRow, column, text, `is longer than ${limit} characters, too long to put in an email`, "Shorten it."));
          rowOk = false;
        }
      }

      const deadlineRaw = cells["post_deadline"];
      let postDeadline = "";
      if (isBlankCell(deadlineRaw)) {
        issues.push(issue("V11", "Invitations", fileRow, "post_deadline", deadlineRaw, "required field is blank", "Fill in a post_deadline."));
        rowOk = false;
      } else {
        const parsed = parseDeadlineCell(deadlineRaw);
        if (!parsed.ok) {
          issues.push(issue("V11", "Invitations", fileRow, "post_deadline", deadlineRaw, parsed.reason, "Use an unambiguous date, e.g. 15 Dec 2026 or 2026-12-15."));
          rowOk = false;
        } else {
          const today = todayIST(ctx.now);
          const lead = daysBetween(today, parsed.ymd);
          // Written as a negated >= , not `lead < minLeadDays`, so a NaN lead
          // (a defect that slips an invalid date past parseDeadlineCell)
          // fails closed instead of silently passing the `<` comparison.
          if (!(lead >= ctx.minLeadDays)) {
            issues.push(
              issue("V11", "Invitations", fileRow, "post_deadline", deadlineRaw, "in the past or inside the minimum lead time", `Set a date at least ${ctx.minLeadDays} days from today.`),
            );
            rowOk = false;
          } else {
            postDeadline = ymdToIso(parsed.ymd);
          }
        }
      }

      const managerEmailRaw = cells["manager_email"];
      let managerEmail = "";
      if (isBlankCell(managerEmailRaw)) {
        issues.push(issue("V12", "Invitations", fileRow, "manager_email", managerEmailRaw, "required field is blank", "Fill in a manager_email."));
        rowOk = false;
      } else {
        const parsed = parseSingleEmail(managerEmailRaw);
        if (!parsed.ok) {
          issues.push(issue("V12", "Invitations", fileRow, "manager_email", managerEmailRaw, parsed.reason, "Fix the manager_email address."));
          rowOk = false;
        } else {
          managerEmail = parsed.email;
          if (creatorEmailOwners.has(managerEmail)) {
            issues.push(issue("V12", "Invitations", fileRow, "manager_email", managerEmail, "equals a creator's address", "Use a manager address distinct from every creator."));
            rowOk = false;
          }
        }
      }

      if (creatorId && campaign) {
        const pairKey = `${creatorId.toLowerCase()}::${campaign.toLowerCase()}`;
        if (seenCreatorCampaign.has(pairKey)) {
          issues.push(issue("V13", "Invitations", fileRow, "campaign", campaign, "same creator invited twice to the same campaign in this file", "Remove the duplicate invitation."));
          rowOk = false;
        }
        seenCreatorCampaign.add(pairKey);
      }

      if (rowOk) {
        parsedInvitations.push({ inviteId, creatorId, campaign, deliverables, postDeadline, managerEmail });
      }
    }
  }

  if (creators && creatorsHeadersOk) {
    for (const [email, creatorId] of creatorEmailOwners) {
      if (!referencedCreatorIds.has(creatorId.toLowerCase())) {
        notes.push({ sheet: "Creators", row: null, column: "creator_id", text: `creator ${creatorId} has no invitation` });
      }
    }
  }

  if (issues.length > 0) {
    return { status: "BLOCKED", issues: issues.slice(0, 50).concat(issues.length > 50 ? [overflowIssue(issues.length)] : []), notes };
  }

  return {
    status: "OK",
    plan: { creators: [...parsedCreators.values()], invitations: parsedInvitations },
    notes,
  };
}

interface FeeCell {
  row: number;
  column: string;
  value: number;
}

/** V10's last clause: a fee 100 times away from the file's median, either way, is a slipped zero rather than a price. */
function checkFeeOutliers(fees: FeeCell[], issues: Issue[]) {
  const sorted = fees.map((f) => f.value).sort((a, b) => a - b);
  const median = (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
  for (const { row, column, value } of fees) {
    if (value >= median * 100 || value * 100 <= median) {
      issues.push(issue("V10", "Creators", row, column, value, `is 100 times or more away from the file's median fee (${median})`, "Check for a missing or extra zero."));
    }
  }
}

function overflowIssue(total: number): Issue {
  return {
    code: "V00",
    sheet: "(summary)",
    row: null,
    column: null,
    value: null,
    problem: `${total} issues found; showing the first 50`,
    fix: "Fix the issues above, then re-upload.",
  };
}

function parseFeeField(
  raw: unknown,
  sheet: string,
  fileRow: number,
  column: string,
  ctx: ValidateContext,
  issues: Issue[],
): { ok: true; value: number } | { ok: false } {
  if (isBlankCell(raw)) {
    issues.push(issue("V05", sheet, fileRow, column, raw, "required field is blank", `Fill in ${column}.`));
    return { ok: false };
  }
  const parsed = parseRosterFee(raw);
  if (!parsed.ok) {
    issues.push(issue("V09", sheet, fileRow, column, raw, parsed.reason, "Enter a clean integer rupee amount, e.g. 10000 or Rs. 10,000."));
    return { ok: false };
  }
  if (parsed.value > ctx.feeHardMax) {
    issues.push(issue("V09", sheet, fileRow, column, raw, `exceeds the hard cap of ${ctx.feeHardMax}`, `Lower ${column} below ${ctx.feeHardMax}.`));
    return { ok: false };
  }
  return { ok: true, value: parsed.value };
}

function checkRequiredColumns(sheet: SheetTable | null, sheetName: string, required: readonly string[], issues: Issue[], notes: Note[]) {
  if (!sheet) return;
  for (const col of required) {
    if (!sheet.headers.includes(col)) {
      issues.push(issue("V03", sheetName, null, col, null, "required column is missing", `Add a ${col} column.`));
    }
  }
  for (const dup of sheet.duplicateHeaders) {
    issues.push(issue("V03", sheetName, null, dup, null, "required column is duplicated", `Keep only one ${dup} column.`));
  }
  for (const problem of sheet.structuralIssues) {
    issues.push(issue("V04", sheetName, null, null, null, problem, "Flatten the sheet to a single plain table."));
  }
  if (sheet.hasErrorCell) {
    issues.push(issue("V01", sheetName, null, null, null, "a cell holds a spreadsheet error value", "Fix the formula or replace it with a plain value."));
  }
  if (sheet.hasUncachedFormula) {
    issues.push(issue("V01", sheetName, null, null, null, "a formula cell has no cached value (it reads as empty or 0)", "Open and save the file in Excel/Sheets so formulas cache a value, or type the value in place of the formula."));
  }
  const known = new Set([...required]);
  for (const h of sheet.headers) {
    if (!known.has(h) && !SENSITIVE_COLUMN_RE.test(h) && h !== "name" && h !== "niche") {
      notes.push({ sheet: sheetName, row: null, column: h, text: `extra column: ${h}` });
    }
  }
}
