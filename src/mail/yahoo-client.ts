import { mkdir, open, realpath, unlink } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { ImapFlow } from 'imapflow';
import type {
  FetchMessageObject, FetchQueryObject, ImapFlowOptions, ListResponse, MessageStructureObject, SearchObject,
} from 'imapflow';
import { simpleParser } from 'mailparser';
import type { AddressObject, Attachment, ParsedMail } from 'mailparser';
import nodemailer from 'nodemailer';
import type { SendMailOptions, SMTPTransportOptions } from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer';
import { assertModeAllowed } from '../config.js';
import type { AppConfig, MailMode } from '../config.js';
import {
  ConfigError, MailConnectionError, MailNotFoundError, PermissionError, ValidationError, sanitizeErrorMessage,
} from '../errors.js';
import { htmlToPlainText, normalizeSubject, resolveSafeOutputPath, sanitizeFilename, truncateText } from './sanitize.js';
import type {
  AttachmentMeta, CreateDraftParams, CreateDraftResult, DeleteMessagesParams, DeleteMessagesResult,
  DownloadAttachmentParams, DownloadAttachmentResult, EmailAddress, FolderInfo, GetMessageParams,
  GetThreadParams, MarkMessagesParams, MessageDetail, MessageSummary, MoveMessagesParams,
  ReplyEmailParams, ReplyEmailResult, SearchMessagesParams, SendEmailParams, SendEmailResult,
  ThreadResult, VerifyConnectionResult,
} from './types.js';

export type ImapClient = Pick<ImapFlow,
  'connect' | 'logout' | 'getMailboxLock' | 'list' | 'fetch' | 'fetchOne'
  | 'append' | 'messageFlagsAdd' | 'messageFlagsRemove' | 'messageMove' | 'messageDelete'
> & {
  readonly capabilities?: ReadonlyMap<string, boolean | number>;
  readonly enabled?: ReadonlySet<string>;
  readonly namespace?: ImapFlow['namespace'];
  search(criteria: SearchObject, options: { uid: true }): Promise<number[] | false | undefined>;
  on?(event: 'error', listener: (error: Error) => void): unknown;
  close?(): void;
};

export interface SmtpClient {
  verify(): Promise<boolean>;
  sendMail(options: SendMailOptions): Promise<Pick<SendEmailResult, 'messageId' | 'accepted' | 'rejected'>>;
  close?(): void;
}

export interface YahooMailServiceOptions {
  imapFactory?: (options: ImapFlowOptions) => ImapClient;
  smtpFactory?: (options: SMTPTransportOptions) => SmtpClient;
}

const uidOptions = { uid: true } as const;
const parseOptions = { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true };
const maxBase64Bytes = 2 * 1024 * 1024;
const mimeLineLength = 76;
const maxThreadSearchIds = 10;
const maxThreadCandidateHeaderBytes = 64 * 1024;
const maxThreadHeaderBytes = 2 * 1024 * 1024;
const threadHeaders = ['Message-ID', 'In-Reply-To', 'References'];

function sourceQuery(budget: number): FetchQueryObject {
  return { source: { start: 0, maxLength: budget + 1 }, envelope: true, flags: true, size: true, internalDate: true };
}

interface ThreadCandidate {
  folder: string;
  uid: number;
  messageId?: string;
  date?: string;
  size: number;
}

function integer(value: number, label: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ValidationError(label + ' must be an integer from ' + min + ' to ' + max + '.');
  }
  return value;
}

function checkedUid(uid: number): number {
  return integer(uid, 'UID', 1, 0xffffffff);
}

function checkedUids(uids: number[]): number[] {
  if (!uids.length) throw new ValidationError('Provide at least one message UID.');
  return [...new Set(uids.map(checkedUid))];
}

function optionalBoolean(value: boolean | undefined, label: string): void {
  if (value !== undefined && typeof value !== 'boolean') {
    throw new ValidationError(label + ' must be a boolean.');
  }
}

