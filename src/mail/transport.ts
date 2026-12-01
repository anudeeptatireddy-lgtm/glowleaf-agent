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
  /** Poll for new mail since the stored cursor; never redelivers a Message-ID already seen. */
  fetchNew(): Promise<InboundMail[]>;
  /** Send and return once accepted by the transport (section 9.4). */
  send(mail: OutboundMail): Promise<void>;
  /** Look up the Sent folder by Message-ID, for crash reconciliation (11.2). */
  findSent(messageId: string): Promise<boolean>;
}
