import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { FetchMessageObject, ListResponse } from 'imapflow';
import { simpleParser } from 'mailparser';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig, MailMode } from '../src/config.js';
import { ConfigError, MailConnectionError, MailNotFoundError, PermissionError, ValidationError } from '../src/errors.js';
import { YahooMailService } from '../src/mail/yahoo-client.js';
import type { ImapClient, SmtpClient, YahooMailServiceOptions } from '../src/mail/yahoo-client.js';

const email = 'me@yahoo.com';
const appPassword = 'abcdefghijklmnop';
const authToken = 'test-secret-token';
const rawMessageBudget = 15 * 1024 * 1024;
const sendParams = { to: 'recipient@example.org', subject: 'Subject', text: 'Body' };
const sent = { messageId: '<out@example.org>', accepted: ['recipient@example.org'], rejected: [] };
const defaultConfig: AppConfig = {
  email,
  appPassword,
  imap: { host: 'imap.mail.yahoo.com', port: 993, secure: true },
  smtp: { host: 'smtp.mail.yahoo.com', port: 465, secure: true },
  mode: 'read-only',
  maxBodyChars: 20000,
  maxAttachmentBytes: 10485760,
  requestTimeoutMs: 30000,
  mcpHttp: { host: '127.0.0.1', port: 3333, authToken, allowedOrigins: [] },
};

function folder(path: string, extra: Partial<ListResponse> = {}): ListResponse {
  return {
    path, name: basename(path), pathAsListed: path, delimiter: '/', parent: [],
    parentPath: '', flags: new Set(), listed: true, subscribed: true, ...extra,
  };
}

function harness(overrides: Partial<AppConfig> = {}) {
  const events: string[] = [];
  let selected: string | undefined;
  const release = vi.fn(() => {
    events.push('release:' + selected);
    selected = undefined;
  });
  const imap = {
    capabilities: new Map<string, boolean | number>([['UIDPLUS', true]]),
    enabled: new Set<string>(),
    namespace: undefined as ImapClient['namespace'],
    connect: vi.fn<ImapClient['connect']>().mockResolvedValue(undefined),
    logout: vi.fn<ImapClient['logout']>().mockImplementation(async () => {
      expect(selected).toBeUndefined();
      events.push('logout');
    }),
    close: vi.fn(),
    on: vi.fn(),
    getMailboxLock: vi.fn<ImapClient['getMailboxLock']>().mockImplementation(async (path) => {
      expect(selected).toBeUndefined();
      selected = String(path);
      events.push('lock:' + selected);
      return { path: selected, release };
    }),
    list: vi.fn<ImapClient['list']>().mockResolvedValue([folder('INBOX')]),
    search: vi.fn<ImapClient['search']>().mockResolvedValue([]),
    fetch: vi.fn<ImapClient['fetch']>(async function* () {}),
    fetchOne: vi.fn<ImapClient['fetchOne']>().mockResolvedValue(false),
    append: vi.fn<ImapClient['append']>().mockResolvedValue({ destination: 'Draft', uid: 97, uidValidity: 42n }),
    messageFlagsAdd: vi.fn<ImapClient['messageFlagsAdd']>().mockResolvedValue(true),
    messageFlagsRemove: vi.fn<ImapClient['messageFlagsRemove']>().mockResolvedValue(true),
    messageMove: vi.fn<ImapClient['messageMove']>().mockResolvedValue({ path: 'INBOX', destination: 'Other' }),
    messageDelete: vi.fn<ImapClient['messageDelete']>().mockResolvedValue(true),
  } satisfies ImapClient;
  const smtp = {
    verify: vi.fn<SmtpClient['verify']>().mockResolvedValue(true),
    sendMail: vi.fn<SmtpClient['sendMail']>().mockResolvedValue(sent),
    close: vi.fn(),
  } satisfies SmtpClient;
  const imapFactory = vi.fn<NonNullable<YahooMailServiceOptions['imapFactory']>>(() => imap);
  const smtpFactory = vi.fn<NonNullable<YahooMailServiceOptions['smtpFactory']>>(() => smtp);
  const service = new YahooMailService({ ...defaultConfig, ...overrides }, { imapFactory, smtpFactory });
  return { service, imap, smtp, imapFactory, smtpFactory, release, events, selected: () => selected };
}

function plainMail(headers: string[] = [], body = 'Hello world', contentType = 'text/plain'): Buffer {
  return Buffer.from([
    ...headers, 'MIME-Version: 1.0', 'Content-Type: ' + contentType + '; charset=utf-8', '', body, '',
  ].join('\r\n'));
}

function rawMessage(uid: number, source: Buffer, extra: Partial<FetchMessageObject> = {}): FetchMessageObject {
  return { seq: uid, uid, source, flags: new Set(['\\Seen']), size: source.length, ...extra };
}

function attachmentMail(filename: string, content: Buffer, lineLength = 76): FetchMessageObject {
  const source = Buffer.from([
    'From: Alice <alice@example.org>',
    'Subject: Attachment',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="attachment-boundary"',
    '',
    '--attachment-boundary',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'See the attachment.',
    '--attachment-boundary',
    'Content-Type: application/octet-stream',
    'Content-Disposition: attachment; filename="' + filename + '"',
    'Content-Transfer-Encoding: base64',
    '',
    content.toString('base64').match(new RegExp('.{1,' + lineLength + '}', 'g'))?.join('\r\n') ?? '',
    '--attachment-boundary--',
    '',
  ].join('\r\n'));
  return rawMessage(7, source);
}

const replySource = plainMail([
  'From: Alice <alice@example.org>',
  'Reply-To: Support <help@example.org>',
  'To: Me <ME@yahoo.com>, Bob <bob@example.org>, help@example.org',
  'Cc: Bob <BOB@example.org>, Carol <carol@example.org>, me@yahoo.com',
  'Bcc: Hidden <hidden@example.org>',
  'Subject: A question',
  'Message-ID: <original@example.org>',
  'In-Reply-To: <parent@example.org>',
  'References: <root@example.org> <parent@example.org>',
  'Date: Tue, 1 Dec 2026 10:00:00 +0100',
]);

