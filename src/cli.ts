#!/usr/bin/env node
import type { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { assertModeAllowed, loadConfig, type AppConfig, type MailMode } from './config.js';
import { YahooMailService } from './mail/yahoo-client.js';
import { createErrorSanitizer, isMainModule, packageVersion, sanitizeConnectionStatus, securityNotice } from './runtime.js';

const help = `Usage: yahoo-mail-cli [--env-file PATH] [--mode MODE] <command> [options]

Global options: --help, --version
Modes: read-only, draft-only, full

  doctor | verify
  folders [--counts]
  search [--folder INBOX] [--query TEXT] [--from TEXT] [--to TEXT] [--subject TEXT]
         [--since DATE] [--before DATE] [--unseen] [--flagged] [--limit 20] [--offset 0]
  read UID [--folder INBOX] [--html] [--max-chars 20000]
  thread UID [--folder INBOX] [--no-sent] [--max-messages 25]
  attachment UID [--folder INBOX] (--index N | --filename NAME) [--out-dir DIR | --base64]
  draft [--to ADDRESS] [--cc ADDRESS] [--bcc ADDRESS] [--subject TEXT] [--text BODY] [--html HTML]
  mark UID... [--folder INBOX] [--seen | --unseen] [--flagged | --unflagged]
  move UID... --from FOLDER --to FOLDER
  delete UID... [--folder INBOX] [--permanent]
  send --to ADDRESS --subject TEXT [--cc ADDRESS] [--bcc ADDRESS] [--text BODY] [--html HTML]
  reply UID [--folder INBOX] [--text BODY] [--html HTML] [--reply-all] [--draft | --send]

Repeat --to, --cc, and --bcc to add recipients to draft or send. Replies default to drafts.
`;

const stringOption = { type: 'string' } as const;
const booleanOption = { type: 'boolean' } as const;
const recipientOption = { type: 'string', multiple: true } as const;
const globalOptions = { 'env-file': stringOption, mode: stringOption, help: booleanOption, version: booleanOption };
const folderOption = { folder: stringOption };
const bodyOptions = { text: stringOption, html: stringOption };
const composeOptions = {
  to: recipientOption, cc: recipientOption, bcc: recipientOption, subject: stringOption, ...bodyOptions,
};
const commandOptions = {
  doctor: {},
  folders: { counts: booleanOption },
  search: {
    ...folderOption, query: stringOption, from: stringOption, to: stringOption, subject: stringOption,
    since: stringOption, before: stringOption, unseen: booleanOption, flagged: booleanOption,
    limit: stringOption, offset: stringOption,
  },
  read: { ...folderOption, html: booleanOption, 'max-chars': stringOption },
  thread: { ...folderOption, 'no-sent': booleanOption, 'max-messages': stringOption },
  attachment: { ...folderOption, index: stringOption, filename: stringOption, 'out-dir': stringOption, base64: booleanOption },
  draft: composeOptions,
  mark: { ...folderOption, seen: booleanOption, unseen: booleanOption, flagged: booleanOption, unflagged: booleanOption },
  move: { from: stringOption, to: stringOption },
  delete: { ...folderOption, permanent: booleanOption },
  send: composeOptions,
  reply: { ...folderOption, ...bodyOptions, 'reply-all': booleanOption, draft: booleanOption, send: booleanOption },
};

type Command = keyof typeof commandOptions;
type CliOptions = Record<string, unknown>;
type Operation = (service: YahooMailService) => Promise<unknown>;
interface CommandPlan {
  operation: Operation;
  mode?: MailMode;
}

interface CliDependencies {
  stdout?: Writable;
  stderr?: Writable;
  env?: NodeJS.ProcessEnv;
  serviceFactory?: (config: AppConfig) => YahooMailService;
}

class UsageError extends Error {}
const doctorHint = 'Check YAHOO_EMAIL and generate or renew a Yahoo App Password for YAHOO_APP_PASSWORD.';

function isCommand(value: string | undefined): value is Command {
  return value !== undefined && Object.hasOwn(commandOptions, value);
}

function parseCommand(argv: string[]) {
  const { tokens } = parseArgs({ args: argv, options: globalOptions, tokens: true, strict: false });
  const commandToken = tokens.find((token) => token.kind === 'positional');
  const name = commandToken?.value === 'verify' ? 'doctor' : commandToken?.value;
  if (name !== undefined && !isCommand(name)) throw new UsageError('Unknown command. Run yahoo-mail-cli --help.');
  const command = isCommand(name) ? name : undefined;
  const args = argv.filter((_, index) => index !== commandToken?.index);
  const { values, positionals } = parseArgs({
    args,
    options: { ...globalOptions, ...(command && commandOptions[command]) },
    allowPositionals: true,
  });
  return { command, values, positionals };
}

function integer(value: string, label: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw new UsageError(label + ' must be an integer from ' + min + ' to ' + max + '.');
  }
  return number;
}

