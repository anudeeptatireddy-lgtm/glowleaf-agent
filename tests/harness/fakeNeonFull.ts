/**
 * A fuller in-memory Neon stand-in, purpose-built for the pipelineTick.ts
 * integration test — it mirrors the real column shapes closely enough that
 * swapping this for a real Neon branch later should need only query-text
 * matching, not a different data model. Pattern-matches on SQL text
 * prefixes (like FakeNeonDb in fakeNeon.ts) rather than parsing SQL for
 * real, which is fine for the one scenario this file drives; it is not a
 * general-purpose SQL engine.
 */
export class FakeNeonFull {
  runs: Record<string, any>[] = [];
  invitations: Record<string, any>[] = [];
  messages: Record<string, any>[] = [];
  outbox: Record<string, any>[] = [];
  escalations: Record<string, any>[] = [];
  events: Record<string, any>[] = [];
  suppression: { email_norm: string; reason: string; source_message_id: string }[] = [];
  private nextOutboxId = 1;

  client = async (text: string, params: unknown[] = []): Promise<any[]> => this.run(text, params);

  private async run(text: string, params: unknown[]): Promise<any[]> {
    const t = text.replace(/\s+/g, " ").trim();

    if (t.startsWith("INSERT INTO messages") && t.includes("'outbound'")) {
      const [invite_id, message_id_header, in_reply_to, references, to, subject, received_at, clean_text] = params as any[];
      // INSERT INTO outbox (below) leaves a bare stand-in row; production only writes this row after sending, with the real threading headers.
      const standIn = this.messages.find((m) => m.message_id_header === message_id_header);
      if (standIn) {
        if (standIn.direction === "outbound") Object.assign(standIn, { in_reply_to, references, clean_text });
        return [];
      }
      this.messages.push({ direction: "outbound", invite_id, message_id_header, in_reply_to, references, from: "agent", to, subject, received_at, processed_at: received_at, attempts: 0, clean_text });
      return [];
    }
    if (t.startsWith('SELECT message_id_header, "references" FROM messages')) {
      const [inviteId] = params as [string];
      const rows = this.messages.filter((m) => m.direction === "inbound" && m.invite_id === inviteId);
      const last = rows[rows.length - 1];
      return last ? [{ message_id_header: last.message_id_header, references: last.references }] : [];
    }
    if (t.startsWith("SELECT message_id_header FROM outbox WHERE idempotency_key")) {
      const [key] = params as [string];
      return this.outbox.filter((o) => o.idempotency_key === key).map((o) => ({ message_id_header: o.message_id_header }));
    }
    if (t.startsWith("SELECT e.id, e.invite_id")) {
      const [managerFrom] = params as [string];
      return this.escalations
        .map((e) => ({ e, inv: this.invitations.find((i) => i.invite_id === e.invite_id) }))
        .filter(({ inv }) => inv && String(inv.manager_email).toLowerCase() === managerFrom)
        .map(({ e, inv }) => ({ id: e.id, invite_id: e.invite_id, reason: e.reason, status: e.status, thread_root_message_id: e.thread_root_message_id ?? null, manager_email: inv!.manager_email }));
    }
    if (t.startsWith("UPDATE escalations SET thread_root_message_id")) {
      const [id, root] = params as [number, string];
      const e = this.escalations.find((x) => x.id === id);
      if (e) e.thread_root_message_id = root;
      return [];
    }
    if (t.startsWith("SELECT thread_root_message_id FROM escalations WHERE invite_id")) {
      const [inviteId] = params as [string];
      const rows = this.escalations.filter((e) => e.invite_id === inviteId && e.thread_root_message_id);
      const last = rows[rows.length - 1];
      return last ? [{ thread_root_message_id: last.thread_root_message_id }] : [];
    }
    if (t.startsWith('SELECT in_reply_to, "references" FROM messages WHERE message_id_header = ANY')) {
      const [ids, managerFrom] = params as [string[], string];
      return this.messages
        .filter((m) => ids.includes(m.message_id_header) && (m.direction === "outbound" || String(m.from ?? "").toLowerCase() === managerFrom))
        .map((m) => ({ in_reply_to: m.in_reply_to ?? null, references: m.references ?? null }));
    }
    if (t.startsWith("UPDATE escalations SET status = 'CLOSED'")) {
      const [id, decision, decidedAt] = params as [number, string, string];
      const e = this.escalations.find((x) => x.id === id);
      if (e) Object.assign(e, { status: "CLOSED", decision, decided_at: decidedAt });
      return [];
    }
    if (t.startsWith("UPDATE escalations SET decision = 'HANDLE'")) {
      const [id, decidedAt] = params as [number, string];
      const e = this.escalations.find((x) => x.id === id);
      if (e) Object.assign(e, { decision: "HANDLE", decided_at: decidedAt });
      return [];
    }
    if (t.startsWith("UPDATE invitations SET phase = 'DECLINED', decline_reason = 'MANAGER_DROP'")) {
      const [inviteId, closeAt] = params as [string, string];
      const row = this.invitations.find((i) => i.invite_id === inviteId);
      if (row) Object.assign(row, { phase: "DECLINED", decline_reason: "MANAGER_DROP", escalation_open: false, close_at: closeAt });
      return [];
    }
    if (t.startsWith("UPDATE invitations SET escalation_open = false, pending_fee = NULL")) {
      const [inviteId] = params as [string];
      const row = this.invitations.find((i) => i.invite_id === inviteId);
      if (row) Object.assign(row, { escalation_open: false, pending_fee: null });
      return [];
    }
    if (t.startsWith("UPDATE invitations SET phase = 'CONFIRMED', locked_fee = pending_fee")) {
      const [inviteId] = params as [string];
      const row = this.invitations.find((i) => i.invite_id === inviteId);
      if (row) Object.assign(row, { phase: "CONFIRMED", locked_fee: row.pending_fee, pending_fee: null, escalation_open: false });
      return [];
    }
    if (t.startsWith("UPDATE invitations SET escalation_open = false WHERE invite_id")) {
      const [inviteId] = params as [string];
      const row = this.invitations.find((i) => i.invite_id === inviteId);
      if (row) row.escalation_open = false;
      return [];
    }
    if (t.startsWith("INSERT INTO messages")) {
      const [message_id_header, in_reply_to, references, from, to, subject, received_at] = params as any[];
      if (this.messages.some((m) => m.message_id_header === message_id_header)) return [];
      this.messages.push({
        direction: "inbound",
        message_id_header,
        in_reply_to,
        references,
        from,
        to,
        subject,
        received_at,
        processed_at: null,
        invite_id: null,
        attempts: 0,
      });
      return [{ id: this.messages.length }];
    }
    if (t.startsWith("SELECT phase, escalation_open FROM invitations WHERE run_id")) {
      return this.invitations.filter((i) => i.run_id === params[0]).map((i) => ({ phase: i.phase, escalation_open: i.escalation_open }));
    }
    if (t.startsWith("SELECT id, reason, thread_root_message_id FROM escalations")) {
      return this.escalations
        .filter((e) => e.invite_id === params[0] && e.status === "OPEN")
        .map((e) => ({ id: e.id, reason: e.reason, thread_root_message_id: e.thread_root_message_id ?? null }));
    }
    if (t.startsWith("UPDATE invitations SET flags_json = flags_json ||") && t.includes("'reported' IS NULL")) {
      const [id, json] = params as [string, string];
      const row = this.invitations.find((i) => i.invite_id === id);
      if (row && row.flags_json?.reported === undefined) row.flags_json = { ...row.flags_json, ...JSON.parse(json) };
      return [];
    }
    if (t.startsWith("UPDATE invitations SET flags_json = flags_json ||")) {
      const [inviteId, json] = params as [string, string];
      const row = this.invitations.find((i) => i.invite_id === inviteId);
      if (row) row.flags_json = { ...row.flags_json, ...JSON.parse(json) };
      return [];
    }
    if (t.startsWith("SELECT i.invite_id, i.phase, i.locked_fee, i.escalation_open, i.manager_email, i.flags_json")) {
      return this.invitations
        .filter((i) => this.runs.find((r) => r.run_id === i.run_id)?.status === "SUMMARISED")
        .sort((a, b) => a.run_id.localeCompare(b.run_id) || a.invite_id.localeCompare(b.invite_id))
        .map((i) => ({ ...i, uploader: this.runs.find((r) => r.run_id === i.run_id)!.uploader }));
    }
    if (t.startsWith("UPDATE escalations SET reason")) {
      const [inviteId, reason] = params as [string, string];
      const e = this.escalations.find((x) => x.invite_id === inviteId && x.status === "OPEN" && x.reason !== reason);
      if (!e) return [];
      e.reason = reason;
      return [{ id: e.id }];
    }
    if (t.startsWith("SELECT 1 FROM outbox WHERE idempotency_key")) {
      return this.outbox.some((o) => o.idempotency_key === params[0]) ? [{ "?column?": 1 }] : [];
    }
    if (t.startsWith("INSERT INTO messages") && t.includes("DO UPDATE SET processed_at")) {
      const [header, from, to, subject, at] = params as string[];
      const m = this.messages.find((x) => x.message_id_header === header);
      if (m) m.processed_at = at;
      else this.messages.push({ direction: "inbound", message_id_header: header, from, to, subject, received_at: at, processed_at: at, attempts: 0 });
      return [];
    }
    if (t.startsWith("SELECT 1 FROM messages WHERE message_id_header = $1 AND processed_at IS NOT NULL")) {
      const [header] = params as [string];
      return this.messages.some((m) => m.message_id_header === header && m.processed_at) ? [{ "?column?": 1 }] : [];
    }
    if (t.startsWith("UPDATE messages SET attempts = attempts + 1 WHERE message_id_header")) {
      const [header, max] = params as [string, number];
      const m = this.messages.find((x) => x.message_id_header === header);
      if (!m || m.direction !== "inbound" || m.processed_at || (m.attempts ?? 0) >= max) return [];
      m.attempts = (m.attempts ?? 0) + 1;
      return [{ id: 1, invite_id: m.invite_id ?? null }];
    }
    if (t.startsWith("UPDATE messages SET invite_id = $2")) {
      const m = this.messages.find((x) => x.message_id_header === params[0]);
      if (m) m.invite_id = params[1];
      return [];
    }
    if (t.startsWith("UPDATE messages SET clean_text = $2")) {
      const m = this.messages.find((x) => x.message_id_header === params[0]);
      if (m) m.clean_text = params[1];
      return [];
    }
    if (t.startsWith("INSERT INTO events")) {
      const [invite_id, actor, evidence] = params as string[];
      this.events.push({ invite_id, actor, type: "CONFIRMED", evidence_json: JSON.parse(evidence) });
      return [];
    }
    if (t.startsWith("UPDATE messages SET processed_at = $2, invite_id = $3, attempts")) {
      const [message_id_header, processed_at, invite_id] = params as any[];
      const m = this.messages.find((x) => x.message_id_header === message_id_header);
      if (m) {
        m.processed_at = processed_at;
        m.invite_id = invite_id;
        m.attempts += 1;
      }
      return [];
    }
    if (t.startsWith("UPDATE messages SET processed_at = $2, invite_id = $3")) {
      const [message_id_header, processed_at, invite_id] = params as any[];
      const m = this.messages.find((x) => x.message_id_header === message_id_header);
      if (m) {
        m.processed_at = processed_at;
        m.invite_id = invite_id;
      }
      return [];
    }
    if (t.startsWith("UPDATE messages SET processed_at = $2")) {
      const [message_id_header, processed_at] = params as any[];
      const m = this.messages.find((x) => x.message_id_header === message_id_header);
      if (m) m.processed_at = processed_at;
      return [];
    }
    if (t.startsWith("SELECT message_id_header, invite_id FROM messages")) {
      return this.messages.filter((m) => m.direction === "outbound" && m.invite_id).map((m) => ({ message_id_header: m.message_id_header, invite_id: m.invite_id }));
    }

    if (t.startsWith("SELECT invite_id, campaign FROM invitations WHERE lower(creator_email)")) {
      const [email] = params as [string];
      return this.invitations
        .filter((i) => i.creator_email.toLowerCase() === email && ["OFFERED", "CLARIFYING", "COUNTERED"].includes(i.phase))
        .map((i) => ({ invite_id: i.invite_id, campaign: i.campaign }));
    }
    if (t.startsWith("SELECT * FROM invitations WHERE invite_id")) {
      const [inviteId] = params as [string];
      const row = this.invitations.find((i) => i.invite_id === inviteId);
      return row ? [{ ...row }] : [];
    }
    if (t.startsWith("UPDATE invitations SET") && t.includes("phase = COALESCE($2")) {
      const [inviteId, phase, lockedFee, pendingFee, escalationOpen, escalationReason, declineReason, lastInboundAt, flagsJson, clearPending] =
        params as any[];
      const row = this.invitations.find((i) => i.invite_id === inviteId);
      if (row) {
        if (phase !== null) row.phase = phase;
        if (lockedFee !== null) row.locked_fee = lockedFee;
        if (phase === "DECLINED" || clearPending) row.pending_fee = null;
        else if (pendingFee !== null) row.pending_fee = pendingFee;
        if (escalationOpen !== null) row.escalation_open = escalationOpen;
        if (escalationReason !== null) row.escalation_reason = escalationReason;
        if (declineReason !== null) row.decline_reason = declineReason;
        row.last_inbound_at = lastInboundAt;
        row.flags_json = { ...row.flags_json, ...JSON.parse(flagsJson) };
        if (phase === "DECLINED") row.close_at = row.close_at ?? lastInboundAt;
        else if (phase === "CONFIRMED") row.close_at = null;
      }
      return [];
    }
    if (t.startsWith("UPDATE invitations SET escalation_open = true")) {
      const [inviteId] = params as [string];
      const row = this.invitations.find((i) => i.invite_id === inviteId);
      if (row) {
        row.escalation_open = true;
        row.escalation_reason = "AGENT_ERROR";
      }
      return [];
    }
    if (t.startsWith("UPDATE invitations SET") && t.includes("outbound_count = outbound_count + 1")) {
      const [inviteId, lastOutboundAt] = params as [string, string];
      const row = this.invitations.find((i) => i.invite_id === inviteId);
      if (row) {
        for (const col of ["clarifications_sent", "reminders_sent", "counters_sent", "holds_sent"]) {
          if (t.includes(`${col} = ${col} + 1`)) row[col] += 1;
        }
        row.outbound_count += 1;
        row.last_outbound_at = lastOutboundAt;
      }
      return [];
    }
    if (t.startsWith("UPDATE invitations SET phase = 'NO_RESPONSE', close_at = COALESCE(close_at, $2) WHERE invite_id")) {
      const [inviteId, closeAt] = params as [string, string];
      const row = this.invitations.find((i) => i.invite_id === inviteId);
      if (row) {
        row.phase = "NO_RESPONSE";
        row.close_at = row.close_at ?? closeAt;
      }
      return [];
    }
    if (t.startsWith("UPDATE invitations SET phase = 'NO_RESPONSE', close_at = COALESCE(close_at, $2) WHERE run_id")) {
      const [runId, closeAt] = params as [string, string];
      for (const row of this.invitations) {
        if (row.run_id === runId && ["OFFERED", "CLARIFYING", "COUNTERED"].includes(row.phase) && !row.escalation_open) {
          row.phase = "NO_RESPONSE";
          row.close_at = row.close_at ?? closeAt;
        }
      }
      return [];
    }
    if (t.startsWith("SELECT invite_id, phase, locked_fee, escalation_open")) {
      const [runId] = params as [string];
      return this.invitations
        .filter((i) => i.run_id === runId)
        .sort((a, b) => a.invite_id.localeCompare(b.invite_id))
        .map((i) => ({ invite_id: i.invite_id, phase: i.phase, locked_fee: i.locked_fee, escalation_open: i.escalation_open, manager_email: i.manager_email }));
    }
    if (t.startsWith("SELECT manager_email FROM invitations WHERE run_id")) {
      const [runId] = params as [string];
      return this.invitations.filter((i) => i.run_id === runId).map((i) => ({ manager_email: i.manager_email }));
    }
    if (t.includes("i.phase = 'QUEUED' AND r.status = 'ACTIVE'")) {
      const out: Record<string, any>[] = [];
      for (const inv of this.invitations) {
        if (inv.phase !== "QUEUED") continue;
        const run = this.runs.find((r) => r.run_id === inv.run_id);
        if (run?.status === "ACTIVE") out.push({ ...inv });
      }
      return out;
    }
    if (t.startsWith("UPDATE invitations SET phase = 'OFFERED' WHERE invite_id")) {
      const [inviteId] = params as [string];
      const inv = this.invitations.find((i) => i.invite_id === inviteId && i.phase === "QUEUED");
      if (!inv) return [];
      inv.phase = "OFFERED";
      return [{ invite_id: inviteId }];
    }
    if (t.startsWith("UPDATE runs SET first_send_at = COALESCE(first_send_at")) {
      const [runId, nowIso] = params as [string, string];
      const run = this.runs.find((r) => r.run_id === runId);
      if (run && !run.first_send_at) run.first_send_at = nowIso;
      return [];
    }
    if (t.includes("FROM invitations i JOIN runs r") && !t.startsWith("SELECT DISTINCT i.run_id")) {
      const out: Record<string, any>[] = [];
      for (const inv of this.invitations) {
        if (!["OFFERED", "CLARIFYING", "COUNTERED"].includes(inv.phase) || inv.escalation_open) continue;
        const run = this.runs.find((r) => r.run_id === inv.run_id);
        if (run?.status === "ACTIVE") out.push({ ...inv, first_send_at: run.first_send_at });
      }
      return out;
    }

    if (t.startsWith("SELECT status FROM runs WHERE run_id")) {
      const [runId] = params as [string];
      const run = this.runs.find((r) => r.run_id === runId);
      return run ? [{ status: run.status }] : [];
    }
    if (t.startsWith("SELECT DISTINCT i.run_id FROM invitations i JOIN runs r")) {
      const [email] = params as [string];
      const runIds = new Set(
        this.invitations
          .filter((i) => i.manager_email?.toLowerCase() === email)
          .map((i) => i.run_id)
          .filter((runId) => {
            const run = this.runs.find((r) => r.run_id === runId);
            return run && !["HALTED"].includes(run.status);
          }),
      );
      return [...runIds].map((run_id) => ({ run_id }));
    }
    if (t.startsWith("SELECT run_id FROM runs WHERE lower(uploader)")) {
      const [email] = params as [string];
      return this.runs.filter((r) => r.uploader.toLowerCase() === email && !["HALTED"].includes(r.status)).map((r) => ({ run_id: r.run_id }));
    }
    if (t.startsWith("UPDATE runs SET status = 'HALTED' WHERE run_id")) {
      const [runId] = params as [string];
      const run = this.runs.find((r) => r.run_id === runId);
      if (run && run.status !== "HALTED") run.status = "HALTED";
      return [];
    }
    if (t.startsWith("SELECT decision FROM escalations WHERE invite_id")) {
      const [inviteId] = params as [string];
      return this.escalations.filter((e) => e.invite_id === inviteId && e.decision === "HANDLE").map((e) => ({ decision: e.decision }));
    }
    if (t.startsWith("SELECT creator_name, campaign FROM invitations WHERE run_id")) {
      const [runId, inviteId] = params as [string, string];
      return this.invitations
        .filter((i) => i.run_id === runId && i.invite_id !== inviteId)
        .map((i) => ({ creator_name: i.creator_name, campaign: i.campaign }));
    }

    if (t.startsWith("INSERT INTO suppression")) {
      const [email_norm, reason, source_message_id] = params as any[];
      if (!this.suppression.some((s) => s.email_norm === email_norm)) this.suppression.push({ email_norm, reason, source_message_id });
      return [];
    }
    if (t.startsWith("SELECT email_norm FROM suppression")) {
      return this.suppression.map((s) => ({ email_norm: s.email_norm }));
    }
    if (t.startsWith("INSERT INTO escalations")) {
      const [inviteId, reason, urgent] = params as any[];
      if (this.escalations.some((e) => e.invite_id === inviteId && e.status === "OPEN")) {
        return []; // ON CONFLICT ... DO NOTHING
      }
      const id = this.escalations.length + 1;
      this.escalations.push({ id, invite_id: inviteId, reason, urgent, status: "OPEN" });
      return [{ id }];
    }

    if (t.startsWith("SELECT * FROM runs WHERE status = 'ACTIVE' AND first_send_at")) {
      return this.runs.filter((r) => r.status === "ACTIVE" && r.first_send_at).map((r) => ({ ...r }));
    }
    if (t.startsWith("SELECT run_id, first_send_at FROM runs WHERE status = 'ACTIVE' AND first_send_at")) {
      return this.runs
        .filter((r) => r.status === "ACTIVE" && r.first_send_at)
        .map((r) => ({ run_id: r.run_id, first_send_at: r.first_send_at }));
    }
    if (t.startsWith("SELECT invite_id, reason FROM escalations WHERE status = 'OPEN'")) {
      return this.escalations.filter((e) => e.status === "OPEN").map((e) => ({ invite_id: e.invite_id, reason: e.reason }));
    }
    if (t.startsWith("SELECT 1 FROM outbox WHERE invite_id")) {
      const [inviteId, graceCutoff] = params as [string, string | undefined];
      const found = this.outbox.some(
        (o) =>
          o.invite_id === inviteId &&
          (o.kind === "escalation" || o.kind === "M2") &&
          (o.status === "SENT" || (["PENDING", "SENDING"].includes(o.status) && (!o.created_at || !graceCutoff || o.created_at > graceCutoff))),
      );
      return found ? [{ "?column?": 1 }] : [];
    }
    if (t.startsWith("INSERT INTO outbox") && (t.includes("'summary'") || t.includes("'update'"))) {
      const [to, body, idempotencyKey] = params as any[];
      if (this.outbox.some((o) => o.idempotency_key === idempotencyKey)) return [];
      const kind = t.includes("'update'") ? "update" : "summary";
      const subject = kind === "update" ? "Creator outreach update" : "Creator outreach summary";
      const row = { id: this.nextOutboxId++, invite_id: null, kind, to, subject, body, idempotency_key: idempotencyKey, status: "PENDING", attempts: 0 };
      this.outbox.push(row);
      return [{ id: row.id }];
    }
    if (t.startsWith("UPDATE runs SET status = 'SUMMARISED'")) {
      const [runId, summarySentAt] = params as [string, string];
      const run = this.runs.find((r) => r.run_id === runId);
      if (run) {
        run.status = "SUMMARISED";
        run.summary_sent_at = summarySentAt;
      }
      return [];
    }

    if (t.startsWith("INSERT INTO outbox")) {
      const [invite_id, kind, to, subject, body, idempotency_key, message_id_header] = params as any[];
      if (this.outbox.some((o) => o.idempotency_key === idempotency_key)) return [];
      const row = { id: this.nextOutboxId++, invite_id, kind, to, subject, body, idempotency_key, message_id_header, status: "PENDING", attempts: 0 };
      this.outbox.push(row);
      this.messages.push({
        direction: "outbound",
        message_id_header,
        invite_id,
        from: "agent@glowleaf.example",
        to,
        subject,
        processed_at: new Date().toISOString(),
      });
      return [{ id: row.id }];
    }
    if (t.startsWith("UPDATE outbox SET status = 'SENDING'")) {
      const [nowIso, leaseIso, limit] = params as [string, string, number];
      const now = new Date(nowIso).getTime();
      const claimable = this.outbox
        .filter((o) => o.status === "PENDING" || (o.status === "SENDING" && o.lease_until && new Date(o.lease_until).getTime() < now))
        .slice(0, limit);
      for (const row of claimable) {
        row.status = "SENDING";
        row.lease_until = leaseIso;
        row.attempts = (row.attempts ?? 0) + 1;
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
    if (t.startsWith("UPDATE outbox SET status = 'PENDING' WHERE idempotency_key")) {
      const row = this.outbox.find((o) => o.idempotency_key === params[0] && o.status === "BLOCKED");
      if (row) row.status = "PENDING";
      return [];
    }
    if (t.startsWith("UPDATE outbox SET status = 'PENDING'")) {
      const [id] = params as [number];
      const row = this.outbox.find((o) => o.id === id);
      if (row) {
        row.status = "PENDING";
        if (t.includes("attempts - 1")) row.attempts -= 1;
      }
      return [];
    }
    if (t.startsWith("SELECT idempotency_key FROM outbox WHERE status = 'SENT'") || t.startsWith("SELECT idempotency_key, sent_at FROM outbox WHERE status = 'SENT'")) {
      return this.outbox.filter((o) => o.status === "SENT").map((o) => ({ idempotency_key: o.idempotency_key, sent_at: o.sent_at }));
    }

    throw new Error(`FakeNeonFull: unhandled query: ${t}`);
  }
}