describe('connection and folders', () => {
  it('authenticates over IMAP and SMTP without changing INBOX', async () => {
    const { service, imap, smtp, imapFactory, smtpFactory, events } = harness({
      smtp: { host: 'smtp.mail.yahoo.com', port: 587, secure: false },
      requestTimeoutMs: 1600,
    });
    expect(await service.verifyConnection()).toEqual({ imap: true, smtp: true });
    expect(imapFactory).toHaveBeenCalledWith(expect.objectContaining({
      host: 'imap.mail.yahoo.com', port: 993, secure: true,
      auth: { user: email, pass: appPassword }, logger: false, disableAutoIdle: true,
      connectionTimeout: 1600, greetingTimeout: 1600, socketTimeout: 1600,
    }));
    expect(smtpFactory).toHaveBeenCalledWith(expect.objectContaining({
      host: 'smtp.mail.yahoo.com', port: 587, secure: false, requireTLS: true,
      auth: { user: email, pass: appPassword }, connectionTimeout: 1600, dnsTimeout: 1600,
      disableFileAccess: true, disableUrlAccess: true,
    }));
    expect(imap.getMailboxLock).toHaveBeenCalledWith('INBOX', { readOnly: true, acquireTimeout: 1600 });
    expect(events).toEqual(['lock:INBOX', 'release:INBOX', 'logout']);
    expect(smtp.verify).toHaveBeenCalledOnce();
    expect(smtp.sendMail).not.toHaveBeenCalled();
    expect(smtp.close).toHaveBeenCalledOnce();
  });

  it('reports both independently and redacts authentication errors', async () => {
    const { service, imap, smtp } = harness();
    imap.connect.mockRejectedValue(new Error('Login failed for ' + email + ' using abcd efgh ijkl mnop'));
    smtp.verify.mockRejectedValue(new Error('Authentication failed using ' + appPassword));
    expect(await service.verifyConnection()).toEqual({
      imap: false, smtp: false,
      imapError: 'IMAP operation failed. Login failed for [REDACTED] using [REDACTED]',
      smtpError: 'SMTP operation failed. Authentication failed using [REDACTED]',
    });
    expect(imap.logout).toHaveBeenCalledOnce();
    expect(imap.getMailboxLock).not.toHaveBeenCalled();
  });

  it('requires credentials before starting either connection', async () => {
    const { service, imapFactory, smtpFactory } = harness({ appPassword: undefined });
    await expect(service.verifyConnection()).rejects.toBeInstanceOf(ConfigError);
    await expect(service.listFolders()).rejects.toBeInstanceOf(ConfigError);
    expect(imapFactory).not.toHaveBeenCalled();
    expect(smtpFactory).not.toHaveBeenCalled();
  });

  it('lists special-use folders with optional counts and starts a fresh session per operation', async () => {
    const { service, imap, imapFactory } = harness();
    imap.list
      .mockResolvedValueOnce([folder('Sent', { specialUse: '\\Sent', flags: new Set(['\\HasNoChildren']) })])
      .mockResolvedValueOnce([folder('INBOX', { status: { path: 'INBOX', messages: 5, unseen: 0 } })]);
    expect(await service.listFolders()).toEqual([expect.objectContaining({
      name: 'Sent', path: 'Sent', specialUse: '\\Sent', flags: ['\\HasNoChildren'], messages: undefined,
    })]);
    expect(await service.listFolders({ includeCounts: true })).toEqual([expect.objectContaining({
      path: 'INBOX', messages: 5, unseen: 0,
    })]);
    expect(imap.list).toHaveBeenNthCalledWith(1, { statusQuery: undefined });
    expect(imap.list).toHaveBeenNthCalledWith(2, { statusQuery: { messages: true, unseen: true } });
    expect(imapFactory).toHaveBeenCalledTimes(2);
    expect(imap.logout).toHaveBeenCalledTimes(2);
  });
});

describe('searchMessages', () => {
  it('sends the filters, paginates descending UIDs before FETCH, and detects nested attachments', async () => {
    const { service, imap } = harness();
    imap.search.mockResolvedValue([2, 5, 1, 8, 3]);
    imap.fetch.mockImplementation(async function* () {
      yield {
        seq: 3, uid: 3, bodyStructure: {
          type: 'multipart/alternative',
          childNodes: [{ type: 'text/plain' }, { type: 'text/html' }],
        },
      };
      yield {
        seq: 5, uid: 5, flags: new Set(['\\Flagged']), size: 33,
        envelope: { subject: 'Page', from: [{ name: 'Alice', address: 'alice@example.org' }] },
        bodyStructure: { type: 'multipart/mixed', childNodes: [
          { type: 'text/plain' },
          { type: 'multipart/related', childNodes: [
            { type: 'text/html' }, { type: 'image/png', disposition: 'INLINE', dispositionParameters: { filename: 'map.png' } },
          ] },
        ] },
      };
    });
    const since = new Date('2026-11-30T00:00:00Z');
    const messages = await service.searchMessages({
      folder: 'Archive', query: 'hello', from: 'alice', to: 'me', subject: 'Page',
      since, before: '2026-12-03', unseen: true, flagged: false, limit: 2, offset: 1,
    });
    expect(imap.search).toHaveBeenCalledWith({
      text: 'hello', from: 'alice', to: 'me', subject: 'Page', since,
      before: new Date('2026-12-03'), seen: false, flagged: false,
    }, { uid: true });
    expect(imap.fetch).toHaveBeenCalledWith([5, 3], expect.objectContaining({
      envelope: true, flags: true, size: true, bodyStructure: true,
    }), { uid: true });
    expect(messages).toEqual([
      expect.objectContaining({ uid: 5, folder: 'Archive', subject: 'Page', flags: ['\\Flagged'], size: 33, hasAttachments: true, from: [{ name: 'Alice', address: 'alice@example.org' }] }),
      expect.objectContaining({ uid: 3, hasAttachments: false }),
    ]);
  });

  it('uses the default and maximum page sizes and skips an empty fetch', async () => {
    const { service, imap } = harness();
    imap.search.mockResolvedValue(Array.from({ length: 101 }, (_, index) => index + 1));
    await service.searchMessages();
    await service.searchMessages({ limit: 120 });
    await expect(service.searchMessages({ offset: 101 })).resolves.toEqual([]);
    expect(imap.search).toHaveBeenCalledWith({ all: true }, { uid: true });
    expect(imap.fetch.mock.calls.map(([range]) => (range as number[]).length)).toEqual([20, 100]);
    expect(imap.getMailboxLock).toHaveBeenCalledWith('INBOX', expect.objectContaining({ readOnly: true }));
  });

  it('validates parameters and propagates command failures after releasing the lock', async () => {
    const { service, imap, imapFactory, events } = harness();
    await expect(service.searchMessages({ since: 'not-a-date' })).rejects.toBeInstanceOf(ValidationError);
    await expect(service.searchMessages({ offset: -1 })).rejects.toBeInstanceOf(ValidationError);
    expect(imapFactory).not.toHaveBeenCalled();

    imap.search.mockResolvedValue(false);
    await expect(service.searchMessages()).rejects.toThrow('did not complete the message search');
    expect(events).toEqual(['lock:INBOX', 'release:INBOX', 'logout']);
  });
});

