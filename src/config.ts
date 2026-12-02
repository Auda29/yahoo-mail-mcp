import { resolve } from 'node:path';
import dotenv from 'dotenv';
import { ConfigError, PermissionError } from './errors.js';

export type MailMode = 'read-only' | 'draft-only' | 'full';

interface MailEndpoint {
  host: string;
  port: number;
  secure: boolean;
}

export interface AppConfig {
  email?: string;
  appPassword?: string;
  imap: MailEndpoint;
  smtp: MailEndpoint;
  mode: MailMode;
  attachmentDir?: string;
  maxBodyChars: number;
  maxAttachmentBytes: number;
  requestTimeoutMs: number;
  mcpHttp: {
    host: string;
    port: number;
    authToken?: string;
    allowedOrigins: string[];
  };
}

export interface LoadConfigOptions {
  env?: NodeJS.ProcessEnv;
  envFile?: string;
  requireCredentials?: boolean;
}

const mailModes: readonly MailMode[] = ['read-only', 'draft-only', 'full'];
const credentialKeys = ['YAHOO_EMAIL', 'YAHOO_APP_PASSWORD', 'YAHOO_MCP_AUTH_TOKEN'] as const;

export function parseHttpOrigin(value: string): string | undefined {
  // An Origin header is a scheme and authority, with no path, credentials or origin list.
  if (!/^https?:\/\/(?:\[[\da-f:.]+\]|[^:/?#@,%\s\\\x00-\x1f\x7f]+)(?::\d+)?$/i.test(value)) return undefined;
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
}

function allowedOrigins(value?: string): string[] {
  if (!value) return [];
  return [...new Set(value.split(',').map((entry) => {
    const origin = parseHttpOrigin(entry.trim().replace(/\/$/, ''));
    if (!origin) throw new ConfigError('YAHOO_MCP_ALLOWED_ORIGINS must contain comma-separated HTTP or HTTPS origins.');
    return origin;
  }))];
}

export function loadConfig(options: LoadConfigOptions = {}): AppConfig {
  if (options.envFile !== undefined && options.envFile.trim() === '') {
    throw new ConfigError('Provide a non-empty path for the environment file.');
  }
  const env = { ...(options.env ?? process.env) };
  const explicitFile = options.envFile ?? (env.YAHOO_ENV_FILE?.trim() || undefined);
  if (explicitFile !== undefined || !credentialKeys.some((key) => env[key] !== undefined)) {
    const { error } = dotenv.config({
      path: explicitFile ?? '.env',
      processEnv: env,
      quiet: true,
      debug: false,
      override: false,
    });
    if (error && (explicitFile !== undefined || (error as NodeJS.ErrnoException).code !== 'ENOENT')) {
      throw new ConfigError('Could not load the environment file. Check its path and read permissions.');
    }
  }

  function value(key: string): string | undefined {
    return env[key]?.trim() || undefined;
  }

  function integer(key: string, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
    const raw = value(key);
    if (raw === undefined) return fallback;

    const number = Number(raw);
    if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(number) || number < min || number > max) {
      const range = max === Number.MAX_SAFE_INTEGER ? 'a positive integer' : 'an integer from ' + min + ' to ' + max;
      throw new ConfigError(key + ' must be ' + range + '.');
    }
    return number;
  }

  function boolean(key: string, fallback: boolean): boolean {
    switch (value(key)?.toLowerCase()) {
      case undefined: return fallback;
      case 'true':
      case '1':
      case 'yes': return true;
      case 'false':
      case '0':
      case 'no': return false;
      default: throw new ConfigError(key + ' must be true, false, 1, 0, yes, or no.');
    }
  }

  const email = value('YAHOO_EMAIL');
  if (email && !/^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/.test(email)) {
    throw new ConfigError('YAHOO_EMAIL must be a valid email address.');
  }

  const appPassword = value('YAHOO_APP_PASSWORD')?.replace(/[\s\p{White_Space}]/gu, '') || undefined;
  if (options.requireCredentials) {
    if (!email) throw new ConfigError('Set YAHOO_EMAIL to your Yahoo email address.');
    if (!appPassword) throw new ConfigError('Set YAHOO_APP_PASSWORD to your Yahoo app password.');
  }

  const modeName = value('YAHOO_MAIL_MODE') ?? 'read-only';
  const mode = mailModes.find((candidate) => candidate === modeName);
  if (!mode) throw new ConfigError('YAHOO_MAIL_MODE must be read-only, draft-only, or full.');

  const smtpPort = integer('YAHOO_SMTP_PORT', 465, 1, 65535);
  const attachmentDir = value('YAHOO_ATTACHMENT_DIR');

  return {
    email,
    appPassword,
    imap: {
      host: value('YAHOO_IMAP_HOST') ?? 'imap.mail.yahoo.com',
      port: integer('YAHOO_IMAP_PORT', 993, 1, 65535),
      secure: boolean('YAHOO_IMAP_SECURE', true),
    },
    smtp: {
      host: value('YAHOO_SMTP_HOST') ?? 'smtp.mail.yahoo.com',
      port: smtpPort,
      secure: boolean('YAHOO_SMTP_SECURE', smtpPort !== 587),
    },
    mode,
    attachmentDir: attachmentDir ? resolve(attachmentDir) : undefined,
    maxBodyChars: integer('YAHOO_MAX_BODY_CHARS', 20000, 1000, 200000),
    maxAttachmentBytes: integer('YAHOO_MAX_ATTACHMENT_BYTES', 10485760, 1),
    requestTimeoutMs: integer('YAHOO_REQUEST_TIMEOUT_MS', 30000, 1000, 300000),
    mcpHttp: {
      host: value('YAHOO_MCP_HTTP_HOST') ?? '127.0.0.1',
      port: integer('YAHOO_MCP_HTTP_PORT', 3333, 1, 65535),
      authToken: value('YAHOO_MCP_AUTH_TOKEN'),
      allowedOrigins: allowedOrigins(value('YAHOO_MCP_ALLOWED_ORIGINS')),
    },
  };
}

export function assertModeAllowed(mode: MailMode, required: MailMode, action: string): void {
  if (mailModes.indexOf(mode) < mailModes.indexOf(required)) {
    throw new PermissionError(action + ' requires YAHOO_MAIL_MODE=' + required + ' or a higher permission level. Current mode: ' + mode + '.');
  }
}