function requireValue(value: string | undefined, flag: string): string {
  if (!value?.trim()) throw new UsageError('Provide a non-empty value for ' + flag + '.');
  return value;
}

function planCommand(command: Exclude<Command, 'doctor'>, values: CliOptions, positionals: string[]): CommandPlan {
  function string(name: string): string | undefined {
    const value = values[name];
    return typeof value === 'string' ? value : undefined;
  }
  function number(name: string, min: number): number | undefined {
    const value = string(name);
    return value === undefined ? undefined : integer(value, '--' + name, min);
  }
  function flag(name: string): boolean {
    return values[name] === true;
  }
  function recipients(name: string): string[] | undefined {
    const value = values[name];
    if (!Array.isArray(value) || !value.length) return undefined;
    return value.map((address) => requireValue(address, '--' + name));
  }
  function uid(value: string): number {
    return integer(value, 'UID', 1, 0xffffffff);
  }
  function date(name: string): string | undefined {
    const value = string(name);
    if (value !== undefined && !Number.isFinite(Date.parse(value))) {
      throw new UsageError('--' + name + ' must be a valid date.');
    }
    return value;
  }
  function flagPair(positive: string, negative: string): boolean | undefined {
    if (flag(positive) && flag(negative)) {
      throw new UsageError('Choose either --' + positive + ' or --' + negative + '.');
    }
    return flag(positive) ? true : flag(negative) ? false : undefined;
  }
  const oneUid = command === 'read' || command === 'thread' || command === 'attachment' || command === 'reply';
  const manyUids = command === 'mark' || command === 'move' || command === 'delete';
  if (oneUid && positionals.length !== 1) throw new UsageError('Provide exactly one message UID.');
  if (manyUids && !positionals.length) throw new UsageError('Provide at least one message UID.');
  if (!oneUid && !manyUids && positionals.length) throw new UsageError('Unexpected positional arguments.');

  const ids = positionals.map(uid);
  const folder = string('folder') ?? 'INBOX';
  const body = { text: string('text'), html: string('html') };

  switch (command) {
    case 'folders':
      return { operation: (service) => service.listFolders({ includeCounts: flag('counts') }) };
    case 'search': {
      const params = {
        folder, query: string('query'), from: string('from'), to: string('to'), subject: string('subject'),
        since: date('since'), before: date('before'), unseen: flag('unseen') || undefined,
        flagged: flag('flagged') || undefined, limit: number('limit', 1) ?? 20, offset: number('offset', 0) ?? 0,
      };
      return { operation: (service) => service.searchMessages(params) };
    }
    case 'read': {
      const params = { folder, uid: ids[0], includeHtml: flag('html'), maxBodyChars: number('max-chars', 1) };
      return { operation: async (service) => ({ ...await service.getMessage(params), securityNotice }) };
    }
    case 'thread': {
      const params = { folder, uid: ids[0], includeSent: !flag('no-sent'), maxMessages: number('max-messages', 1) ?? 25 };
      return { operation: async (service) => ({ ...await service.getThread(params), securityNotice }) };
    }
    case 'attachment': {
      const attachmentIndex = number('index', 0);
      const filename = string('filename');
      const outputDir = string('out-dir');
      const returnBase64 = flag('base64');
      if ((attachmentIndex === undefined) === (filename === undefined)) {
        throw new UsageError('Choose either --index or --filename.');
      }
      if (filename !== undefined) requireValue(filename, '--filename');
      if (outputDir !== undefined) requireValue(outputDir, '--out-dir');
      if (returnBase64 && outputDir !== undefined) throw new UsageError('Choose either --out-dir or --base64.');
      const params = { folder, uid: ids[0], attachmentIndex, filename, outputDir, returnBase64 };
      return { operation: (service) => service.downloadAttachment(params, { allowCustomOutputDir: outputDir !== undefined }) };
    }
    case 'draft':
    case 'send': {
      const params = { to: recipients('to'), cc: recipients('cc'), bcc: recipients('bcc'), subject: string('subject'), ...body };
      if (command === 'draft') return { mode: 'draft-only', operation: (service) => service.createDraft(params) };
      if (!params.to) throw new UsageError('Provide at least one --to recipient.');
      const message = { ...params, to: params.to, subject: requireValue(params.subject, '--subject') };
      return { mode: 'full', operation: (service) => service.sendEmail(message) };
    }
    case 'mark': {
      const seen = flagPair('seen', 'unseen');
      const flagged = flagPair('flagged', 'unflagged');
      if (seen === undefined && flagged === undefined) {
        throw new UsageError('Provide --seen, --unseen, --flagged, or --unflagged.');
      }
      return {
        mode: 'draft-only',
        operation: async (service) => {
          await service.markMessages({ folder, uids: ids, seen, flagged });
          return { ok: true };
        },
      };
    }
    case 'move': {
      const sourceFolder = requireValue(string('from'), '--from');
      const destinationFolder = requireValue(string('to'), '--to');
      return {
        mode: 'draft-only',
        operation: async (service) => {
          await service.moveMessages({ sourceFolder, destinationFolder, uids: ids });
          return { ok: true };
        },
      };
    }
    case 'delete':
      return {
        mode: 'full',
        operation: (service) => service.deleteMessages({ folder, uids: ids, permanent: flag('permanent') }),
      };
    case 'reply': {
      const asDraft = flagPair('draft', 'send') ?? true;
      const params = { folder, uid: ids[0], ...body, replyAll: flag('reply-all'), asDraft };
      return { mode: asDraft ? 'draft-only' : 'full', operation: (service) => service.replyEmail(params) };
    }
  }
}

