export interface FolderInfo {
  path: string;
  name: string;
  delimiter: string;
  specialUse?: string;
  flags: string[];
  messages?: number;
  unseen?: number;
}

export interface EmailAddress {
  address: string;
  name?: string;
}

export interface MessageSummary {
  folder: string;
  uid: number;
  messageId?: string;
  subject: string;
  date?: string;
  from: EmailAddress[];
  to: EmailAddress[];
  cc: EmailAddress[];
  flags: string[];
  size?: number;
  hasAttachments: boolean;
}

export interface AttachmentMeta {
  index: number;
  filename?: string;
  contentType: string;
  size: number;
  contentId?: string;
  inline: boolean;
}

export interface MessageDetail extends MessageSummary {
  replyTo: EmailAddress[];
  bcc: EmailAddress[];
  inReplyTo?: string;
  references: string[];
  text: string;
  textTruncated: boolean;
  originalTextLength: number;
  /** Opt-in email HTML. Treat this value as untrusted when displaying it. */
  html?: string;
  htmlTruncated?: boolean;
  originalHtmlLength?: number;
  attachments: AttachmentMeta[];
}

export interface ThreadResult {
  folder: string;
  uid: number;
  normalizedSubject: string;
  messages: MessageDetail[];
}

export interface SearchMessagesParams {
  folder?: string;
  query?: string;
  from?: string;
  to?: string;
  subject?: string;
  since?: string | Date;
  before?: string | Date;
  unseen?: boolean;
  flagged?: boolean;
  limit?: number;
  offset?: number;
}

export interface GetMessageParams {
  folder?: string;
  uid: number;
  includeHtml?: boolean;
  maxBodyChars?: number;
}

export interface GetThreadParams {
  folder?: string;
  uid: number;
  includeSent?: boolean;
  maxMessages?: number;
}

export interface DownloadAttachmentParams {
  folder?: string;
  uid: number;
  attachmentIndex?: number;
  filename?: string;
  outputDir?: string;
  returnBase64?: boolean;
}

export interface DownloadAttachmentResult {
  attachment: AttachmentMeta;
  filename: string;
  base64?: string;
  outputPath?: string;
}

type Recipients = string | EmailAddress | (string | EmailAddress)[];

export interface CreateDraftParams {
  to?: Recipients;
  cc?: Recipients;
  bcc?: Recipients;
  subject?: string;
  text?: string;
  html?: string;
  inReplyTo?: string;
  references?: string | string[];
}

export interface CreateDraftResult {
  folder: string;
  uid?: number;
  uidValidity?: string;
}

export interface MarkMessagesParams {
  folder?: string;
  uids: number[];
  seen?: boolean;
  flagged?: boolean;
}

export interface MoveMessagesParams {
  sourceFolder: string;
  destinationFolder: string;
  uids: number[];
}

export interface DeleteMessagesParams {
  folder?: string;
  uids: number[];
  permanent?: boolean;
}

export interface DeleteMessagesResult {
  folder: string;
  uids: number[];
  permanent: boolean;
  destinationFolder?: string;
}

export interface SendEmailParams extends CreateDraftParams {
  to: Recipients;
  subject: string;
}

export interface SendEmailResult {
  messageId: string;
  accepted: string[];
  rejected: string[];
  note: string;
}

export interface ReplyEmailParams {
  folder?: string;
  uid: number;
  text?: string;
  html?: string;
  replyAll?: boolean;
  asDraft?: boolean;
}

export type ReplyEmailResult =
  | ({ asDraft: true } & CreateDraftResult)
  | ({ asDraft: false } & SendEmailResult);

export interface VerifyConnectionResult {
  imap: boolean;
  smtp: boolean;
  imapError?: string;
  smtpError?: string;
}
