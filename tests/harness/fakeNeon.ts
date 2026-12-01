import type { NeonLike } from "../../src/ingest/ingestRun.js";

interface RunRow {
  run_id: string;
  uploader: string;
  file_sha256: string;
  status: string;
}
interface InvitationRow {
  invite_id: string;
  creator_id: string;
  campaign: string;
  phase: string;
}

/**
 * Just enough of the Neon HTTP driver's shape (callable + `.transaction()`)
 * to exercise ingestRun's handful of query patterns with no network
 * (definition of done, section 15). Grows alongside ingestRun's queries.
 */
export class FakeNeonDb {
  runs: RunRow[] = [];
  invitations: InvitationRow[] = [];
  suppression: string[] = [];

  client: NeonLike = Object.assign(
    async (text: string, params: unknown[] = []) => this.run(text, params),
    { transaction: this.transaction.bind(this) },
  ) as NeonLike;

  private async run(text: string, params: unknown[]): Promise<any[]> {
    const t = text.replace(/\s+/g, " ").trim();

    if (t.startsWith("SELECT run_id FROM runs WHERE file_sha256")) {
      const [sha] = params as [string];
      return this.runs.filter((r) => r.file_sha256 === sha && r.status !== "BLOCKED").map((r) => ({ run_id: r.run_id }));
    }
    if (t.startsWith("SELECT email_norm FROM suppression")) {
      return this.suppression.map((e) => ({ email_norm: e }));
    }
    if (t.startsWith("SELECT invite_id FROM invitations WHERE lower(invite_id) = ANY")) {
      const [ids] = params as [string[]];
      const set = new Set(ids);
      return this.invitations.filter((i) => set.has(i.invite_id.toLowerCase())).map((i) => ({ invite_id: i.invite_id }));
    }
    if (t.startsWith("SELECT invite_id FROM invitations WHERE lower(creator_id)")) {
      const [creatorId, campaign] = params as [string, string];
      return this.invitations
        .filter(
          (i) =>
            i.creator_id.toLowerCase() === creatorId &&
            i.campaign.toLowerCase() === campaign &&
            !["CONFIRMED", "DECLINED", "NO_RESPONSE"].includes(i.phase),
        )
        .map((i) => ({ invite_id: i.invite_id }));
    }
    if (t.startsWith("INSERT INTO runs")) {
      const [run_id, uploader, file_sha256] = params as [string, string, string];
      const status = /'(ACTIVE|BLOCKED)'/.exec(t)?.[1] ?? "ACTIVE";
      this.runs.push({ run_id, uploader, file_sha256, status });
      return [];
    }
    if (t.startsWith("INSERT INTO invitations")) {
      const [invite_id, , creator_id, , , campaign] = params as string[];
      this.invitations.push({ invite_id, creator_id, campaign, phase: "QUEUED" });
      return [];
    }
    throw new Error(`FakeNeonDb: unhandled query: ${t}`);
  }

  private transaction(fn: (txn: (text: string, params?: unknown[]) => Promise<any[]>) => Promise<any[]>[]): Promise<any[][]> {
    const queries = fn((text, params = []) => this.run(text, params));
    return Promise.all(queries);
  }
}