describe('getMessage', () => {
  it('parses MIME headers, addresses, text and zero-based attachment metadata', async () => {
    const { service, imap } = harness();
    const messages = [rawMessage(5, replySource), attachmentMail('report.bin', Buffer.from('bits'))];
    imap.fetchOne.mockImplementation(async (uid) => messages.find((row) => row.uid === uid) ?? false);
    const message = await service.getMessage({ folder: 'Archive', uid: 5, maxBodyChars: 5 });
    expect(imap.fetchOne).toHaveBeenNthCalledWith(1, 5, { size: true, bodyStructure: true }, { uid: true });
    expect(imap.fetchOne).toHaveBeenNthCalledWith(2, 5, expect.objectContaining({
      source: { start: 0, maxLength: rawMessageBudget + 1 },
    }), { uid: true });
    expect(message).toMatchObject({
      uid: 5, folder: 'Archive', subject: 'A question', date: '2026-12-01T09:00:00.000Z',
      messageId: '<original@example.org>', inReplyTo: '<parent@example.org>',
      references: ['<root@example.org>', '<parent@example.org>'],
      from: [{ name: 'Alice', address: 'alice@example.org' }],
      replyTo: [{ name: 'Support', address: 'help@example.org' }],
      bcc: [{ name: 'Hidden', address: 'hidden@example.org' }],
      text: 'Hello', textTruncated: true, originalTextLength: expect.any(Number), hasAttachments: false,
    });
    expect(message.html).toBeUndefined();
    expect(await service.getMessage({ uid: 7 })).toMatchObject({
      hasAttachments: true,
      attachments: [{ index: 0, filename: 'report.bin', contentType: 'application/octet-stream', size: 4, inline: false }],
    });
  });

  it('falls back to clean HTML-derived text and caps opt-in HTML separately', async () => {
    const { service, imap } = harness({ maxBodyChars: 20 });
    const html = '<head><title>ignore</title></head><p>Grüße &amp; Willkommen!</p><script>hidden</script>';
    imap.fetchOne.mockResolvedValue(rawMessage(10, plainMail(['Subject: HTML'], html, 'text/html')));
    expect(await service.getMessage({ uid: 10, maxBodyChars: 200, includeHtml: true })).toMatchObject({
      text: 'Grüße & Willkommen!', textTruncated: false,
      html: html.slice(0, 20), htmlTruncated: true, originalHtmlLength: expect.any(Number),
    });
    expect(await service.getMessage({ uid: 10 })).not.toHaveProperty('html');
  });

  it('reports a missing UID and rejects invalid UIDs before connecting', async () => {
    const { service, imapFactory, events } = harness();
    await expect(service.getMessage({ uid: 0 })).rejects.toBeInstanceOf(ValidationError);
    expect(imapFactory).not.toHaveBeenCalled();
    await expect(service.getMessage({ uid: 2 })).rejects.toBeInstanceOf(MailNotFoundError);
    expect(events).toEqual(['lock:INBOX', 'release:INBOX', 'logout']);
  });

  it.each([undefined, 100 * 1024 * 1024])('does not request the source if the IMAP message size is %s', async (size) => {
    const { service, imap } = harness();
    imap.fetchOne.mockResolvedValueOnce({ seq: 4, uid: 4, size });
    await expect(service.getMessage({ uid: 4 })).rejects.toBeInstanceOf(ValidationError);
    expect(imap.fetchOne).toHaveBeenCalledExactlyOnceWith(4, { size: true, bodyStructure: true }, { uid: true });
  });

  it('requests a bounded source and rejects it if the reported size was understated', async () => {
    const { service, imap } = harness();
    const source = Buffer.alloc(rawMessageBudget + 1);
    imap.fetchOne.mockResolvedValue(rawMessage(4, source, { size: 1024 }));
    await expect(service.getMessage({ uid: 4 })).rejects.toThrow('The message exceeds the raw message size limit.');
    expect(imap.fetchOne).toHaveBeenNthCalledWith(2, 4, expect.objectContaining({
      source: { start: 0, maxLength: rawMessageBudget + 1 },
    }), { uid: true });
  });
});

function threadRow(
  uid: number, subject: string, messageId: string, day: number, headers: string[] = [],
  { from = 'alice@example.org', to = email, cc, size }: { from?: string; to?: string; cc?: string; size?: number } = {},
) {
  const date = '2026-11-' + String(day).padStart(2, '0') + 'T09:00:00.000Z';
  const source = plainMail([
    'Subject: ' + subject, 'Message-ID: ' + messageId, 'Date: ' + new Date(date).toUTCString(),
    'From: ' + from, 'To: ' + to, ...(cc ? ['Cc: ' + cc] : []), ...headers,
  ], 'Body for ' + subject);
  return rawMessage(uid, source, {
    envelope: { subject, messageId, date, from: [{ address: from }], to: [{ address: to }], ...(cc && { cc: [{ address: cc }] }) },
    headers: Buffer.from(['Message-ID: ' + messageId, ...headers, '', ''].join('\r\n')),
    ...(size !== undefined && { size }),
  });
}

function threadHarness(mailboxes: Record<string, FetchMessageObject[]> = {
    INBOX: [
      threadRow(20, 'AW: Roadmap', '<target@example.org>', 25, ['References: <root@example.org>']),
      threadRow(9, 'Original topic', '<root@example.org>', 20),
      threadRow(13, 'Roadmaps', '<unrelated@example.org>', 28, ['References: <wrong-root@example.org>']),
      threadRow(2, 'WG: ROADMAP', '<by-subject@example.org>', 22),
      threadRow(33, 'Fwd: Another subject', '<by-references@example.org>', 27, ['References: <target@example.org>']),
    ],
    'Sent Messages': [
      threadRow(1, 'Original topic', '<root@example.org>', 20),
      threadRow(20, 'New title', '<by-in-reply-to@example.org>', 29, ['In-Reply-To: <target@example.org>']),
    ],
}) {
  const fixture = harness();
  const current = () => mailboxes[fixture.selected() ?? ''] ?? [];
  fixture.imap.list.mockResolvedValue([folder('Sent Messages', { specialUse: '\\Sent' })]);
  fixture.imap.fetchOne.mockImplementation(async (uid) => current().find((row) => row.uid === uid) ?? false);
  fixture.imap.search.mockImplementation(async () => current().map((row) => row.uid));
  fixture.imap.fetch.mockImplementation(async function* (range, query) {
    for (const row of current()) {
      if (Array.isArray(range) && range.includes(row.uid)) {
        yield {
          uid: row.uid, seq: row.seq,
          envelope: query.envelope ? row.envelope : undefined,
          internalDate: query.internalDate ? row.internalDate : undefined,
          headers: query.headers ? row.headers : undefined,
          source: query.source ? row.source : undefined,
          size: query.size ? row.size : undefined,
        };
      }
    }
  });
  return fixture;
}

