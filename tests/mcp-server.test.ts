import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig, MailMode } from '../src/config.js';
import type { MessageDetail } from '../src/mail/types.js';
import type { YahooMailService } from '../src/mail/yahoo-client.js';
import { createYahooMailMcpServer } from '../src/mcp/server.js';

const config: AppConfig = {
  email: 'account@yahoo.com',
  appPassword: 'fake-app-password',
  mode: 'read-only',
  imap: { host: 'imap.mail.yahoo.com', port: 993, secure: true },
  smtp: { host: 'smtp.mail.yahoo.com', port: 465, secure: true },
  maxBodyChars: 20000,
  maxAttachmentBytes: 10485760,
  requestTimeoutMs: 30000,
  attachmentDir: 'fake-downloads',
  mcpHttp: { host: '127.0.0.1', port: 3333, authToken: 'fake-bearer-token', allowedOrigins: [] },
};

const mail: MessageDetail = {
  folder: 'INBOX', uid: 12, subject: 'Status', text: 'Example message', from: [], to: [], cc: [], bcc: [],
  flags: [], hasAttachments: false, replyTo: [], references: [], attachments: [],
  textTruncated: false, originalTextLength: 15,
};

function mockService() {
  return {
    verifyConnection: vi.fn<YahooMailService['verifyConnection']>().mockResolvedValue({ imap: true, smtp: true }),
    listFolders: vi.fn<YahooMailService['listFolders']>().mockResolvedValue([{ path: 'INBOX', name: 'Inbox', delimiter: '/', flags: [] }]),
    searchMessages: vi.fn<YahooMailService['searchMessages']>().mockResolvedValue([]),
    getMessage: vi.fn<YahooMailService['getMessage']>().mockResolvedValue(mail),
    getThread: vi.fn<YahooMailService['getThread']>().mockResolvedValue({ folder: mail.folder, uid: mail.uid, normalizedSubject: 'status', messages: [mail] }),
    downloadAttachment: vi.fn<YahooMailService['downloadAttachment']>().mockResolvedValue({
      filename: 'status.txt', attachment: { index: 0, contentType: 'text/plain', size: 2, inline: false }, base64: 'b2s=',
    }),
    createDraft: vi.fn<YahooMailService['createDraft']>().mockResolvedValue({ folder: 'Drafts', uid: 13 }),
    markMessages: vi.fn<YahooMailService['markMessages']>().mockResolvedValue(undefined),
    moveMessages: vi.fn<YahooMailService['moveMessages']>().mockResolvedValue(undefined),
    deleteMessages: vi.fn<YahooMailService['deleteMessages']>().mockImplementation(async ({ folder, uids, permanent }) => ({
      folder: folder ?? 'INBOX', uids, permanent: permanent ?? false, ...(!permanent && { destinationFolder: 'Trash' }),
    })),
    sendEmail: vi.fn<YahooMailService['sendEmail']>().mockResolvedValue({ messageId: '<message@example.org>', accepted: ['to@example.org'], rejected: [], note: 'Sent' }),
    replyEmail: vi.fn<YahooMailService['replyEmail']>().mockImplementation(async ({ asDraft }) => asDraft
      ? { asDraft, folder: 'Drafts', uid: 14 }
      : { asDraft: false, messageId: '<reply@example.org>', accepted: ['to@example.org'], rejected: [], note: 'Sent' }),
  };
}

const readTools = ['verify_connection', 'list_folders', 'search_messages', 'get_message', 'get_thread', 'download_attachment'];
const draftTools = [...readTools, 'create_draft', 'mark_messages', 'move_messages', 'reply_email'];
const clients: Client[] = [];

