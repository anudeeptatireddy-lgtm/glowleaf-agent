// Every mail-touching module sits behind this interface (section 4, 14.1)
// so SimMail can stand in for real IMAP/SMTP in tests.

export interface InboundMail {
  messageId: string;
  inReplyTo?: string;
  references?: string;
  from: string;
  to: string;
  subject: string;
  bodyText: string;
  headers: Record<string, string>;
  attachments: { filename: string; contentType: string }[];
  /** Transport-specific token (e.g. an IMAP UID) a caller passes back to `confirmProcessed` once this message is durably stored. Undefined for transports (like SimMail) that don't need it. */
  cursorToken?: unknown;
  /** Set when this mail was found by the safety sweep rather than the UID cursor (the folder it was found in). */
  recoveredFrom?: string;
}

export interface OutboundMail {
  to: string;
  subject: string;
  body: string;
  messageId: string;
  inReplyTo?: string;
  references?: string;
}

export interface Transport {
  /** True when the last fetchNew() left mail unread for a later tick. */
  behind?: boolean;
  /** Per-folder summary of the last fetchNew()'s safety sweep, for diagnostics. Optional. */
  sweepLog?: string[];
  /** Poll for new mail since the stored cursor; never redelivers a Message-ID already seen. */
  fetchNew(): Promise<InboundMail[]>;
  /** Send and return once accepted by the transport (section 9.4). */
  send(mail: OutboundMail): Promise<void>;
  /** Look up the Sent folder by Message-ID, for crash reconciliation (11.2). */
  findSent(messageId: string): Promise<boolean>;
  /**
   * Call once a fetched message's `cursorToken` is durably persisted (e.g.
   * inserted into the `messages` table), so the transport can safely
   * advance its own read cursor only that far — never past what's actually
   * stored, or a crash between fetching and persisting would silently lose
   * that message on the next poll. Optional: transports with no cursor of
   * their own (SimMail) don't need it.
   */
  confirmProcessed?(token: unknown): Promise<void>;
}