describe('getThread', () => {
  it('uses exact header IDs and normalized subjects, deduplicates copies and sorts by date', async () => {
    const { service, imap, imapFactory, events } = threadHarness();
    const result = await service.getThread({ uid: 20 });
    expect(result.normalizedSubject).toBe('Roadmap');
    expect(result.messages.map(({ folder, uid, text }) => [folder, uid, text.trimEnd()])).toEqual([
      ['INBOX', 9, 'Body for Original topic'],
      ['INBOX', 2, 'Body for WG: ROADMAP'],
      ['INBOX', 20, 'Body for AW: Roadmap'],
      ['INBOX', 33, 'Body for Fwd: Another subject'],
      ['Sent Messages', 20, 'Body for New title'],
    ]);
    expect(imap.search).toHaveBeenCalledWith({ or: expect.arrayContaining([
      { header: { References: 'root@example.org' } },
      { header: { 'In-Reply-To': 'target@example.org' } },
      { header: { 'Message-ID': 'root@example.org' } },
      { subject: 'Roadmap' },
    ]) }, { uid: true });
    expect(imapFactory).toHaveBeenCalledOnce();
    expect(events.at(-1)).toBe('logout');
  });

  it('retains the target when capped and only downloads bodies for selected matches', async () => {
    const { service, imap } = threadHarness();
    const result = await service.getThread({ uid: 20, maxMessages: 2 });
    expect(result.messages.map(({ folder, uid }) => [folder, uid])).toEqual([['INBOX', 20], ['Sent Messages', 20]]);
    expect(imap.fetchOne.mock.calls.filter(([, query]) => query.source).map(([uid]) => uid)).toEqual([20, 20]);
  });

  it('can omit Sent or return the target alone without listing folders', async () => {
    const { service, imap } = threadHarness();
    expect((await service.getThread({ uid: 20, includeSent: false })).messages.map(({ uid }) => uid)).toEqual([9, 2, 20, 33]);
    expect(imap.list).not.toHaveBeenCalled();
    imap.search.mockClear();
    expect((await service.getThread({ uid: 20, maxMessages: 1 })).messages).toHaveLength(1);
    expect(imap.search).not.toHaveBeenCalled();
  });

  it('searches Sent only once if that mailbox holds the target', async () => {
    const { service, imap } = threadHarness();
    await service.getThread({ folder: 'Sent Messages', uid: 20 });
    expect(imap.search).toHaveBeenCalledOnce();
  });

  it('uses shared non-self participants for subject matches and keeps conflicting reply chains separate', async () => {
    const { service } = threadHarness({
      INBOX: [
        threadRow(1, 'Invoice', '<target@example.org>', 20, ['References: <root@example.org>']),
        threadRow(2, 'Invoice', '<other@example.org>', 21, [], { from: 'different@example.org', to: 'ME@yahoo.com' }),
        threadRow(3, 'Re: Invoice', '<different-chain@example.org>', 22, ['In-Reply-To: <other-root@example.org>']),
        threadRow(4, 'Re: Invoice', '<subject-reply@example.org>', 23, [], { from: email, to: 'billing@example.org', cc: 'ALICE@example.org' }),
        threadRow(5, 'Changed subject', '<linked@example.org>', 24, ['In-Reply-To: <root@example.org>'], { from: 'different@example.org' }),
      ],
    });
    expect((await service.getThread({ uid: 1, includeSent: false })).messages.map(({ uid }) => uid)).toEqual([1, 4, 5]);
  });

  it('permits a subject match with shared participants when only the candidate has reply headers', async () => {
    const { service } = threadHarness({
      INBOX: [
        threadRow(1, 'Invoice', '<target@example.org>', 20),
        threadRow(2, 'Re: Invoice', '<subject-reply@example.org>', 21, ['In-Reply-To: <missing@example.org>']),
      ],
    });
    expect((await service.getThread({ uid: 1, includeSent: false })).messages.map(({ uid }) => uid)).toEqual([1, 2]);
  });

  it('joins self-only messages by subject only when both messages are self-only', async () => {
    const { service } = threadHarness({
      INBOX: [
        threadRow(1, 'Invoice', '<self@example.org>', 20, [], { from: email }),
        threadRow(2, 'Re: Invoice', '<other-self@example.org>', 21, [], { from: email.toUpperCase() }),
        threadRow(3, 'Invoice', '<external@example.org>', 22),
      ],
    });
    const includeSent = false;
    expect((await service.getThread({ uid: 1, includeSent })).messages.map(({ uid }) => uid)).toEqual([1, 2]);
    expect((await service.getThread({ uid: 3, includeSent })).messages.map(({ uid }) => uid)).toEqual([3]);
  });

  it('limits the IDs in IMAP SEARCH while checking all references for exact links', async () => {
    const refs = Array.from({ length: 60 }, (_, i) => '<ref-' + i + '@example.org>');
    const { service, imap } = threadHarness({
      INBOX: [
        threadRow(1, 'Roadmap', '<target@example.org>', 20, ['In-Reply-To: <parent@example.org>', 'References: ' + refs.join(' ')]),
        threadRow(2, 'Re: Roadmap', '<candidate@example.org>', 21, ['References: ' + refs[15]], { from: 'different@example.org' }),
      ],
    });
    expect((await service.getThread({ uid: 1, includeSent: false })).messages.map(({ uid }) => uid)).toEqual([1, 2]);
    const criteria = imap.search.mock.calls[0][0].or;
    expect(criteria).toHaveLength(31);
    expect(criteria).toEqual(expect.arrayContaining([
      { header: { 'Message-ID': 'target@example.org' } },
      { header: { 'Message-ID': 'parent@example.org' } },
      { header: { References: 'ref-0@example.org' } },
      { header: { References: 'ref-59@example.org' } },
    ]));
    expect(criteria).not.toContainEqual({ header: { References: 'ref-15@example.org' } });
  });

  it('rejects an oversized thread target before loading its source or searching for candidates', async () => {
    const { service, imap } = threadHarness({
      INBOX: [threadRow(1, 'Roadmap', '<target@example.org>', 20, [], { size: 100 * 1024 * 1024 })],
    });
    await expect(service.getThread({ uid: 1 })).rejects.toBeInstanceOf(ValidationError);
    expect(imap.fetchOne).toHaveBeenCalledExactlyOnceWith(1, { size: true, bodyStructure: true }, { uid: true });
    expect(imap.search).not.toHaveBeenCalled();
  });

  it('skips fetching headers for a candidate larger than the remaining raw byte budget', async () => {
    const target = threadRow(1, 'Roadmap', '<target@example.org>', 20);
    const fits = threadRow(2, 'Roadmap', '<fits@example.org>', 21);
    const oversized = threadRow(3, 'Roadmap', '<oversized@example.org>', 22, [], {
      size: rawMessageBudget - target.source!.length + 1,
    });
    const { service, imap } = threadHarness({ INBOX: [target, fits, oversized] });

    expect((await service.getThread({ uid: 1, includeSent: false })).messages.map(({ uid }) => uid)).toEqual([1, 2]);
    expect(imap.fetch.mock.calls).toEqual([
      [[2, 3], { envelope: true, internalDate: true, size: true }, { uid: true }],
      [[2], { headers: ['Message-ID', 'In-Reply-To', 'References'] }, { uid: true }],
    ]);
  });

  it('ignores a candidate whose thread headers exceed 64 KiB', async () => {
    const { service } = threadHarness({
      INBOX: [
        threadRow(1, 'Roadmap', '<target@example.org>', 20),
        threadRow(2, 'Roadmap', '<large-headers@example.org>', 21, [
          'References: <target@example.org>' + '\r\n <padding@example.org>'.repeat(3000),
        ]),
        threadRow(3, 'Changed subject', '<linked@example.org>', 22, ['References: <target@example.org>']),
      ],
    });

    expect((await service.getThread({ uid: 1, includeSent: false })).messages.map(({ uid }) => uid)).toEqual([1, 3]);
  });

  it('shares the remaining header byte budget between the source and Sent mailboxes', async () => {
    const padding = ' <padding@example.org>'.repeat(20);
    const { service, imap } = threadHarness({
      INBOX: [
        threadRow(1, 'Roadmap', '<target@example.org>', 20, [], { size: rawMessageBudget - 768 }),
        threadRow(2, 'Other subject', '<unrelated@example.org>', 21, ['References: <other@example.org>' + padding]),
      ],
      'Sent Messages': [
        threadRow(3, 'Changed subject', '<linked@example.org>', 22, ['References: <target@example.org>' + padding]),
      ],
    });

    expect((await service.getThread({ uid: 1 })).messages.map(({ uid }) => uid)).toEqual([1]);
    expect(imap.fetch.mock.calls.filter(([, query]) => query.headers).map(([uids]) => uids)).toEqual([[2], [3]]);
  });

  it('bounds total raw bytes across both mailboxes and skips oversized candidates before a source fetch', async () => {
    const mib = 1024 * 1024;
    const { service, imap } = threadHarness({
      INBOX: [
        threadRow(1, 'Roadmap', '<target@example.org>', 20, [], { size: 6 * mib }),
        threadRow(2, 'Roadmap', '<fits@example.org>', 21, [], { size: 2 * mib }),
        threadRow(3, 'Roadmap', '<over-budget@example.org>', 22, [], { size: 4 * mib }),
        threadRow(4, 'Roadmap', '<oversized@example.org>', 24, [], { size: 100 * mib }),
      ],
      'Sent Messages': [threadRow(5, 'Roadmap', '<newest@example.org>', 23, [], { size: 6 * mib })],
    });
    const result = await service.getThread({ uid: 1 });
    expect(result.messages.map(({ uid }) => uid)).toEqual([1, 2, 5]);
    expect(imap.fetch.mock.calls.every(([, query]) => !query.source)).toBe(true);
    expect(imap.fetchOne.mock.calls.filter(([, query]) => query.source).map(([uid]) => uid)).toEqual([1, 2, 5]);
  });

  it('caps each thread candidate by the remaining actual byte budget and rejects an over-budget source', async () => {
    const targetSize = 1024;
    const target = threadRow(1, 'Roadmap', '<target@example.org>', 20, [], { size: targetSize });
    const first = threadRow(2, 'Roadmap', '<first@example.org>', 22, [], { size: 8 });
    const remaining = rawMessageBudget - targetSize - first.source!.length;
    const second = threadRow(3, 'Roadmap', '<second@example.org>', 21, [], { size: 8 });
    second.source = Buffer.alloc(remaining + 1);
    const { service, imap } = threadHarness({ INBOX: [target, first, second] });

    await expect(service.getThread({ uid: 1, includeSent: false })).rejects.toThrow('The thread exceeds the raw message size limit.');
    expect(imap.fetchOne.mock.calls.filter(([, query]) => query.source).map(([uid, query]) => [uid, query.source])).toEqual([
      [1, { start: 0, maxLength: rawMessageBudget + 1 }],
      [2, { start: 0, maxLength: rawMessageBudget - targetSize + 1 }],
      [3, { start: 0, maxLength: remaining + 1 }],
    ]);
  });
});