function isoDate(value?: Date | string): string | undefined {
  const date = value === undefined ? undefined : new Date(value);
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function searchDate(value: string | Date | undefined, label: string): Date | undefined {
  if (value === undefined) return undefined;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new ValidationError(label + ' must be a valid date.');
  return date;
}

function addresses(values: ReadonlyArray<{ address?: string; name?: string; group?: AddressObject['value'] }> = []): EmailAddress[] {
  return values.flatMap(({ address, name, group }) => {
    if (group) return addresses(group);
    if (!address) return [];
    return [{ address, ...(name ? { name } : {}) }];
  });
}

function parsedAddresses(value?: AddressObject | AddressObject[]): EmailAddress[] {
  return addresses([value ?? []].flat().flatMap((header) => header.value));
}

function ids(value?: string | string[]): string[] {
  const header = [value ?? []].flat().join(' ').trim();
  return header.match(/<[^<>\s]+>|[^\s<>]+/g) ?? [];
}

function idKey(id: string): string {
  return id.replace(/^<|>$/g, '');
}

function hasAttachments(node?: MessageStructureObject): boolean {
  if (!node) return false;
  if (node.disposition?.toLowerCase() === 'attachment' || node.dispositionParameters?.filename || node.parameters?.name) {
    return true;
  }
  const type = node.type.toLowerCase();
  if (type.startsWith('multipart/')) return node.childNodes?.some(hasAttachments) ?? false;
  return type !== 'text/plain' && type !== 'text/html' && type !== 'message/delivery-status';
}

function summarize(folder: string, message: FetchMessageObject): MessageSummary {
  const envelope = message.envelope;
  return {
    folder,
    uid: message.uid,
    messageId: envelope?.messageId,
    subject: envelope?.subject ?? '',
    date: isoDate(envelope?.date) ?? isoDate(message.internalDate),
    from: addresses(envelope?.from),
    to: addresses(envelope?.to),
    cc: addresses(envelope?.cc),
    flags: [...message.flags ?? []],
    size: message.size,
    hasAttachments: hasAttachments(message.bodyStructure),
  };
}

function attachmentMeta(attachment: Attachment, index: number): AttachmentMeta {
  return {
    index,
    filename: attachment.filename,
    contentType: attachment.contentType,
    size: attachment.size,
    contentId: attachment.contentId,
    inline: attachment.related || attachment.contentDisposition === 'inline',
  };
}

function messageDetail(folder: string, message: FetchMessageObject, mail: ParsedMail, max: number, includeHtml = false): MessageDetail {
  const rawHtml = typeof mail.html === 'string' ? mail.html : undefined;
  const text = rawHtml && !mail.text?.trim() ? htmlToPlainText(rawHtml) : mail.text ?? '';
  const body = truncateText(text, max);
  const html = includeHtml && rawHtml !== undefined ? truncateText(rawHtml, max) : undefined;
  return {
    ...summarize(folder, message),
    messageId: mail.messageId ?? message.envelope?.messageId,
    subject: mail.subject ?? message.envelope?.subject ?? '',
    date: isoDate(mail.date) ?? isoDate(message.envelope?.date) ?? isoDate(message.internalDate),
    from: parsedAddresses(mail.from),
    to: parsedAddresses(mail.to),
    cc: parsedAddresses(mail.cc),
    bcc: parsedAddresses(mail.bcc),
    replyTo: parsedAddresses(mail.replyTo),
    inReplyTo: mail.inReplyTo,
    references: ids(mail.references),
    text: body.text,
    textTruncated: body.truncated,
    originalTextLength: body.originalLength,
    ...(html && { html: html.text, htmlTruncated: html.truncated, originalHtmlLength: html.originalLength }),
    hasAttachments: mail.attachments.length > 0,
    attachments: mail.attachments.map(attachmentMeta),
  };
}

function validMessageSize(size: number | undefined): size is number {
  return size !== undefined && Number.isSafeInteger(size) && size > 0;
}

async function readMail(
  client: ImapClient, folder: string, uid: number, maxRawBytes: number,
  checkParts?: (structure: MessageStructureObject | undefined) => void,
) {
  const metadata = await client.fetchOne(uid, { size: true, bodyStructure: true }, uidOptions);
  if (!metadata) throw new MailNotFoundError('Message UID ' + uid + ' was not found in ' + folder + '.');
  if (!validMessageSize(metadata.size)) throw new ValidationError('The IMAP server did not report a valid message size.');
  if (metadata.size > maxRawBytes) throw new ValidationError('The message exceeds the raw message size limit.');
  checkParts?.(metadata.bodyStructure);

  const message = await client.fetchOne(uid, sourceQuery(maxRawBytes), uidOptions);
  if (!message || !message.source) throw new MailNotFoundError('Message UID ' + uid + ' was not found in ' + folder + '.');
  if (message.source.length > maxRawBytes) throw new ValidationError('The message exceeds the raw message size limit.');
  return {
    message,
    mail: await simpleParser(message.source, parseOptions),
    rawBytes: Math.max(metadata.size, message.source.length),
  };
}

function isUnencoded(encoding: string): boolean {
  return !encoding || ['7bit', '8bit', 'binary'].includes(encoding);
}

function* attachmentParts(node?: MessageStructureObject): Generator<MessageStructureObject> {
  if (!node) return;
  const type = node.type.toLowerCase();
  const disposition = node.disposition?.toLowerCase();
  if (type.startsWith('multipart/') || (type === 'message/rfc822' && disposition === 'inline'
    && isUnencoded(node.encoding?.toLowerCase() ?? '') && node.childNodes?.length)) {
    for (const child of node.childNodes ?? []) yield* attachmentParts(child);
  } else if ((disposition && disposition !== 'inline') || !['text/plain', 'text/html', 'message/delivery-status'].includes(type)) {
    yield node;
  }
}

function checkAttachmentSize(size: number, maxAttachmentBytes: number, base64: boolean): void {
  if (size > maxAttachmentBytes) throw new ValidationError('The attachment exceeds YAHOO_MAX_ATTACHMENT_BYTES.');
  if (base64 && 4 * Math.ceil(size / 3) > maxBase64Bytes) {
    throw new ValidationError('Base64 downloads are limited to 2 MB. Set YAHOO_ATTACHMENT_DIR to save the attachment.');
  }
}

function checkAttachmentPart(
  structure: MessageStructureObject | undefined, params: DownloadAttachmentParams, maxAttachmentBytes: number, base64: boolean,
): void {
  const parts = [...attachmentParts(structure)];
  const filename = (part: MessageStructureObject) => part.dispositionParameters?.filename ?? part.parameters?.name;
  const part = params.attachmentIndex === undefined
    ? parts.find((node) => filename(node) === params.filename)
    : parts[params.attachmentIndex];
  if (!part || (params.filename !== undefined && filename(part) !== params.filename) || !validMessageSize(part.size)) return;

  const encoding = part.encoding?.toLowerCase() ?? '';
  if (encoding === 'base64') {
    // Allow room for folded lines. The decoded length is checked after parsing.
    checkAttachmentSize(Math.floor(part.size / 2), maxAttachmentBytes, base64);
  } else if (isUnencoded(encoding)) {
    checkAttachmentSize(part.size, maxAttachmentBytes, base64);
  }
}

function isSelectableFolder(folder: ListResponse): boolean {
  return !folder.flags.has('\\Noselect') && !folder.flags.has('\\NonExistent');
}

function specialFolder(folders: ListResponse[], specialUse: string, ...fallbacks: string[]): string | undefined {
  const selectable = folders.filter(isSelectableFolder);
  const special = selectable.find((folder) => folder.specialUse === specialUse);
  if (special) return special.path;
  for (const fallback of fallbacks) {
    const match = selectable.find((folder) => folder.path.toLowerCase() === fallback.toLowerCase());
    if (match) return match.path;
  }
  return undefined;
}

function sameMailbox(a: string, b: string): boolean {
  return a === b || (a.toUpperCase() === 'INBOX' && b.toUpperCase() === 'INBOX');
}

function namespacedMailbox(path: string, prefix: string): string {
  if (sameMailbox(path, 'INBOX') || path.toLowerCase().startsWith(prefix.toLowerCase())) return path;
  return prefix + path;
}

function requireScopedExpunge(client: ImapClient, moving: boolean): void {
  const capabilities = client.capabilities;
  if (!capabilities) return;

  const rev2 = client.enabled?.has('IMAP4REV2') || (capabilities.has('IMAP4rev2') && !capabilities.has('IMAP4rev1'));
  if (rev2 || capabilities.has('UIDPLUS') || (moving && capabilities.has('MOVE'))) return;

  // ImapFlow would otherwise use EXPUNGE, which can remove unrelated messages already flagged \Deleted.
  throw new MailConnectionError('The IMAP server cannot ' + (moving ? 'move' : 'delete') + ' messages by UID safely.');
}

async function searchUids(client: ImapClient, criteria: SearchObject): Promise<number[]> {
  const uids = await client.search(criteria, uidOptions);
  if (!uids) throw new MailConnectionError('IMAP did not complete the message search.');
  return uids;
}

function byDate(a: Pick<ThreadCandidate, 'date' | 'uid'>, b: Pick<ThreadCandidate, 'date' | 'uid'>): number {
  return (a.date ?? '').localeCompare(b.date ?? '') || a.uid - b.uid;
}

function threadKey(candidate: Pick<ThreadCandidate, 'folder' | 'uid' | 'messageId'>): string {
  return candidate.messageId ? 'id:' + idKey(candidate.messageId) : 'uid:' + candidate.folder + ':' + candidate.uid;
}

function participants(message: Pick<MessageDetail, 'from' | 'to' | 'cc'>): Set<string> {
  return new Set([...message.from, ...message.to, ...message.cc].map(({ address }) => address.toLowerCase()));
}

function sharesParticipant(target: Set<string>, candidate: Set<string>, ownAddress?: string): boolean {
  if ([...candidate].some((address) => address !== ownAddress && target.has(address))) return true;
  return ownAddress !== undefined && target.has(ownAddress) && candidate.has(ownAddress)
    && (target.size === 1 && candidate.size === 1);
}

async function findThreadMatches(
  client: ImapClient, folder: string, target: MessageDetail, subject: string, targetIds: Set<string>,
  remainingBytes: number, headerBudget: { remaining: number }, ownAddress?: string,
): Promise<ThreadCandidate[]> {
  const searchIds = new Set([
    ...ids(target.messageId).slice(0, 1),
    ...ids(target.inReplyTo).slice(0, 1),
    ...target.references.slice(0, 1),
    ...target.references.slice().reverse(),
  ].map(idKey));
  const criteria: SearchObject[] = [];
  for (const id of [...searchIds].slice(0, maxThreadSearchIds)) {
    for (const header of threadHeaders) criteria.push({ header: { [header]: id } });
  }
  if (subject) criteria.push({ subject });
  if (!criteria.length) return [];

  const uids = await searchUids(client, criteria.length === 1 ? criteria[0] : { or: criteria });
  const targetParticipants = participants(target);
  const targetHasReplyChain = Boolean(target.inReplyTo || target.references.length);
  const matches: ThreadCandidate[] = [];
  for (let offset = 0; offset < uids.length; offset += 100) {
    const batch = uids.slice(offset, offset + 100).filter((uid) => uid !== target.uid || !sameMailbox(folder, target.folder));
    if (!batch.length) continue;

    const metadata = new Map<number, Pick<FetchMessageObject, 'envelope' | 'internalDate'> & { size: number }>();
    for await (const { uid, envelope, internalDate, size } of client.fetch(batch, { envelope: true, internalDate: true, size: true }, uidOptions)) {
      if (validMessageSize(size) && size <= remainingBytes) metadata.set(uid, { envelope, internalDate, size });
    }
    if (!metadata.size) continue;

    for await (const row of client.fetch([...metadata.keys()], { headers: threadHeaders }, uidOptions)) {
      const candidate = metadata.get(row.uid);
      if (!candidate) continue;
      const headerBytes = row.headers?.length ?? 0;
      if (headerBytes > maxThreadCandidateHeaderBytes || headerBytes > headerBudget.remaining) continue;
      headerBudget.remaining -= headerBytes;
      const { envelope, internalDate, size } = candidate;
      const headers = row.headers?.length ? await simpleParser(row.headers, parseOptions) : undefined;
      const messageId = headers?.messageId ?? envelope?.messageId;
      const replyIds = [...ids(headers?.inReplyTo ?? envelope?.inReplyTo), ...ids(headers?.references)];
      const linkedIds = [...ids(messageId), ...replyIds];
      const subjectMatches = subject && normalizeSubject(envelope?.subject ?? '').toLowerCase() === subject.toLowerCase();
      const exactLink = linkedIds.some((id) => targetIds.has(idKey(id)));
      const conflictingChains = targetHasReplyChain && replyIds.length > 0;
      if (exactLink || (subjectMatches && !conflictingChains
        && sharesParticipant(targetParticipants, participants({
          from: addresses(envelope?.from), to: addresses(envelope?.to), cc: addresses(envelope?.cc),
        }), ownAddress))) {
        matches.push({
          folder, uid: row.uid, messageId, size, date: isoDate(envelope?.date) ?? isoDate(internalDate),
        });
      }
      if (!headerBudget.remaining) return matches;
    }
  }
  return matches;
}

async function saveAttachment(directory: string, filename: string, content: Buffer): Promise<string> {
  const base = resolve(directory);
  await mkdir(base, { recursive: true });
  const realBase = await realpath(base);
  const extension = extname(filename);
  const stem = filename.slice(0, filename.length - extension.length);

  for (let suffix = 0; ; suffix += 1) {
    const name = suffix ? stem + '-' + suffix + extension : filename;
    const path = resolveSafeOutputPath(realBase, name);
    // Exclusive creation also skips existing links and prevents concurrent downloads from overwriting each other.
    const file = await open(path, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'EEXIST') return undefined;
      throw error;
    });
    if (!file) continue;

    try {
      try {
        await file.writeFile(content);
      } finally {
        await file.close();
      }
    } catch (error) {
      await unlink(path).catch(() => undefined);
      throw error;
    }
    return path;
  }
}

