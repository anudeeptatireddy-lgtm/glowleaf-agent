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
interface OutboxRow {
  id: number;
  invite_id: string | null;
  kind: string;
  to: string;
  subject: string;
  body: string;
  idempotency_key: string;
  message_id_header: string | null;
  status: string;
  attempts: number;
  lease_until: string | null;
  sent_at: string | null;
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
  outbox: OutboxRow[] = [];
  private nextOutboxId = 1;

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
    if (t.startsWith("INSERT INTO outbox")) {
      const [invite_id, kind, to, subject, body, idempotency_key, message_id_header] = params as [
        string | null, string, string, string, string, string, string,
      ];
      if (this.outbox.some((o) => o.idempotency_key === idempotency_key)) return [];
      const row: OutboxRow = {
        id: this.nextOutboxId++,
        invite_id,
        kind,
        to,
        subject,
        body,
        idempotency_key,
        message_id_header,
        status: "PENDING",
        attempts: 0,
        lease_until: null,
        sent_at: null,
      };
      this.outbox.push(row);
      return [{ id: row.id }];
    }
    if (t.startsWith("UPDATE outbox SET status = 'SENDING'")) {
      const [nowIso, leaseIso, limit] = params as [string, string, number];
      const now = new Date(nowIso).getTime();
      const claimable = this.outbox
        .filter((o) => o.status === "PENDING" || (o.status === "SENDING" && o.lease_until !== null && new Date(o.lease_until).getTime() < now))
        .slice(0, limit);
      for (const row of claimable) {
        row.status = "SENDING";
        row.lease_until = leaseIso;
        row.attempts += 1;
      }
      return claimable.map((row) => ({ ...row }));
    }
    if (t.startsWith("UPDATE outbox SET status = 'SENT'")) {
      const [id, sentAt] = params as [number, string];
      const row = this.outbox.find((o) => o.id === id);
      if (row) {
        row.status = "SENT";
        row.sent_at = sentAt;
      }
      return [];
    }
    if (t.startsWith("UPDATE outbox SET status = 'BLOCKED'")) {
      const [id] = params as [number];
      const row = this.outbox.find((o) => o.id === id);
      if (row) row.status = "BLOCKED";
      return [];
    }
    if (t.startsWith("UPDATE outbox SET status = 'PENDING'")) {
      const [id] = params as [number];
      const row = this.outbox.find((o) => o.id === id);
      if (row) row.status = "PENDING";
      return [];
    }
    if (t.startsWith("UPDATE invitations SET") && t.includes("outbound_count = outbound_count + 1")) {
      // This harness's `invitations` rows don't carry budget-counter
      // columns (ingestRun tests don't need them) — a harmless no-op here.
      return [];
    }
    if (t.startsWith('SELECT message_id_header, "references" FROM messages')) return [];
    if (t.startsWith("INSERT INTO messages")) return [];
    if (t.startsWith("SELECT message_id_header FROM outbox WHERE idempotency_key")) {
      const [key] = params as [string];
      return this.outbox.filter((o) => o.idempotency_key === key).map((o) => ({ message_id_header: o.message_id_header }));
    }
    throw new Error(`FakeNeonDb: unhandled query: ${t}`);
  }

  private transaction(fn: (txn: (text: string, params?: unknown[]) => Promise<any[]>) => Promise<any[]>[]): Promise<any[][]> {
    const queries = fn((text, params = []) => this.run(text, params));
    return Promise.all(queries);
  }
}