describe('downloadAttachment', () => {
  const content = Buffer.from('Hello, attachment!');

  it('returns base64 or resolves an attachment by original filename', async () => {
    const { service, imap } = harness();
    imap.fetchOne.mockResolvedValue(attachmentMail('file.bin', content));
    const fromIndex = await service.downloadAttachment({ uid: 7, attachmentIndex: 0, returnBase64: true });
    expect(fromIndex).toEqual(expect.objectContaining({
      filename: 'file.bin', base64: content.toString('base64'), attachment: expect.objectContaining({ index: 0, size: content.length }),
    }));
    expect(await service.downloadAttachment({ uid: 7, filename: 'file.bin', returnBase64: true })).toEqual(fromIndex);
    expect(fromIndex).not.toHaveProperty('outputPath');
  });

  it('saves traversal-like filenames within the output directory and claims unique paths during concurrent downloads', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'yahoo-attachments-'));
    try {
      const base = await realpath(directory);
      const { service, imap } = harness({ attachmentDir: base });
      const concurrent = harness({ attachmentDir: base });
      const message = attachmentMail('../../file.bin', content);
      imap.fetchOne.mockResolvedValue(message);
      concurrent.imap.fetchOne.mockResolvedValue(message);
      await writeFile(join(directory, 'file.bin'), 'existing');
      const results = await Promise.all([
        service.downloadAttachment({ uid: 7, attachmentIndex: 0 }),
        concurrent.service.downloadAttachment({ uid: 7, filename: '../../file.bin' }),
      ]);
      expect(results.map(({ outputPath }) => outputPath).sort()).toEqual([
        join(base, 'file-1.bin'), join(base, 'file-2.bin'),
      ]);
      expect(await readFile(join(directory, 'file.bin'), 'utf8')).toBe('existing');
      expect(await readFile(join(directory, 'file-1.bin'))).toEqual(content);
      expect(await readFile(join(directory, 'file-2.bin'))).toEqual(content);

      const nested = join(base, 'nested');
      expect(await service.downloadAttachment({ uid: 7, filename: '../../file.bin', outputDir: nested }))
        .toMatchObject({ filename: 'file.bin', outputPath: join(base, 'file-3.bin') });
      expect(await readdir(base)).not.toContain('nested');
      expect(await service.downloadAttachment({ uid: 7, filename: '../../file.bin', outputDir: nested }, { allowCustomOutputDir: true }))
        .toMatchObject({ filename: 'file.bin', outputPath: join(nested, 'file.bin') });
      expect(await readdir(nested)).toEqual(['file.bin']);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('uses the real attachment directory and skips a child link that leads outside it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'yahoo-attachment-links-'));
    try {
      const base = await realpath(directory);
      const downloads = join(base, 'downloads');
      const alias = join(base, 'alias');
      const outside = join(base, 'outside');
      await mkdir(downloads);
      await mkdir(outside);
      await symlink(downloads, alias, 'junction');
      await symlink(outside, join(downloads, 'file.bin'), 'junction');
      const { service, imap } = harness({ attachmentDir: alias });
      imap.fetchOne.mockResolvedValue(attachmentMail('file.bin', content));

      expect(await service.downloadAttachment({ uid: 7, attachmentIndex: 0 }))
        .toMatchObject({ outputPath: join(downloads, 'file-1.bin') });
      expect(await readFile(join(downloads, 'file-1.bin'))).toEqual(content);
      expect(await readdir(outside)).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects missing selectors and destinations, and reports a missing attachment', async () => {
    const { service, imap, imapFactory } = harness();
    await expect(service.downloadAttachment({ uid: 7, attachmentIndex: 0, outputDir: 'ignored' }))
      .rejects.toThrow('Set YAHOO_ATTACHMENT_DIR or pass returnBase64: true.');
    await expect(service.downloadAttachment({ uid: 7, returnBase64: true })).rejects.toThrow('attachmentIndex');
    expect(imapFactory).not.toHaveBeenCalled();
    imap.fetchOne.mockResolvedValue(attachmentMail('file.bin', content));
    await expect(service.downloadAttachment({ uid: 7, attachmentIndex: 9, returnBase64: true })).rejects.toBeInstanceOf(MailNotFoundError);
  });

  it('enforces the configured attachment limit and the 2 MiB encoded base64 limit', async () => {
    const constrained = harness({ maxAttachmentBytes: content.length - 1 });
    constrained.imap.fetchOne.mockResolvedValue(attachmentMail('file.bin', content));
    await expect(constrained.service.downloadAttachment({ uid: 7, attachmentIndex: 0, returnBase64: true }))
      .rejects.toThrow('YAHOO_MAX_ATTACHMENT_BYTES');
    const unlimited = harness();
    unlimited.imap.fetchOne.mockResolvedValue(attachmentMail('large.bin', Buffer.alloc(1600000, 65)));
    await expect(unlimited.service.downloadAttachment({ uid: 7, attachmentIndex: 0, returnBase64: true }))
      .rejects.toThrow('Base64 downloads are limited to 2 MB');
  });

  it('rejects an oversized raw message before fetching the source of an attachment', async () => {
    const { service, imap } = harness();
    imap.fetchOne.mockResolvedValueOnce({ seq: 7, uid: 7, size: 100 * 1024 * 1024 });
    await expect(service.downloadAttachment({ uid: 7, attachmentIndex: 0, returnBase64: true }))
      .rejects.toThrow('raw message size limit');
    expect(imap.fetchOne).toHaveBeenCalledExactlyOnceWith(7, { size: true, bodyStructure: true }, { uid: true });
  });

  it.each([
    { selector: { attachmentIndex: 1 }, encoding: 'binary', size: 2048, limit: 1024, error: 'YAHOO_MAX_ATTACHMENT_BYTES' },
    { selector: { filename: 'large.bin' }, encoding: 'base64', size: 4096, limit: 1024, error: 'YAHOO_MAX_ATTACHMENT_BYTES' },
    { selector: { filename: 'large.bin' }, encoding: 'base64', size: 3200000, limit: 10485760, error: 'Base64 downloads are limited to 2 MB' },
  ])('rejects an oversized MIME part from $encoding metadata before fetching the source', async ({ selector, encoding, size, limit, error }) => {
    const { service, imap } = harness({ maxAttachmentBytes: limit });
    imap.fetchOne.mockResolvedValueOnce({
      seq: 7, uid: 7, size: size + 1000,
      bodyStructure: {
        type: 'multipart/mixed',
        childNodes: [
          { type: 'text/plain', size: 100 },
          { type: 'image/png', disposition: 'inline', size: 12 },
          { type: 'multipart/mixed', childNodes: [
            { type: 'application/octet-stream', encoding, size, dispositionParameters: { filename: 'large.bin' } },
          ] },
        ],
      },
    });
    await expect(service.downloadAttachment({ uid: 7, ...selector, returnBase64: true })).rejects.toThrow(error);
    expect(imap.fetchOne).toHaveBeenCalledExactlyOnceWith(7, { size: true, bodyStructure: true }, { uid: true });
  });

  it.each([64, 76])('accepts base64 folded at %i characters at the decoded attachment limit', async (lineLength) => {
    const limit = 1024;
    const data = Buffer.alloc(limit, 65);
    const { service, imap } = harness({ maxAttachmentBytes: limit });
    const message = attachmentMail('file.bin', data, lineLength);
    const encoded = data.toString('base64');
    imap.fetchOne.mockResolvedValueOnce({
      seq: 7, uid: 7, size: message.size,
      bodyStructure: {
        type: 'multipart/mixed', childNodes: [
          { type: 'text/plain', size: 100 },
          { type: 'application/octet-stream', encoding: 'base64',
            size: encoded.length + 2 * Math.ceil(encoded.length / lineLength), parameters: { name: 'file.bin' } },
        ],
      },
    }).mockResolvedValueOnce(message);
    expect(await service.downloadAttachment({ uid: 7, filename: 'file.bin', returnBase64: true }))
      .toMatchObject({ base64: encoded });
    expect(imap.fetchOne).toHaveBeenNthCalledWith(2, 7, expect.objectContaining({
      source: { start: 0, maxLength: rawMessageBudget + 1 },
    }), { uid: true });
  });
});