export class YahooMailService {
  private readonly imapFactory: NonNullable<YahooMailServiceOptions['imapFactory']>;
  private readonly smtpFactory: NonNullable<YahooMailServiceOptions['smtpFactory']>;
  private readonly maxRawMessageBytes: number;

  constructor(private readonly config: AppConfig, options: YahooMailServiceOptions = {}) {
    this.imapFactory = options.imapFactory ?? ((settings) => new ImapFlow(settings));
    this.smtpFactory = options.smtpFactory ?? ((settings) => nodemailer.createTransport(settings));
    const encodedBytes = 4 * Math.ceil(config.maxAttachmentBytes / 3);
    const foldedBytes = encodedBytes + 2 * Math.ceil(encodedBytes / mimeLineLength);
    this.maxRawMessageBytes = Math.max(foldedBytes + 1024 * 1024, 15 * 1024 * 1024);
  }

  private allow(required: MailMode, action: string): void {
    assertModeAllowed(this.config.mode, required, action);
  }

  private credentials(): { user: string; pass: string } {
    if (!this.config.email || !this.config.appPassword) {
      throw new ConfigError('Set YAHOO_EMAIL and YAHOO_APP_PASSWORD to connect to Yahoo Mail.');
    }
    return { user: this.config.email, pass: this.config.appPassword };
  }

