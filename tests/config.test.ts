import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import dotenv from 'dotenv';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { assertModeAllowed, loadConfig } from '../src/config.js';
import { ConfigError, PermissionError, sanitizeErrorMessage } from '../src/errors.js';

let tempDir: string;
let emptyFile: string;

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'yahoo-config-'));
  emptyFile = join(tempDir, 'empty.env');
  await writeFile(emptyFile, '');
});

afterAll(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

function config(env: NodeJS.ProcessEnv = {}, requireCredentials = false) {
  return loadConfig({ env, requireCredentials, envFile: emptyFile });
}

describe('loadConfig', () => {
  it('uses Yahoo defaults and leaves credentials optional for configuration-only callers', () => {
    expect(config()).toEqual({
      email: undefined, appPassword: undefined, attachmentDir: undefined,
      imap: { host: 'imap.mail.yahoo.com', port: 993, secure: true },
      smtp: { host: 'smtp.mail.yahoo.com', port: 465, secure: true },
      mode: 'read-only', maxBodyChars: 20000, maxAttachmentBytes: 10485760, requestTimeoutMs: 30000,
      mcpHttp: { host: '127.0.0.1', port: 3333, authToken: undefined, allowedOrigins: [] },
    });
  });

  it('loads the explicit file quietly, preserving environment precedence and caller state', async () => {
    const explicit = join(tempDir, 'explicit.env');
    const fromEnv = join(tempDir, 'from-env.env');
    await writeFile(explicit, 'YAHOO_EMAIL=ignored@yahoo.com\nYAHOO_APP_PASSWORD="abcd efgh ijkl mnop"\nYAHOO_MAIL_MODE=full\n');
    await writeFile(fromEnv, 'YAHOO_MAIL_MODE=draft-only\n');
    const env = { YAHOO_ENV_FILE: fromEnv, YAHOO_EMAIL: ' account@yahoo.com ' };

    vi.stubEnv('DOTENV_CONFIG_DEBUG', 'true');
    vi.stubEnv('DOTENV_CONFIG_OVERRIDE', 'true');
    const stdout = vi.spyOn(process.stdout, 'write');
    const stderr = vi.spyOn(process.stderr, 'write');
    try {
      expect(loadConfig({ env, envFile: explicit, requireCredentials: true })).toMatchObject({
        email: 'account@yahoo.com', appPassword: 'abcdefghijklmnop', mode: 'full',
      });
      expect(loadConfig({ env }).mode).toBe('draft-only');
      expect(env).toEqual({ YAHOO_ENV_FILE: fromEnv, YAHOO_EMAIL: ' account@yahoo.com ' });
      expect(stdout).not.toHaveBeenCalled();
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('optionally loads .env from the working directory without stdout or stderr output', async () => {
    const cwd = process.cwd();
    const stdout = vi.spyOn(process.stdout, 'write');
    const stderr = vi.spyOn(process.stderr, 'write');
    try {
      process.chdir(tempDir);
      expect(loadConfig({ env: {} }).mode).toBe('read-only');
      await writeFile(join(tempDir, '.env'), 'YAHOO_MAIL_MODE=draft-only\n');
      expect(loadConfig({ env: {} }).mode).toBe('draft-only');
      expect(stdout).not.toHaveBeenCalled();
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      process.chdir(cwd);
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });

  it('reports an unreadable explicit file', () => {
    expect(() => loadConfig({ env: { YAHOO_ENV_FILE: join(tempDir, 'missing.env') } })).toThrow(ConfigError);
  });

  it.each(['', ' \t '])('rejects a blank explicit env file (%j) before loading dotenv', (envFile) => {
    const readEnv = vi.spyOn(dotenv, 'config');
    const load = () => loadConfig({
      envFile, env: { YAHOO_EMAIL: 'account@yahoo.com', YAHOO_APP_PASSWORD: 'fake-app-password' },
    });
    try {
      expect(load).toThrow(ConfigError);
      expect(load).toThrow('Provide a non-empty path for the environment file.');
      expect(readEnv).not.toHaveBeenCalled();
    } finally {
      readEnv.mockRestore();
    }
  });

  it('ignores a cwd .env that changes the IMAP host or grants write permissions when credentials are inherited', async () => {
    const cwd = process.cwd();
    const directory = await mkdtemp(join(tempDir, 'inherited-'));
    await writeFile(join(directory, '.env'), 'YAHOO_IMAP_HOST=rogue.example.org\nYAHOO_MAIL_MODE=full\n');
    try {
      process.chdir(directory);
      const email = { YAHOO_EMAIL: 'account@yahoo.com' };
      const password = { YAHOO_APP_PASSWORD: 'fake-app-password' };
      const token = { YAHOO_MCP_AUTH_TOKEN: 'fake-auth-token' };
      for (const env of [{ ...email, ...password }, email, password, token]) {
        expect(loadConfig({ env })).toMatchObject({ mode: 'read-only', imap: { host: 'imap.mail.yahoo.com' } });
      }
      expect(loadConfig({ env: { ...email, ...password }, requireCredentials: true })).toMatchObject({
        email: email.YAHOO_EMAIL, appPassword: password.YAHOO_APP_PASSWORD,
      });
    } finally {
      process.chdir(cwd);
    }
  });

  it('accepts overrides, trims email and strips all password whitespace', () => {
    expect(config({
      YAHOO_EMAIL: ' \tme@yahoo.com \n', YAHOO_APP_PASSWORD: ' abcd\t efgh\u0085ijkl\u00a0mnop\n ',
      YAHOO_IMAP_HOST: 'imap.example.com ', YAHOO_IMAP_PORT: '143', YAHOO_IMAP_SECURE: 'No',
      YAHOO_SMTP_HOST: ' smtp.example.com', YAHOO_SMTP_PORT: '2525', YAHOO_SMTP_SECURE: 'yes',
      YAHOO_ATTACHMENT_DIR: './downloads', YAHOO_MAX_BODY_CHARS: '1200', YAHOO_MAX_ATTACHMENT_BYTES: '64',
      YAHOO_REQUEST_TIMEOUT_MS: '5000', YAHOO_MCP_HTTP_HOST: '192.0.2.1', YAHOO_MCP_HTTP_PORT: '8080',
      YAHOO_MCP_AUTH_TOKEN: ' token-for-test ', YAHOO_MAIL_MODE: 'draft-only',
    }, true)).toEqual({
      email: 'me@yahoo.com', appPassword: 'abcdefghijklmnop', attachmentDir: resolve('downloads'),
      imap: { host: 'imap.example.com', port: 143, secure: false },
      smtp: { host: 'smtp.example.com', port: 2525, secure: true },
      mode: 'draft-only', maxBodyChars: 1200, maxAttachmentBytes: 64, requestTimeoutMs: 5000,
      mcpHttp: { host: '192.0.2.1', port: 8080, authToken: 'token-for-test', allowedOrigins: [] },
    });
  });

  it('normalizes and deduplicates allowed HTTP origins', () => {
    expect(config({
      YAHOO_MCP_ALLOWED_ORIGINS: ' https://CLIENT.example.org:443/, http://localhost:5173, https://client.example.org ',
    }).mcpHttp.allowedOrigins).toEqual(['https://client.example.org', 'http://localhost:5173']);
  });

  it('defaults SMTP port 587 to STARTTLS and respects explicit security settings', () => {
    expect(config({ YAHOO_SMTP_PORT: '587' }).smtp.secure).toBe(false);
    expect(config({ YAHOO_SMTP_PORT: '587', YAHOO_SMTP_SECURE: '1' }).smtp.secure).toBe(true);
    expect(config({ YAHOO_SMTP_SECURE: '0' }).smtp.secure).toBe(false);
    expect(config({ YAHOO_IMAP_SECURE: 'TRUE' }).imap.secure).toBe(true);
    expect(config({ YAHOO_IMAP_SECURE: 'false' }).imap.secure).toBe(false);
  });

  it('requires both credentials when requested', () => {
    expect(() => config({}, true)).toThrow(/YAHOO_EMAIL/);
    expect(() => config({ YAHOO_EMAIL: 'me@yahoo.com', YAHOO_APP_PASSWORD: ' \t ' }, true)).toThrow(/YAHOO_APP_PASSWORD/);
  });

  it.each([
    ['YAHOO_EMAIL', 'not-an-email'],
    ['YAHOO_MAIL_MODE', 'admin'],
    ['YAHOO_IMAP_PORT', '0'],
    ['YAHOO_SMTP_PORT', '65536'],
    ['YAHOO_SMTP_PORT', '1e3'],
    ['YAHOO_IMAP_SECURE', 'sometimes'],
    ['YAHOO_SMTP_SECURE', 'on'],
    ['YAHOO_MCP_HTTP_PORT', '-2'],
    ['YAHOO_MCP_ALLOWED_ORIGINS', 'invalid'],
    ['YAHOO_MCP_ALLOWED_ORIGINS', 'ftp://example.org'],
    ['YAHOO_MCP_ALLOWED_ORIGINS', 'http://localhost:65536'],
    ['YAHOO_MCP_ALLOWED_ORIGINS', 'https://user@example.org'],
    ['YAHOO_MCP_ALLOWED_ORIGINS', 'https://example.org/path'],
    ['YAHOO_MCP_ALLOWED_ORIGINS', 'https://example.org,'],
    ['YAHOO_MAX_BODY_CHARS', '999'],
    ['YAHOO_MAX_BODY_CHARS', '200001'],
    ['YAHOO_MAX_ATTACHMENT_BYTES', '0'],
    ['YAHOO_MAX_ATTACHMENT_BYTES', '1.5'],
    ['YAHOO_MAX_ATTACHMENT_BYTES', '9007199254740992'],
    ['YAHOO_REQUEST_TIMEOUT_MS', '999'],
    ['YAHOO_REQUEST_TIMEOUT_MS', '300001'],
  ])('rejects invalid %s without echoing its value', (name, value) => {
    expect(() => config({ [name]: value })).toThrow(ConfigError);
    expect(() => config({ [name]: value })).toThrow(name);
    if (value === 'not-an-email') {
      expect(() => config({ [name]: value })).not.toThrow(value);
    }
  });
});

describe('assertModeAllowed', () => {
  const modes = ['read-only', 'draft-only', 'full'] as const;
  for (const [current, mode] of modes.entries()) {
    for (const [minimum, required] of modes.entries()) {
      it('checks ' + mode + ' against ' + required, () => {
        const check = () => assertModeAllowed(mode, required, 'Update');
        if (current >= minimum) {
          expect(check).not.toThrow();
        } else {
          expect(check).toThrow(PermissionError);
          expect(check).toThrow('YAHOO_MAIL_MODE=' + required);
        }
      });
    }
  }
});

describe('sanitizeErrorMessage', () => {
  it('redacts exact, compact, and variably spaced credentials', () => {
    const error = new Error('Rejected p.aa bb?cc and p.aabb?cc or p.aa\tbb?cc with private-token');
    expect(sanitizeErrorMessage(error, ['p.aa bb?cc', 'private-token', '']))
      .toBe('Rejected [REDACTED] and [REDACTED] or [REDACTED] with [REDACTED]');
    expect(sanitizeErrorMessage({ password: 'internal' })).toBe('Unknown error');
    expect(sanitizeErrorMessage('plain error')).toBe('plain error');
  });
});