describe('IMAP writes', () => {
  it('appends a composed draft to the special-use mailbox with Seen and Draft', async () => {
    const { service, imap, smtpFactory } = harness({ mode: 'draft-only' });
    imap.list.mockResolvedValue([folder('Draft'), folder('Localized drafts', { specialUse: '\\Drafts' })]);
    expect(await service.createDraft({ ...sendParams, bcc: 'private@example.org' })).toEqual({
      folder: 'Localized drafts', uid: 97, uidValidity: '42',
    });
    const [path, source, flags] = imap.append.mock.calls[0];
    expect(path).toBe('Localized drafts');
    expect(flags).toEqual(['\\Draft', '\\Seen']);
    const parsed = await simpleParser(typeof source === 'string' ? source : Buffer.from(source));
    expect(parsed).toMatchObject({
      from: { value: [{ address: email }] },
      to: { value: [{ address: sendParams.to }] },
      bcc: { value: [{ address: 'private@example.org' }] },
      subject: sendParams.subject,
    });
    expect(parsed.text?.trimEnd()).toBe(sendParams.text);
    expect(smtpFactory).not.toHaveBeenCalled();
  });

  it.each([
    [['Drafts', 'Draft'], 'Draft'],
    [['Drafts'], 'Drafts'],
    [[], 'Draft'],
  ] as const)('uses the draft fallback for listed folders %j', async (paths, expected) => {
    const { service, imap } = harness({ mode: 'draft-only' });
    imap.list.mockResolvedValue(paths.map((path) => folder(path)));
    await service.createDraft({});
    expect(imap.append).toHaveBeenCalledWith(expected, expect.any(Buffer), ['\\Draft', '\\Seen']);
  });

  it('sets and clears only specified flags in a writable mailbox', async () => {
    const { service, imap } = harness({ mode: 'draft-only' });
    await service.markMessages({ folder: 'Archive', uids: [2, 2, 4], seen: true, flagged: false });
    expect(imap.getMailboxLock).toHaveBeenCalledWith('Archive', { readOnly: false, acquireTimeout: 30000 });
    expect(imap.messageFlagsAdd).toHaveBeenCalledWith([2, 4], ['\\Seen'], { uid: true });
    expect(imap.messageFlagsRemove).toHaveBeenCalledWith([2, 4], ['\\Flagged'], { uid: true });
    await service.markMessages({ uids: [3], flagged: true });
    expect(imap.messageFlagsAdd).toHaveBeenLastCalledWith([3], ['\\Flagged'], { uid: true });
    expect(imap.messageFlagsRemove).toHaveBeenCalledOnce();
    await expect(service.markMessages({ uids: [3] })).rejects.toBeInstanceOf(ValidationError);
  });

  it('moves UIDs and propagates server refusals', async () => {
    const { service, imap } = harness({ mode: 'draft-only' });
    imap.list.mockResolvedValue([folder('INBOX'), folder('Archive')]);
    const params = { sourceFolder: 'INBOX', destinationFolder: 'Archive', uids: [5, 8] };
    await service.moveMessages(params);
    expect(imap.getMailboxLock).toHaveBeenCalledWith('INBOX', expect.objectContaining({ readOnly: false }));
    expect(imap.messageMove).toHaveBeenCalledWith([5, 8], 'Archive', { uid: true });
    imap.messageMove.mockResolvedValue(false);
    await expect(service.moveMessages(params)).rejects.toBeInstanceOf(MailConnectionError);
  });

  it.each([
    { path: 'Trash', specialUse: undefined },
    { path: 'Papierkorb', specialUse: '\\Trash' },
  ])('requires full mode to move messages into $path', async ({ path, specialUse }) => {
    const draft = harness({ mode: 'draft-only' });
    const full = harness({ mode: 'full' });
    for (const { imap } of [draft, full]) imap.list.mockResolvedValue([folder(path, { specialUse })]);
    const params = { sourceFolder: 'INBOX', destinationFolder: path.toLowerCase(), uids: [8] };
    const blocked = draft.service.moveMessages(params);
    await expect(blocked).rejects.toBeInstanceOf(PermissionError);
    await expect(blocked).rejects.toThrow('Move messages to Trash requires YAHOO_MAIL_MODE=full. Current mode: draft-only.');
    expect(draft.imap.messageMove).not.toHaveBeenCalled();
    expect(draft.imap.getMailboxLock).not.toHaveBeenCalled();

    await expect(full.service.moveMessages({ ...params, destinationFolder: path })).resolves.toBeUndefined();
    expect(full.imap.messageMove).toHaveBeenCalledWith([8], path, { uid: true });
  });

  it.each([
    { path: 'INBOX.Trash', requested: 'Trash', specialUse: '\\Trash', flags: [] },
    { path: 'INBOX.Trash', requested: 'inbox.trash', specialUse: undefined, flags: [] },
    { path: 'INBOX.Papierkorb', requested: 'Papierkorb', specialUse: '\\Trash', flags: [] },
    { path: 'INBOX.Deleted', requested: 'deleted', specialUse: undefined, flags: ['\\trash'] },
  ])('blocks moves to $path via $requested in draft-only mode', async ({ path, requested, specialUse, flags }) => {
    const { service, imap } = harness({ mode: 'draft-only' });
    imap.namespace = { prefix: 'INBOX.', delimiter: '.' };
    imap.list.mockResolvedValue([folder('INBOX'), folder(path, { delimiter: '.', specialUse, flags: new Set(flags) })]);
    await expect(service.moveMessages({ sourceFolder: 'INBOX', destinationFolder: requested, uids: [1] }))
      .rejects.toThrow('Move messages to Trash requires YAHOO_MAIL_MODE=full.');
    expect(imap.messageMove).not.toHaveBeenCalled();
  });

  it.each(['Archive', 'archive', 'inbox.archive'])('moves %s using the canonical LIST path in draft-only mode', async (destinationFolder) => {
    const { service, imap } = harness({ mode: 'draft-only' });
    imap.namespace = { prefix: 'INBOX.', delimiter: '.' };
    imap.list.mockResolvedValue([folder('INBOX'), folder('INBOX.Archive', { delimiter: '.' })]);
    await service.moveMessages({ sourceFolder: 'INBOX', destinationFolder, uids: [1] });
    expect(imap.messageMove).toHaveBeenCalledExactlyOnceWith([1], 'INBOX.Archive', { uid: true });
  });

  it('rejects a draft-only move when LIST returns no folders', async () => {
    const { service, imap } = harness({ mode: 'draft-only' });
    imap.list.mockResolvedValue([]);

    await expect(service.moveMessages({ sourceFolder: 'INBOX', destinationFolder: 'Archive', uids: [1] }))
      .rejects.toBeInstanceOf(PermissionError);
    expect(imap.getMailboxLock).not.toHaveBeenCalled();
    expect(imap.messageMove).not.toHaveBeenCalled();
  });

  it('resolves INBOX outside the namespace and rejects an alias of the source folder', async () => {
    const { service, imap } = harness({ mode: 'draft-only' });
    imap.namespace = { prefix: 'INBOX.', delimiter: '.' };
    imap.list.mockResolvedValue([folder('INBOX'), folder('INBOX.Archive', { delimiter: '.' })]);
    await service.moveMessages({ sourceFolder: 'Archive', destinationFolder: 'inbox', uids: [1] });
    expect(imap.messageMove).toHaveBeenCalledExactlyOnceWith([1], 'INBOX', { uid: true });

    await expect(service.moveMessages({ sourceFolder: 'Archive', destinationFolder: 'inbox.archive', uids: [1] }))
      .rejects.toThrow('Choose a destination different from the source folder.');
    expect(imap.messageMove).toHaveBeenCalledOnce();
  });

  it.each([
    { destinationFolder: 'Missing', folders: [folder('INBOX')] },
    { destinationFolder: 'Archive', folders: [folder('Archive', { flags: new Set(['\\Noselect']) })] },
    { destinationFolder: 'Archive', folders: [folder('Archive', { flags: new Set(['\\NonExistent']) })] },
    { destinationFolder: 'tRaSh', folders: [] },
  ])('blocks moves to $destinationFolder when the destination is unavailable or Trash', async ({ destinationFolder, folders }) => {
    const { service, imap } = harness({ mode: 'draft-only' });
    imap.list.mockResolvedValue(folders);
    await expect(service.moveMessages({ sourceFolder: 'INBOX', destinationFolder, uids: [1] })).rejects.toBeInstanceOf(PermissionError);
    expect(imap.messageMove).not.toHaveBeenCalled();
  });

  it('moves soft deletions to the special-use Trash and refuses to repeat a soft delete in Trash', async () => {
    const { service, imap } = harness({ mode: 'full' });
    imap.list.mockResolvedValue([folder('Localized trash', { specialUse: '\\Trash' })]);
    expect(await service.deleteMessages({ uids: [4] })).toEqual({
      folder: 'INBOX', uids: [4], permanent: false, destinationFolder: 'Localized trash',
    });
    expect(imap.messageMove).toHaveBeenCalledWith([4], 'Localized trash', { uid: true });
    await expect(service.deleteMessages({ folder: 'Localized trash', uids: [4] })).rejects.toThrow('permanent: true');
    expect(imap.messageMove).toHaveBeenCalledOnce();
    expect(imap.messageDelete).not.toHaveBeenCalled();
    imap.list.mockResolvedValue([]);
    expect((await service.deleteMessages({ uids: [2] })).destinationFolder).toBe('Trash');
  });

  it('permanently deletes only when explicitly requested', async () => {
    const { service, imap } = harness({ mode: 'full' });
    expect(await service.deleteMessages({ folder: 'Trash', uids: [8], permanent: true })).toEqual({
      folder: 'Trash', uids: [8], permanent: true,
    });
    expect(imap.messageDelete).toHaveBeenCalledWith([8], { uid: true });
    expect(imap.messageMove).not.toHaveBeenCalled();
    expect(imap.list).not.toHaveBeenCalled();
  });

  it('prevents global expunge when the server does not support UID-scoped removal', async () => {
    const { service, imap } = harness({ mode: 'full' });
    imap.capabilities.clear();
    const move = { sourceFolder: 'INBOX', destinationFolder: 'Archive', uids: [8] };
    await expect(service.moveMessages(move)).rejects.toThrow('cannot move messages by UID safely');
    await expect(service.deleteMessages({ uids: [8] })).rejects.toThrow('cannot move messages by UID safely');
    await expect(service.deleteMessages({ uids: [8], permanent: true })).rejects.toThrow('cannot delete messages by UID safely');
    expect(imap.messageMove).not.toHaveBeenCalled();
    expect(imap.messageDelete).not.toHaveBeenCalled();

    imap.capabilities.set('MOVE', true);
    await expect(service.moveMessages(move)).resolves.toBeUndefined();
    imap.enabled.add('IMAP4REV2');
    await expect(service.deleteMessages({ uids: [8], permanent: true })).resolves.toMatchObject({ permanent: true });
  });
});