  private safeMessage(error: unknown): string {
    const { email, appPassword, mcpHttp } = this.config;
    const secrets = [email, appPassword, mcpHttp.authToken];
    if (appPassword) {
      const compact = appPassword.replace(/[\s\p{White_Space}]/gu, '');
      secrets.push(Buffer.from(compact).toString('base64'));
      if (email) secrets.push(Buffer.from('\0' + email + '\0' + compact).toString('base64'));
    }
    return sanitizeErrorMessage(error, secrets.filter((value): value is string => Boolean(value)));
  }

  private async withImap<T>(operation: (client: ImapClient) => Promise<T>): Promise<T> {
    const auth = this.credentials();
    const timeout = this.config.requestTimeoutMs;
    let client: ImapClient | undefined;
    try {
      client = this.imapFactory({
        ...this.config.imap,
        auth,
        logger: false,
        disableAutoIdle: true,
        doSTARTTLS: this.config.imap.secure ? undefined : true,
        connectionTimeout: timeout,
        greetingTimeout: timeout,
        socketTimeout: timeout,
      });
      // Socket errors can also arrive as EventEmitter events. The operation handles command failures.
      client.on?.('error', () => undefined);
      await client.connect();
      return await operation(client);
    } catch (error) {
      const message = this.safeMessage(error);
      if (error instanceof MailNotFoundError) throw new MailNotFoundError(message);
      if (error instanceof PermissionError) throw new PermissionError(message);
      if (error instanceof ValidationError) throw new ValidationError(message);
      throw new MailConnectionError('IMAP operation failed. ' + message);
    } finally {
      try {
        await client?.logout();
      } catch {
        this.closeQuietly(client);
      }
    }
  }

