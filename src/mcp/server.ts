import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { assertModeAllowed, type AppConfig } from '../config.js';
import type { YahooMailService } from '../mail/yahoo-client.js';
import { createErrorSanitizer, packageVersion, sanitizeConnectionStatus, securityNotice } from '../runtime.js';

const readOnly: ToolAnnotations = { readOnlyHint: true };
const localWrite: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const folder = z.string().min(1).optional().describe('IMAP folder path. Defaults to INBOX.');
const uid = z.number().int().min(1).max(0xffffffff).describe('IMAP message UID in the selected folder.');
const uids = z.array(uid).min(1).describe('One or more IMAP UIDs from the same folder.');
const address = z.union([
  z.string().min(1),
  z.strictObject({
    address: z.email().describe('Recipient email address.'),
    name: z.string().optional().describe('Recipient display name.'),
  }),
]);
const recipients = z.union([address, z.array(address).min(1)]);
const bodyFields = {
  text: z.string().optional().describe('Plain-text message body.'),
  html: z.string().optional().describe('HTML message body.'),
};
const draftFields = {
  to: recipients.optional().describe('Primary recipients. Provide addresses or named address objects.'),
  cc: recipients.optional().describe('Copy recipients. Provide addresses or named address objects.'),
  bcc: recipients.optional().describe('Blind copy recipients. Provide addresses or named address objects.'),
  subject: z.string().optional().describe('Email subject line.'),
  inReplyTo: z.string().min(1).optional().describe('Message-ID of the parent email when composing a threaded message.'),
  references: z.union([z.string().min(1), z.array(z.string().min(1))]).optional().describe('Message-IDs in the existing thread.'),
  ...bodyFields,
};