describe('sending and replying', () => {
  it('uses the configured sender and reports SMTP recipients without passing through server diagnostics', async () => {
    const { service, smtp, imapFactory } = harness({ mode: 'full' });
    const info = { ...sent, rejected: ['rejected@example.org'], response: appPassword };
    smtp.sendMail.mockResolvedValue(info);
    expect(await service.sendEmail({ ...sendParams, bcc: 'secret-recipient@example.org' })).toEqual({
      messageId: sent.messageId, accepted: sent.accepted, rejected: info.rejected,
      note: 'Yahoo SMTP automatically saves sent messages in Sent.',
    });
    expect(smtp.sendMail).toHaveBeenCalledWith(expect.objectContaining({
      ...sendParams, from: { address: email, name: '' }, bcc: 'secret-recipient@example.org',
    }));
    expect(imapFactory).not.toHaveBeenCalled();
    expect(smtp.close).toHaveBeenCalledOnce();
  });

  it.each(['draft-only', 'full'] as const)('creates a threaded draft by default in %s mode and honors Reply-To', async (mode) => {
    const { service, imap, smtpFactory } = harness({ mode });
    imap.fetchOne.mockResolvedValue(rawMessage(5, replySource));
    expect(await service.replyEmail({ uid: 5, text: 'A draft' })).toMatchObject({
      asDraft: true, folder: 'Draft', uid: 97,
    });
    const source = imap.append.mock.calls[0][1];
    const parsed = await simpleParser(typeof source === 'string' ? source : Buffer.from(source));
    expect(parsed).toMatchObject({
      to: { value: [{ name: 'Support', address: 'help@example.org' }] },
      subject: 'Re: A question', inReplyTo: '<original@example.org>',
      references: ['<root@example.org>', '<parent@example.org>', '<original@example.org>'],
    });
    expect(parsed.text?.trimEnd()).toBe('A draft');
    expect(smtpFactory).not.toHaveBeenCalled();
  });

  it('sends when explicitly requested, drops self and duplicates in reply-all, and excludes Bcc', async () => {
    const { service, imap, smtp } = harness({ mode: 'full' });
    imap.fetchOne.mockResolvedValue(rawMessage(5, replySource));
    expect(await service.replyEmail({ uid: 5, text: 'A reply', replyAll: true, asDraft: false })).toMatchObject({
      asDraft: false, messageId: sent.messageId,
    });
    expect(smtp.sendMail).toHaveBeenCalledWith(expect.objectContaining({
      to: [{ name: 'Support', address: 'help@example.org' }, { name: 'Bob', address: 'bob@example.org' }],
      cc: [{ name: 'Carol', address: 'carol@example.org' }], bcc: undefined,
      subject: 'Re: A question', inReplyTo: '<original@example.org>',
      references: ['<root@example.org>', '<parent@example.org>', '<original@example.org>'],
    }));
    expect(imap.append).not.toHaveBeenCalled();
  });

  it('promotes eligible Cc recipients to To when reply-all drops every primary address', async () => {
    const { service, imap } = harness({ mode: 'draft-only' });
    imap.fetchOne.mockResolvedValue(rawMessage(5, plainMail([
      'From: ' + email, 'To: Me <ME@yahoo.com>', 'Cc: Alice <alice@example.org>, ' + email,
      'Subject: A question',
    ])));
    await expect(service.replyEmail({ uid: 5, replyAll: true, text: 'A reply' })).resolves.toMatchObject({ asDraft: true });
    const source = imap.append.mock.calls[0][1];
    const draft = await simpleParser(typeof source === 'string' ? source : Buffer.from(source));
    expect(draft.to).toMatchObject({ value: [{ name: 'Alice', address: 'alice@example.org' }] });
    expect(draft.cc).toBeUndefined();
  });

  it('falls back to From and the parent reply ID, preserving an existing Re prefix', async () => {
    const { service, imap, smtp } = harness({ mode: 'full' });
    imap.fetchOne.mockResolvedValue(rawMessage(6, plainMail([
      'From: Alice <alice@example.org>', 'Subject: re: Resolved',
      'Message-ID: <current@example.org>', 'In-Reply-To: <previous@example.org>',
    ])));
    await service.replyEmail({ uid: 6, asDraft: false });
    expect(smtp.sendMail).toHaveBeenCalledWith(expect.objectContaining({
      to: [{ name: 'Alice', address: 'alice@example.org' }],
      subject: 're: Resolved', references: ['<previous@example.org>', '<current@example.org>'],
    }));
  });

  it('rejects malformed reply controls before fetching or sending', async () => {
    const { service, imapFactory, smtpFactory } = harness({ mode: 'full' });
    const malformed = 'true' as unknown as boolean;
    await expect(service.replyEmail({ uid: 6, asDraft: malformed })).rejects.toThrow('asDraft must be a boolean');
    await expect(service.replyEmail({ uid: 6, replyAll: malformed })).rejects.toThrow('replyAll must be a boolean');
    expect(imapFactory).not.toHaveBeenCalled();
    expect(smtpFactory).not.toHaveBeenCalled();
  });
});