  private async withMailbox<T>(
    client: ImapClient, folder: string, readOnly: boolean, operation: () => Promise<T>,
  ): Promise<T> {
    const lock = await client.getMailboxLock(folder, { readOnly, acquireTimeout: this.config.requestTimeoutMs });
    try {
      return await operation();
    } finally {
      lock.release();
    }
  }

  private async withSmtp<T>(operation: (client: SmtpClient) => Promise<T>): Promise<T> {
    const auth = this.credentials();
    const timeout = this.config.requestTimeoutMs;
    let client: SmtpClient | undefined;
    try {
      client = this.smtpFactory({
        ...this.config.smtp,
        auth,
        requireTLS: !this.config.smtp.secure,
        connectionTimeout: timeout,
        greetingTimeout: timeout,
        socketTimeout: timeout,
        dnsTimeout: timeout,
        disableFileAccess: true,
        disableUrlAccess: true,
      });
      return await operation(client);
    } catch (error) {
      throw new MailConnectionError('SMTP operation failed. ' + this.safeMessage(error));
    } finally {
      this.closeQuietly(client);
    }
  }

  private closeQuietly(client?: ImapClient | SmtpClient): void {
    try {
      client?.close?.();
    } catch {
      // Cleanup errors must not overwrite a completed operation or expose transport details.
    }
  }

  async verifyConnection(): Promise<VerifyConnectionResult> {
    this.allow('read-only', 'Verify connection');
    this.credentials();
    const [imap, smtp] = await Promise.allSettled([
      this.withImap((client) => this.withMailbox(client, 'INBOX', true, async () => true)),
      this.withSmtp((client) => client.verify()),
    ]);
    return {
      imap: imap.status === 'fulfilled',
      smtp: smtp.status === 'fulfilled' && smtp.value === true,
      ...(imap.status === 'rejected' && { imapError: this.safeMessage(imap.reason) }),
      ...(smtp.status === 'rejected' && { smtpError: this.safeMessage(smtp.reason) }),
    };
  }

  async listFolders({ includeCounts }: { includeCounts?: boolean } = {}): Promise<FolderInfo[]> {
    this.allow('read-only', 'List folders');
    return this.withImap(async (client) => {
      const rows = await client.list({ statusQuery: includeCounts ? { messages: true, unseen: true } : undefined });
      return rows.map(({ path, name, delimiter, specialUse, flags, status }) => ({
        path, name, delimiter, specialUse, flags: [...flags], messages: status?.messages, unseen: status?.unseen,
      }));
    });
  }

