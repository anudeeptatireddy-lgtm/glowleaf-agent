import type { InboundMail, OutboundMail, Transport } from "./transport.js";

/**
 * In-memory IMAP/SMTP double (PRD 14.1). Real enough semantics for tests:
 * unique Message-IDs, a Sent folder, and an inbox the scenario script can
 * push replies into.
 */
export class SimMail implements Transport {
  behind = false;
  readonly sent: OutboundMail[] = [];
  private inbox: InboundMail[] = [];
  private seenMessageIds = new Set<string>();

  /** Scenario harness calls this to simulate a creator/manager reply arriving. */
  deliver(mail: InboundMail): void {
    this.inbox.push(mail);
  }

  async fetchNew(): Promise<InboundMail[]> {
    const fresh = this.inbox.filter((m) => !this.seenMessageIds.has(m.messageId));
    for (const m of fresh) this.seenMessageIds.add(m.messageId);
    return fresh;
  }

  async send(mail: OutboundMail): Promise<void> {
    this.sent.push(mail);
  }

  async findSent(messageId: string): Promise<boolean> {
    return this.sent.some((m) => m.messageId === messageId);
  }
}