describe('error handling and modes', () => {
  it('redacts compact, spaced and encoded credentials and leaves no transport error cause', async () => {
    const { service, imap, smtp } = harness({ mode: 'full' });
    const encoded = Buffer.from('\0' + email + '\0' + appPassword).toString('base64');
    const unsafe = new Error('Failure: ' + appPassword + ' abcd\t efgh ijkl mnop ' + encoded + ' ' + authToken);
    imap.fetchOne.mockRejectedValue(unsafe);
    smtp.sendMail.mockRejectedValue(unsafe);
    for (const [result, protocol] of [
      [() => service.getMessage({ uid: 3 }), 'IMAP'],
      [() => service.sendEmail(sendParams), 'SMTP'],
    ] as const) {
      const error: unknown = await result().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(MailConnectionError);
      expect(error).toHaveProperty('message', protocol + ' operation failed. Failure: [REDACTED] [REDACTED] [REDACTED] [REDACTED]');
      expect(error).not.toHaveProperty('cause');
    }
  });

  it('does not replace successful operations with failed cleanup', async () => {
    const { service, imap, smtp } = harness({ mode: 'full' });
    imap.logout.mockRejectedValue(new Error(appPassword));
    imap.close.mockImplementation(() => { throw new Error(appPassword); });
    smtp.close.mockImplementation(() => { throw new Error(appPassword); });
    expect(await service.listFolders()).toHaveLength(1);
    expect(imap.close).toHaveBeenCalledOnce();
    expect(await service.sendEmail(sendParams)).toMatchObject({ messageId: sent.messageId });
  });

  it.each(['read-only', 'draft-only'] as const)('rejects writes above %s before starting a session', async (mode: MailMode) => {
    const { service, imapFactory, smtpFactory } = harness({ mode });
    const fullOnly = [
      service.deleteMessages({ uids: [1] }), service.sendEmail(sendParams), service.replyEmail({ uid: 1, asDraft: false }),
    ];
    const draftOnly = mode === 'read-only' ? [
      service.createDraft({}), service.markMessages({ uids: [1], seen: true }),
      service.moveMessages({ uids: [1], sourceFolder: 'INBOX', destinationFolder: 'Archive' }),
      service.replyEmail({ uid: 1 }),
    ] : [];
    for (const result of await Promise.allSettled([...fullOnly, ...draftOnly])) {
      expect(result.status).toBe('rejected');
      if (result.status === 'rejected') expect(result.reason).toBeInstanceOf(PermissionError);
    }
    expect(imapFactory).not.toHaveBeenCalled();
    expect(smtpFactory).not.toHaveBeenCalled();
  });
});