export function createYahooMailMcpServer(service: YahooMailService, config: AppConfig): McpServer {
  const server = new McpServer({ name: 'yahoo-mail-mcp', version: packageVersion() });
  const sanitize = createErrorSanitizer(config);

  function tool<Schema extends z.ZodObject>(
    name: string,
    description: string,
    inputSchema: Schema,
    annotations: ToolAnnotations,
    handler: (args: z.output<Schema>) => Promise<unknown>,
  ): void {
    const schema: z.ZodObject = inputSchema;
    server.registerTool(name, { description, inputSchema: schema, annotations }, async (args): Promise<CallToolResult> => {
      try {
        // The SDK validates args with this exact schema before invoking the callback.
        const result = await handler(args as z.output<Schema>);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: sanitize(error) }] };
      }
    });
  }

  const configured = Boolean(config.email && config.appPassword);
  server.registerResource('yahoo-mail-status', 'yahoo-mail://status', {
    description: 'Active permission mode, credential availability, server hosts, and size limits.',
    mimeType: 'application/json',
  }, (uri) => ({
    contents: [{
      uri: uri.href,
      mimeType: 'application/json',
      text: JSON.stringify({
        mode: config.mode,
        configured,
        imapHost: config.imap.host,
        smtpHost: config.smtp.host,
        maxBodyChars: config.maxBodyChars,
        maxAttachmentBytes: config.maxAttachmentBytes,
        attachmentDirConfigured: Boolean(config.attachmentDir),
      }),
    }],
  }));

  tool('verify_connection', 'Check Yahoo IMAP and SMTP connectivity and report the active mode.', z.strictObject({}), readOnly,
    async () => ({
      mode: config.mode,
      configured,
      emailDomain: config.email?.split('@').at(-1) ?? null,
      ...sanitizeConnectionStatus(await service.verifyConnection(), sanitize),
    }));

  tool('list_folders', 'List IMAP folders and special-use mailbox flags.', z.strictObject({
    includeCounts: z.boolean().optional().describe('Include total and unread message counts. Defaults to false.'),
  }), readOnly, (args) => service.listFolders(args));

  tool('search_messages', 'Search an IMAP folder and return matching message summaries, newest UID first.', z.strictObject({
    folder,
    query: z.string().optional().describe('Text to search for in message headers and bodies.'),
    from: z.string().optional().describe('Sender address or name to match.'),
    to: z.string().optional().describe('Recipient address or name to match.'),
    subject: z.string().optional().describe('Text to match in the subject.'),
    since: z.string().optional().describe('Include messages on or after this date (YYYY-MM-DD or ISO timestamp).'),
    before: z.string().optional().describe('Include messages before this date (YYYY-MM-DD or ISO timestamp).'),
    unseen: z.boolean().optional().describe('Set true for unread messages or false for already-read messages.'),
    flagged: z.boolean().optional().describe('Set true for starred messages or false for unstarred messages.'),
    limit: z.number().int().positive().optional().describe('Maximum results. Defaults to 20 and is capped at 100.'),
    offset: z.number().int().nonnegative().optional().describe('Number of results to skip. Defaults to zero.'),
  }), readOnly, (args) => service.searchMessages(args));

  tool('get_message', 'Read a message by folder and UID without marking it as read.', z.strictObject({
    folder,
    uid,
    includeHtml: z.boolean().optional().describe('Include the untrusted email HTML. Defaults to false.'),
    maxBodyChars: z.number().int().positive().optional().describe('Maximum characters per body format, capped by the server configuration.'),
  }), readOnly, async (args) => ({ ...await service.getMessage(args), securityNotice }));

  tool('get_thread', 'Read related messages using reply headers or matches on subject and participants.', z.strictObject({
    folder,
    uid,
    includeSent: z.boolean().optional().describe('Also search the Sent folder. Defaults to true.'),
    maxMessages: z.number().int().positive().optional().describe('Maximum messages to return, including the selected message. Defaults to 25.'),
  }), readOnly, async (args) => ({ ...await service.getThread(args), securityNotice }));

  tool('download_attachment', 'Save an attachment in YAHOO_ATTACHMENT_DIR on the server or set returnBase64 to true to return its bytes.', z.strictObject({
    folder,
    uid,
    attachmentIndex: z.number().int().nonnegative().optional().describe('Zero-based index from get_message. Provide an index or a filename.'),
    filename: z.string().min(1).optional().describe('Exact filename from get_message. Provide a filename or an index.'),
    returnBase64: z.boolean().optional().describe('Return Base64 instead of writing a file. Encoded data is limited to 2 MB.'),
  }).refine((args) => args.attachmentIndex !== undefined || args.filename !== undefined,
    'Provide attachmentIndex or filename.'), localWrite, (args) => service.downloadAttachment(args));

  if (config.mode === 'read-only') return server;

  tool('create_draft', 'Save an unsent message to the Yahoo Drafts folder.', z.strictObject(draftFields), localWrite,
    (args) => service.createDraft(args));

  tool('mark_messages', 'Set read or starred status on selected messages.', z.strictObject({
    folder,
    uids,
    seen: z.boolean().optional().describe('Set true to mark as read or false to mark as unread.'),
    flagged: z.boolean().optional().describe('Set true to star or false to unstar.'),
  }).refine((args) => args.seen !== undefined || args.flagged !== undefined, 'Provide seen or flagged.'), {
    ...localWrite, idempotentHint: true,
  }, async (args) => {
    await service.markMessages(args);
    return { ok: true };
  });

  tool('move_messages', 'Move selected messages to another IMAP folder. Moving to Trash requires full mode.', z.strictObject({
    sourceFolder: z.string().min(1).describe('Source folder path containing the supplied UIDs.'),
    destinationFolder: z.string().min(1).describe('Destination folder path from list_folders.'),
    uids,
  }), localWrite, async (args) => {
    await service.moveMessages(args);
    return { ok: true };
  });

  const canSend = config.mode === 'full';
  tool('reply_email', canSend
    ? 'Create a threaded reply draft by default. Set asDraft to false to send immediately.'
    : 'Create a threaded reply draft. This mode permits drafts only and requires asDraft to be true.', z.strictObject({
    folder,
    uid,
    ...bodyFields,
    replyAll: z.boolean().optional().describe('Reply to the sender and other original recipients. Defaults to false.'),
    asDraft: z.boolean().default(true).describe(canSend
      ? 'Save to Drafts by default. Set false to send the reply immediately.'
      : 'Save to Drafts. Defaults to true and must stay true in draft-only mode.'),
  }), { ...localWrite, openWorldHint: canSend }, (args) => {
    if (!args.asDraft) assertModeAllowed(config.mode, 'full', 'Send reply');
    return service.replyEmail(args);
  });

  if (!canSend) return server;

  tool('delete_messages', 'Move selected messages to Trash by default, or permanently expunge them.', z.strictObject({
    folder,
    uids,
    permanent: z.boolean().default(false).describe('Defaults to false, which moves to Trash. True permanently expunges selected messages.'),
  }), { ...localWrite, destructiveHint: true }, (args) => service.deleteMessages(args));

  tool('send_email', 'Send a message immediately using Yahoo SMTP.', z.strictObject({
    ...draftFields,
    to: recipients.describe('One or more primary recipients, as addresses or named address objects.'),
    subject: z.string().min(1).describe('Email subject line.'),
  }), { ...localWrite, openWorldHint: true }, (args) => service.sendEmail(args));

  return server;
}
