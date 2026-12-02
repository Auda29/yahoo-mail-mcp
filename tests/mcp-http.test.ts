import { request } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config.js';
import { ConfigError } from '../src/errors.js';
import type { YahooMailService } from '../src/mail/yahoo-client.js';
import { startHttpMcpServer, type HttpMcpServerHandle } from '../src/mcp/http.js';

const authToken = 'test-token-of-sufficient-length';
const config: AppConfig = {
  email: 'account@yahoo.com',
  appPassword: 'fake-app-password',
  mode: 'read-only',
  imap: { host: 'imap.mail.yahoo.com', port: 993, secure: true },
  smtp: { host: 'smtp.mail.yahoo.com', port: 465, secure: true },
  maxBodyChars: 20000,
  maxAttachmentBytes: 10485760,
  requestTimeoutMs: 30000,
  mcpHttp: { host: '127.0.0.1', port: 0, authToken, allowedOrigins: [] },
};

const authHeaders = { Authorization: 'Bearer ' + authToken };
const mcpHeaders = { ...authHeaders, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
const initialize = Buffer.from(JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'origin-test', version: '1.0.0' } },
}));
const handles: HttpMcpServerHandle[] = [];
const clients: Client[] = [];

async function start(mcpHttp: Partial<AppConfig['mcpHttp']> = {}, service?: YahooMailService) {
  const handle = await startHttpMcpServer({ config: { ...config, mcpHttp: { ...config.mcpHttp, ...mcpHttp } }, service });
  handles.push(handle);
  return handle;
}

function post(port: number, headers: Record<string, string>, body: Buffer): Promise<{ status?: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers }, (res) => {
      res.setEncoding('utf8');
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
});