  async searchMessages(params: SearchMessagesParams = {}): Promise<MessageSummary[]> {
    this.allow('read-only', 'Search messages');
    const folder = params.folder ?? 'INBOX';
    const limit = Math.min(integer(params.limit ?? 20, 'limit', 1), 100);
    const offset = integer(params.offset ?? 0, 'offset', 0);
    const criteria: SearchObject = {};
    if (params.query) criteria.text = params.query;
    if (params.from) criteria.from = params.from;
    if (params.to) criteria.to = params.to;
    if (params.subject) criteria.subject = params.subject;
    if (params.since !== undefined) criteria.since = searchDate(params.since, 'since');
    if (params.before !== undefined) criteria.before = searchDate(params.before, 'before');
    if (params.unseen !== undefined) criteria.seen = !params.unseen;
    if (params.flagged !== undefined) criteria.flagged = params.flagged;
    if (!Object.keys(criteria).length) criteria.all = true;

    return this.withImap((client) => this.withMailbox(client, folder, true, async () => {
      const uids = (await searchUids(client, criteria)).slice().sort((a, b) => b - a).slice(offset, offset + limit);
      if (!uids.length) return [];

      const messages: MessageSummary[] = [];
      const query = { envelope: true, flags: true, size: true, bodyStructure: true, internalDate: true };
      for await (const message of client.fetch(uids, query, uidOptions)) {
        messages.push(summarize(folder, message));
      }
      return messages.sort((a, b) => b.uid - a.uid);
    }));
  }

  async getMessage(params: GetMessageParams): Promise<MessageDetail> {
    this.allow('read-only', 'Get message');
    const folder = params.folder ?? 'INBOX';
    const uid = checkedUid(params.uid);
    const max = Math.min(integer(params.maxBodyChars ?? this.config.maxBodyChars, 'maxBodyChars', 1), this.config.maxBodyChars);
    const { message, mail } = await this.withImap((client) =>
      this.withMailbox(client, folder, true, () => readMail(client, folder, uid, this.maxRawMessageBytes)));
    return messageDetail(folder, message, mail, max, params.includeHtml === true);
  }

  async getThread(params: GetThreadParams): Promise<ThreadResult> {
    this.allow('read-only', 'Get thread');
    const folder = params.folder ?? 'INBOX';
    const uid = checkedUid(params.uid);
    const max = integer(params.maxMessages ?? 25, 'maxMessages', 1);
    return this.withImap(async (client) => {
      const { message, mail, rawBytes } = await this.withMailbox(client, folder, true, () =>
        readMail(client, folder, uid, this.maxRawMessageBytes));
      const target = messageDetail(folder, message, mail, this.config.maxBodyChars);
      const subject = normalizeSubject(target.subject);
      const targetIds = new Set([...ids(target.messageId), ...ids(target.inReplyTo), ...target.references].map(idKey));
      const result = { folder, uid, normalizedSubject: subject, messages: [target] };
      if (max === 1 || rawBytes === this.maxRawMessageBytes || (!subject && !targetIds.size)) return result;

      const folders = [folder];
      if (params.includeSent !== false) {
        const sent = specialFolder(await client.list(), '\\Sent', 'Sent', 'Sent Messages', 'Sent Items');
        if (sent && !sameMailbox(sent, folder)) folders.push(sent);
      }

      const targetKey = threadKey(target);
      const ownAddress = this.config.email?.toLowerCase();
      let remainingBytes = this.maxRawMessageBytes - rawBytes;
      const headerBudget = { remaining: Math.min(remainingBytes, maxThreadHeaderBytes) };
      const candidates = new Map<string, ThreadCandidate>();
      for (const mailbox of folders) {
        if (!headerBudget.remaining) break;
        const matches = await this.withMailbox(client, mailbox, true, () =>
          findThreadMatches(client, mailbox, target, subject, targetIds, remainingBytes, headerBudget, ownAddress));
        for (const match of matches) {
          const key = threadKey(match);
          if (key !== targetKey && !candidates.has(key)) candidates.set(key, match);
        }
      }

      const newest: ThreadCandidate[] = [];
      for (const candidate of [...candidates.values()].sort(byDate).reverse()) {
        if (newest.length === max - 1) break;
        if (candidate.size > remainingBytes) continue;
        newest.push(candidate);
        remainingBytes -= candidate.size;
      }

      let parsedBytes = rawBytes;
      for (const mailbox of folders) {
        const selected = newest.filter((candidate) => candidate.folder === mailbox);
        if (!selected.length) continue;

        await this.withMailbox(client, mailbox, true, async () => {
          for (const { uid: candidateUid } of selected) {
            const row = await client.fetchOne(candidateUid, sourceQuery(this.maxRawMessageBytes - parsedBytes), uidOptions);
            if (!row || !row.source) continue;
            parsedBytes += row.source.length;
            if (parsedBytes > this.maxRawMessageBytes) throw new ValidationError('The thread exceeds the raw message size limit.');
            const parsed = await simpleParser(row.source, parseOptions);
            result.messages.push(messageDetail(mailbox, row, parsed, this.config.maxBodyChars));
          }
        });
      }
      result.messages.sort(byDate);
      return result;
    });
  }