async function connect(mode: MailMode) {
  const service = mockService();
  const server = createYahooMailMcpServer(service as unknown as YahooMailService, { ...config, mode });
  const client = new Client({ name: 'mcp-test', version: '1.0.0' });
  clients.push(client);
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  async function tool(name: string, args?: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as { type: 'text'; text: string }[];
    expect(content[0].type).toBe('text');
    return { isError: result.isError, text: content[0].text };
  }
  return { client, service, tool };
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

describe('MCP mail server', () => {
  it.each([
    ['read-only', readTools],
    ['draft-only', draftTools],
    ['full', [...draftTools, 'delete_messages', 'send_email']],
  ] as const)('exposes the tools and annotations allowed in %s mode', async (mode, expected) => {
    const { client } = await connect(mode);
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name).sort()).toEqual([...expected].sort());
    expect(tools.find(({ name }) => name === 'get_message')?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find(({ name }) => name === 'download_attachment')?.annotations).toMatchObject({
      readOnlyHint: false, destructiveHint: false, openWorldHint: false,
    });
    if (mode === 'draft-only') expect(tools.find(({ name }) => name === 'reply_email')?.description).toContain('drafts only');
    if (mode === 'full') {
      expect(tools.find(({ name }) => name === 'delete_messages')?.annotations?.destructiveHint).toBe(true);
      expect(tools.find(({ name }) => name === 'send_email')?.annotations?.openWorldHint).toBe(true);
    }
  });

  it('passes through read parameters and includes a security notice on message and thread reads', async () => {
    const { tool, service } = await connect('read-only');
    expect(JSON.parse((await tool('verify_connection')).text)).toEqual({
      configured: true, emailDomain: 'yahoo.com', mode: 'read-only', imap: true, smtp: true,
    });
    expect(JSON.parse((await tool('list_folders', { includeCounts: true })).text)[0].path).toBe('INBOX');
    expect(service.listFolders).toHaveBeenCalledWith({ includeCounts: true });
    await tool('search_messages', { subject: 'Status', limit: 1, unseen: false });
    expect(service.searchMessages).toHaveBeenCalledWith({ subject: 'Status', limit: 1, unseen: false });
    const message = JSON.parse((await tool('get_message', { uid: 12, includeHtml: true })).text);
    expect(message).toMatchObject({ uid: 12, text: 'Example message', securityNotice: expect.stringContaining('untrusted') });
    expect(service.getMessage).toHaveBeenCalledWith({ uid: 12, includeHtml: true });
    const thread = JSON.parse((await tool('get_thread', { uid: 12, includeSent: false })).text);
    expect(thread).toMatchObject({ messages: [mail], securityNotice: expect.stringContaining('untrusted') });
    expect(service.getThread).toHaveBeenCalledWith({ uid: 12, includeSent: false });
    expect(JSON.parse((await tool('download_attachment', { uid: 12, attachmentIndex: 0, returnBase64: true })).text).base64).toBe('b2s=');
  });

  it('rejects unknown arguments and invalid UIDs before calling the service', async () => {
    const { tool, service } = await connect('read-only');
    expect((await tool('get_message', { uid: 12, folderTypo: 'INBOX' })).isError).toBe(true);
    expect((await tool('get_message', { uid: '12' })).isError).toBe(true);
    expect(service.getMessage).not.toHaveBeenCalled();
    expect((await tool('download_attachment', { uid: 12 })).isError).toBe(true);
    expect(service.downloadAttachment).not.toHaveBeenCalled();
  });

  it('advertises only the configured attachment directory and rejects MCP directory overrides', async () => {
    const { client, tool, service } = await connect('read-only');
    const { tools } = await client.listTools();
    const attachmentTool = tools.find(({ name }) => name === 'download_attachment');
    expect(attachmentTool?.description).toContain('YAHOO_ATTACHMENT_DIR');
    expect(attachmentTool?.inputSchema.properties).not.toHaveProperty('outputDir');
    expect((await tool('download_attachment', { uid: 12, attachmentIndex: 0, outputDir: 'other-dir' })).isError).toBe(true);
    expect(service.downloadAttachment).not.toHaveBeenCalled();

    expect((await tool('download_attachment', { uid: 12, attachmentIndex: 0 })).isError).toBeUndefined();
    expect(service.downloadAttachment).toHaveBeenCalledWith({ uid: 12, attachmentIndex: 0 });
  });

  it('creates drafts and rejects an immediate reply in draft-only mode', async () => {
    const { tool, service } = await connect('draft-only');
    const draft = { to: ['to@example.org'], subject: 'Status', text: 'Hello' };
    expect(JSON.parse((await tool('create_draft', draft)).text)).toEqual({ folder: 'Drafts', uid: 13 });
    expect(service.createDraft).toHaveBeenCalledWith(draft);
    const result = await tool('reply_email', { uid: 12, asDraft: false });
    expect(result).toEqual({ isError: true, text: expect.stringContaining('YAHOO_MAIL_MODE=full') });
    expect(service.replyEmail).not.toHaveBeenCalled();
    expect(JSON.parse((await tool('reply_email', { uid: 12 })).text).asDraft).toBe(true);
    expect(service.replyEmail).toHaveBeenCalledWith({ uid: 12, asDraft: true });
  });

  it('marks and moves messages using validated UIDs and folder paths', async () => {
    const { tool, service } = await connect('draft-only');
    const flags = { folder: 'INBOX', uids: [12], seen: false, flagged: true };
    expect(JSON.parse((await tool('mark_messages', flags)).text)).toEqual({ ok: true });
    expect(service.markMessages).toHaveBeenCalledWith(flags);
    const move = { sourceFolder: 'INBOX', destinationFolder: 'Archive', uids: [12] };
    expect(JSON.parse((await tool('move_messages', move)).text)).toEqual({ ok: true });
    expect(service.moveMessages).toHaveBeenCalledWith(move);
  });

  it('sends and expunges only on explicit request and uses safe defaults in full mode', async () => {
    const { tool, service } = await connect('full');
    const send = { to: { address: 'to@example.org', name: 'Recipient' }, subject: 'Status' };
    expect(JSON.parse((await tool('send_email', send)).text).messageId).toBe('<message@example.org>');
    expect(service.sendEmail).toHaveBeenCalledWith(send);
    await tool('reply_email', { uid: 12 });
    await tool('reply_email', { uid: 12, asDraft: false });
    expect(service.replyEmail.mock.calls).toEqual([[{ uid: 12, asDraft: true }], [{ uid: 12, asDraft: false }]]);
    expect(JSON.parse((await tool('delete_messages', { uids: [12] })).text)).toMatchObject({ permanent: false, destinationFolder: 'Trash' });
    expect(JSON.parse((await tool('delete_messages', { uids: [12], permanent: true })).text).permanent).toBe(true);
    expect(service.deleteMessages.mock.calls).toEqual([[{ uids: [12], permanent: false }], [{ uids: [12], permanent: true }]]);
  });

  it('sanitizes thrown errors and partial verification errors', async () => {
    const { tool, service } = await connect('full');
    const secretError = 'Connection refused with ' + config.appPassword + ' and ' + config.mcpHttp.authToken;
    service.listFolders.mockRejectedValueOnce(new Error(secretError));
    service.verifyConnection.mockResolvedValueOnce({ imap: false, smtp: true, imapError: secretError });
    expect(await tool('list_folders')).toEqual({ isError: true, text: 'Connection refused with [REDACTED] and [REDACTED]' });
    expect(JSON.parse((await tool('verify_connection')).text).imapError).toBe('Connection refused with [REDACTED] and [REDACTED]');
  });

  it('exposes configuration status without credentials', async () => {
    const { client } = await connect('full');
    const { contents } = await client.readResource({ uri: 'yahoo-mail://status' });
    const result = contents[0];
    expect(result).toMatchObject({ uri: 'yahoo-mail://status', mimeType: 'application/json' });
    expect(JSON.parse('text' in result ? result.text : '')).toEqual({
      mode: 'full', configured: true, imapHost: config.imap.host, smtpHost: config.smtp.host,
      maxBodyChars: config.maxBodyChars, maxAttachmentBytes: config.maxAttachmentBytes, attachmentDirConfigured: true,
    });
  });
});