describe('HTTP MCP server', () => {
  it.each([undefined, '123456789012345'])('fails closed with an unset or short token (%s)', async (token) => {
    const startInvalid = startHttpMcpServer({ config: { ...config, mcpHttp: { ...config.mcpHttp, authToken: token } } });
    await expect(startInvalid).rejects.toBeInstanceOf(ConfigError);
    await expect(startInvalid).rejects.toThrow('YAHOO_MCP_AUTH_TOKEN');
  });

  it('serves a minimal, unauthenticated health check', async () => {
    const handle = await start();
    const response = await fetch(new URL('/health', handle.url));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it.each([undefined, 'not-the-correct-token'])('requires the correct Bearer token (%s)', async (token) => {
    const handle = await start();
    const response = await fetch(handle.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
      body: '{}',
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    expect(await response.json()).toMatchObject({ jsonrpc: '2.0', id: null, error: { message: expect.stringContaining('Bearer') } });
  });

  it('rejects a non-loopback Host on the loopback listener even with valid authentication', async () => {
    const handle = await start();
    const result = await post(handle.port, { ...mcpHeaders, Host: 'attacker.example:' + handle.port }, Buffer.from('{}'));
    expect(result.status).toBe(403);
  });

  it.each(['127.0.0.1', '0.0.0.0'])('allows native clients without Origin and rejects a foreign Origin when bound to %s', async (host) => {
    const handle = await start({ host });
    const accepted = await post(handle.port, mcpHeaders, initialize);
    expect(accepted.status).toBe(200);
    expect(JSON.parse(accepted.text)).toMatchObject({ result: { serverInfo: { name: 'yahoo-mail-mcp' } } });

    const rejected = await post(handle.port, { ...mcpHeaders, Origin: 'https://other.example.org' }, initialize);
    expect(rejected.status).toBe(403);
    expect(JSON.parse(rejected.text)).toMatchObject({ jsonrpc: '2.0', error: { message: 'Origin header is not allowed.' } });
  });

  it.each(['http://127.0.0.1', 'http://localhost:5173', 'http://[::1]:5173'])('allows loopback Origin %s on a loopback listener', async (origin) => {
    const handle = await start();
    expect((await post(handle.port, { ...mcpHeaders, Origin: origin }, initialize)).status).toBe(200);
  });

  it('requires an explicitly allowed Origin on a wildcard listener, including for loopback origins', async () => {
    const origin = 'http://localhost:5173';
    const defaultListener = await start({ host: '0.0.0.0' });
    expect((await post(defaultListener.port, { ...mcpHeaders, Origin: origin }, initialize)).status).toBe(403);

    const allowed = await start({ host: '0.0.0.0', allowedOrigins: ['https://client.example.org'] });
    expect((await post(allowed.port, { ...mcpHeaders, Origin: 'https://CLIENT.example.org:443' }, initialize)).status).toBe(200);
    expect((await post(allowed.port, { ...mcpHeaders, Origin: origin }, initialize)).status).toBe(403);
  });

  it('uses the explicit allowlist in place of loopback defaults', async () => {
    const handle = await start({ allowedOrigins: ['https://client.example.org'] });
    expect((await post(handle.port, { ...mcpHeaders, Origin: 'https://client.example.org' }, initialize)).status).toBe(200);
    expect((await post(handle.port, { ...mcpHeaders, Origin: 'http://localhost' }, initialize)).status).toBe(403);
  });

  it.each(['https://client.example.org', 'http://localhost:5173'])('handles unauthenticated preflight from %s', async (origin) => {
    const allowedOrigins = origin.startsWith('https:') ? [origin] : [];
    const handle = await start({ allowedOrigins });
    const response = await fetch(handle.url, {
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization,content-type,mcp-protocol-version',
      },
    });
    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
    expect(response.headers.get('access-control-allow-origin')).toBe(origin);
    expect(response.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
    expect(response.headers.get('access-control-allow-headers'))
      .toBe('Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version');
    expect(response.headers.get('access-control-max-age')).toBe('600');
    expect(response.headers.get('vary')).toBe('Origin');
  });

  it('rejects preflight from an origin outside the allowlist', async () => {
    const handle = await start({ allowedOrigins: ['https://client.example.org'] });
    const response = await fetch(handle.url, { method: 'OPTIONS', headers: { Origin: 'https://other.example.org' } });
    expect(response.status).toBe(403);
    expect(response.headers.has('access-control-allow-origin')).toBe(false);
  });

  it('returns 405 for OPTIONS without an Origin', async () => {
    const handle = await start();
    const response = await fetch(handle.url, { method: 'OPTIONS' });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
  });

  it('includes CORS headers on successful POSTs and errors from an allowlisted origin', async () => {
    const origin = 'https://client.example.org';
    const handle = await start({ allowedOrigins: [origin] });
    for (const [status, init] of [
      [200, { method: 'POST', headers: mcpHeaders, body: initialize }],
      [401, { method: 'POST', headers: {} }],
      [405, { method: 'GET', headers: authHeaders }],
      [400, { method: 'POST', headers: mcpHeaders, body: '{' }],
    ] as const) {
      const response = await fetch(handle.url, { ...init, headers: { ...init.headers, Origin: origin } });
      expect(response.status).toBe(status);
      expect(response.headers.get('access-control-allow-origin')).toBe(origin);
      expect(response.headers.get('vary')).toBe('Origin');
      await response.json();
    }
  });

  it.each([
    'null', 'https://localhost', 'http://127.1', 'http://localhost:', 'http://localhost/',
    'http://localhost/path', 'http://localhost, http://127.0.0.1', 'http://user@localhost',
  ])('rejects unapproved or malformed Origin %s', async (origin) => {
    const handle = await start();
    expect((await post(handle.port, { ...mcpHeaders, Origin: origin }, initialize)).status).toBe(403);
  });

  it.each(['GET', 'DELETE', 'PUT'])('returns 405 for authenticated %s requests in stateless mode', async (method) => {
    const handle = await start();
    const response = await fetch(handle.url, { method, headers: authHeaders });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
  });

  it('returns a JSON-RPC parse error for invalid JSON', async () => {
    const handle = await start();
    const response = await fetch(handle.url, { method: 'POST', headers: mcpHeaders, body: '{' });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ jsonrpc: '2.0', error: { code: -32700 } });
  });

  it.each(['content-length', 'chunked'])('limits request bodies using %s framing', async (framing) => {
    const handle = await start();
    const oversizedLength = 4 * 1024 * 1024 + 1;
    // The declaration alone must trigger the limit before the client uploads a body.
    const body = Buffer.alloc(framing === 'chunked' ? oversizedLength : 0, 'x');
    const headers: Record<string, string> = framing === 'chunked'
      ? { 'Transfer-Encoding': 'chunked' }
      : { 'Content-Length': String(oversizedLength) };
    const result = await post(handle.port, { ...mcpHeaders, ...headers }, body);
    expect(result.status).toBe(413);
    expect(JSON.parse(result.text)).toMatchObject({ error: { message: 'Request body exceeds 4 MiB.' } });
  });

  it('responds with 400 for an invalid Content-Length on the wire and in the request handler', async () => {
    const handle = await start();
    expect((await post(handle.port, { ...mcpHeaders, 'Content-Length': '-1' }, initialize)).status).toBe(400);

    // Node rejects malformed framing before dispatch. Override a parsed header to exercise the handler's own guard.
    handle.server.prependOnceListener('request', (req) => { req.headers['content-length'] = '-1'; });
    const result = await post(handle.port, { ...mcpHeaders, 'Content-Length': String(initialize.length) }, initialize);
    expect(result.status).toBe(400);
    expect(JSON.parse(result.text)).toMatchObject({ error: { message: 'Invalid Content-Length header.' } });
  });

  it.each(['connect', 'handleRequest'] as const)('closes the MCP server before completing the response when %s throws', async (method) => {
    const handle = await start();
    const close = vi.spyOn(McpServer.prototype, 'close');
    const failing = method === 'connect' ? vi.spyOn(McpServer.prototype, 'connect')
      : vi.spyOn(StreamableHTTPServerTransport.prototype, 'handleRequest');
    failing.mockRejectedValueOnce(new Error('SDK failure'));
    let closedBeforeResponse = false;
    handle.server.prependOnceListener('request', (_req, res) => {
      res.once('finish', () => { closedBeforeResponse = close.mock.calls.length === 1; });
    });
    try {
      const result = await post(handle.port, mcpHeaders, initialize);
      expect(result.status).toBe(500);
      expect(closedBeforeResponse).toBe(true);
      expect(close).toHaveBeenCalledOnce();
    } finally {
      failing.mockRestore();
      close.mockRestore();
    }
  });

  it('initializes, lists, and calls tools using the SDK Streamable HTTP client', async () => {
    const listFolders = vi.fn<YahooMailService['listFolders']>().mockResolvedValue([{ path: 'INBOX', name: 'Inbox', delimiter: '/', flags: [] }]);
    const service = { listFolders } as unknown as YahooMailService;
    const handle = await start({}, service);
    const client = new Client({ name: 'http-test', version: '1.0.0' });
    clients.push(client);
    const transport = new StreamableHTTPClientTransport(new URL(handle.url), { requestInit: { headers: authHeaders } });
    await client.connect(transport);
    expect(transport.sessionId).toBeUndefined();
    expect((await client.listTools()).tools).toHaveLength(6);
    const result = await client.callTool({ name: 'list_folders', arguments: { includeCounts: true } });
    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(await listFolders.mock.results[0].value) }]);
    expect(listFolders).toHaveBeenCalledWith({ includeCounts: true });
  });
});