  async downloadAttachment(
    params: DownloadAttachmentParams, { allowCustomOutputDir = false }: { allowCustomOutputDir?: boolean } = {},
  ): Promise<DownloadAttachmentResult> {
    this.allow('read-only', 'Download attachment');
    const folder = params.folder ?? 'INBOX';
    const uid = checkedUid(params.uid);
    const directory = (allowCustomOutputDir === true ? params.outputDir?.trim() : undefined) || this.config.attachmentDir;
    const base64 = params.returnBase64 === true;
    if (!base64 && !directory) throw new ValidationError('Set YAHOO_ATTACHMENT_DIR or pass returnBase64: true.');
    if (params.attachmentIndex === undefined && !params.filename) {
      throw new ValidationError('Provide attachmentIndex or filename to select an attachment.');
    }
    if (params.attachmentIndex !== undefined) integer(params.attachmentIndex, 'attachmentIndex', 0);

    const { mail } = await this.withImap((client) => this.withMailbox(client, folder, true, () =>
      readMail(client, folder, uid, this.maxRawMessageBytes, (structure) =>
        checkAttachmentPart(structure, params, this.config.maxAttachmentBytes, base64))));
    const index = params.attachmentIndex ?? mail.attachments.findIndex((attachment) => attachment.filename === params.filename);
    const attachment = mail.attachments[index];
    if (!attachment || (params.filename !== undefined && params.filename !== attachment.filename)) {
      throw new MailNotFoundError('The selected attachment was not found.');
    }

    checkAttachmentSize(attachment.content.length, this.config.maxAttachmentBytes, base64);

    const filename = sanitizeFilename(attachment.filename ?? '');
    const meta = attachmentMeta(attachment, index);
    if (base64) return { filename, attachment: meta, base64: attachment.content.toString('base64') };
    try {
      const outputPath = await saveAttachment(directory!, filename, attachment.content);
      return { filename, attachment: meta, outputPath };
    } catch (error) {
      throw new ValidationError('Could not save the attachment. ' + this.safeMessage(error));
    }
  }

  private mailOptions(params: CreateDraftParams): SendMailOptions {
    return {
      from: { address: this.credentials().user, name: '' },
      to: params.to,
      cc: params.cc,
      bcc: params.bcc,
      subject: params.subject,
      text: params.text,
      html: params.html,
      inReplyTo: params.inReplyTo,
      references: params.references,
      disableFileAccess: true,
      disableUrlAccess: true,
    };
  }

  async createDraft(params: CreateDraftParams): Promise<CreateDraftResult> {
    this.allow('draft-only', 'Create draft');
    return this.withImap(async (client) => {
      const folder = specialFolder(await client.list(), '\\Drafts', 'Draft', 'Drafts') ?? 'Draft';
      const draft = new MailComposer(this.mailOptions(params)).compile();
      draft.keepBcc = true;
      const source = await draft.build();
      const appended = await client.append(folder, source, ['\\Draft', '\\Seen']);
      if (!appended) throw new MailConnectionError('The IMAP server did not confirm the draft append.');
      return { folder, uid: appended.uid, uidValidity: appended.uidValidity?.toString() };
    });
  }

  async markMessages(params: MarkMessagesParams): Promise<void> {
    this.allow('draft-only', 'Mark messages');
    const folder = params.folder ?? 'INBOX';
    const uids = checkedUids(params.uids);
    optionalBoolean(params.seen, 'seen');
    optionalBoolean(params.flagged, 'flagged');
    const add: string[] = [];
    const remove: string[] = [];
    if (params.seen !== undefined) (params.seen ? add : remove).push('\\Seen');
    if (params.flagged !== undefined) (params.flagged ? add : remove).push('\\Flagged');
    if (!add.length && !remove.length) throw new ValidationError('Provide seen or flagged to update message flags.');

    await this.withImap((client) => this.withMailbox(client, folder, false, async () => {
      if (add.length && !(await client.messageFlagsAdd(uids, add, uidOptions))) {
        throw new MailConnectionError('The IMAP server did not confirm adding the message flags.');
      }
      if (remove.length && !(await client.messageFlagsRemove(uids, remove, uidOptions))) {
        throw new MailConnectionError('The IMAP server did not confirm removing the message flags.');
      }
    }));
  }