export async function runCli(argv: string[], deps: CliDependencies = {}): Promise<number> {
  const {
    stdout = process.stdout, stderr = process.stderr, env = process.env,
    serviceFactory = (config) => new YahooMailService(config),
  } = deps;
  let config: AppConfig | undefined;
  let isDoctor = false;
  try {
    const { command, values, positionals } = parseCommand(argv);
    if (values.help || values.version) {
      stdout.write(values.help ? help : packageVersion() + '\n');
      return 0;
    }
    if (!command) throw new UsageError('Choose a command. Run yahoo-mail-cli --help.');
    const mode = values.mode;
    if (mode !== undefined && mode !== 'read-only' && mode !== 'draft-only' && mode !== 'full') {
      throw new UsageError('--mode must be read-only, draft-only, or full.');
    }
    isDoctor = command === 'doctor';
    const plan = command === 'doctor' ? undefined : planCommand(command, values, positionals);
    if (isDoctor && positionals.length) throw new UsageError('doctor does not take positional arguments.');
    config = loadConfig({
      env: { ...env, ...(mode !== undefined && { YAHOO_MAIL_MODE: mode }) },
      envFile: values['env-file'],
    });
    if (plan?.mode) {
      const action = command === 'reply' ? (plan.mode === 'full' ? 'Send reply' : 'Create reply draft') : command;
      assertModeAllowed(config.mode, plan.mode, action);
    }
    const service = serviceFactory(config);
    if (plan) {
      stdout.write(JSON.stringify(await plan.operation(service), null, 2) + '\n');
      return 0;
    }

    const connection = sanitizeConnectionStatus(await service.verifyConnection(), createErrorSanitizer(config, env));
    stdout.write(JSON.stringify({
      email: config.email ?? null,
      mode: config.mode,
      imap: config.imap,
      smtp: config.smtp,
      attachmentDirConfigured: Boolean(config.attachmentDir),
      connection,
    }, null, 2) + '\n');
    if (connection.imap && connection.smtp) return 0;
    stderr.write(doctorHint + '\n');
    return 1;
  } catch (error) {
    const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
    if (typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS_')) {
      stderr.write('Invalid options for this command. Run yahoo-mail-cli --help.\n');
      return 2;
    }
    stderr.write(createErrorSanitizer(config, env)(error) + '\n');
    if (error instanceof UsageError) return 2;
    if (isDoctor) stderr.write(doctorHint + '\n');
    return 1;
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await runCli(process.argv.slice(2));
}