  async moveMessages(params: MoveMessagesParams): Promise<void> {
    this.allow('draft-only', 'Move messages');
    const uids = checkedUids(params.uids);
    if (sameMailbox(params.sourceFolder, params.destinationFolder)) {
      throw new ValidationError('Choose a destination different from the source folder.');
    }
    await this.withImap(async (client) => {
      let destination = params.destinationFolder;
      if (this.config.mode !== 'full') {
        const folders = await client.list();
        const prefix = client.namespace?.prefix ?? '';
        const requested = namespacedMailbox(destination, prefix);
        const requestedKey = requested.toLowerCase();
        const selectable = folders.filter(isSelectableFolder);
        const entry = selectable.find(({ path }) => sameMailbox(path, requested))
          ?? selectable.find(({ path }) => path.toLowerCase() === requestedKey);
        const trashPath = specialFolder(folders, '\\Trash', 'Trash')?.toLowerCase();
        const delimiter = client.namespace?.delimiter;
        const trashLeaf = prefix && delimiter ? trashPath?.split(delimiter).at(-1) : undefined;
        const destinationKey = destination.toLowerCase();
        const hasTrashFlag = entry && [...entry.flags].some((flag) => flag.toLowerCase() === '\\trash');
        if (entry?.specialUse === '\\Trash' || hasTrashFlag
          || destinationKey === 'trash' || destinationKey === trashPath || destinationKey === trashLeaf
          || requestedKey === trashPath || requestedKey === (prefix + 'Trash').toLowerCase()) {
          throw new PermissionError('Move messages to Trash requires YAHOO_MAIL_MODE=full. Current mode: ' + this.config.mode + '.');
        }
        if (!entry) {
          throw new PermissionError('Choose a selectable destination from the folder list in draft-only mode.');
        }
        destination = entry.path;
        if (sameMailbox(namespacedMailbox(params.sourceFolder, prefix), destination)) {
          throw new ValidationError('Choose a destination different from the source folder.');
        }
      }
      await this.withMailbox(client, params.sourceFolder, false, async () => {
        requireScopedExpunge(client, true);
        if (!(await client.messageMove(uids, destination, uidOptions))) {
          throw new MailConnectionError('The IMAP server did not confirm moving the messages.');
        }
      });
    });
  }

  async deleteMessages(params: DeleteMessagesParams): Promise<DeleteMessagesResult> {
    this.allow('full', 'Delete messages');
    const folder = params.folder ?? 'INBOX';
    const uids = checkedUids(params.uids);
    optionalBoolean(params.permanent, 'permanent');
    const permanent = params.permanent === true;
    return this.withImap(async (client) => {
      const trash = permanent ? undefined : specialFolder(await client.list(), '\\Trash', 'Trash') ?? 'Trash';
      if (trash !== undefined && folder.toLowerCase() === trash.toLowerCase()) {
        throw new ValidationError('Messages already in Trash require permanent: true to be deleted.');
      }
      return this.withMailbox(client, folder, false, async () => {
        requireScopedExpunge(client, trash !== undefined);
        const done = trash !== undefined
          ? await client.messageMove(uids, trash, uidOptions)
          : await client.messageDelete(uids, uidOptions);
        if (!done) throw new MailConnectionError('The IMAP server did not confirm deleting the messages.');
        return { folder, uids, permanent, ...(trash !== undefined && { destinationFolder: trash }) };
      });
    });
  }

  async sendEmail(params: SendEmailParams): Promise<SendEmailResult> {
    this.allow('full', 'Send email');
    return this.withSmtp(async (client) => {
      const { messageId, accepted, rejected } = await client.sendMail(this.mailOptions(params));
      return { messageId, accepted, rejected, note: 'Yahoo SMTP automatically saves sent messages in Sent.' };
    });
  }

  async replyEmail(params: ReplyEmailParams): Promise<ReplyEmailResult> {
    const asDraft = params.asDraft !== false;
    this.allow(asDraft ? 'draft-only' : 'full', asDraft ? 'Create reply draft' : 'Send reply');
    optionalBoolean(params.asDraft, 'asDraft');
    optionalBoolean(params.replyAll, 'replyAll');
    const original = await this.getMessage({ folder: params.folder, uid: params.uid });
    const primary = original.replyTo.length ? original.replyTo : original.from;
    const seen = new Set<string>();
    if (params.replyAll) seen.add(this.credentials().user.toLowerCase());

    function distinct(recipients: EmailAddress[]): EmailAddress[] {
      return recipients.filter(({ address }) => {
        const key = address.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }

    const to = distinct(params.replyAll ? [...primary, ...original.to] : primary);
    const cc = params.replyAll ? distinct(original.cc) : [];
    if (!to.length && !cc.length) throw new ValidationError('The original message has no eligible reply recipients.');
    const references = [...new Set([
      ...(original.references.length ? original.references : ids(original.inReplyTo)),
      ...ids(original.messageId),
    ])];
    const reply = {
      to: to.length ? to : cc,
      cc: to.length ? cc : [],
      subject: /^\s*re\s*:/i.test(original.subject) ? original.subject : 'Re: ' + original.subject,
      text: params.text,
      html: params.html,
      inReplyTo: original.messageId,
      references: references.length ? references : undefined,
    };
    return asDraft
      ? { asDraft, ...await this.createDraft(reply) }
      : { asDraft, ...await this.sendEmail(reply) };
  }
}
