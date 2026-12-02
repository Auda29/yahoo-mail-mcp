import { createHash, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { parseHttpOrigin, type AppConfig } from '../config.js';
import { ConfigError } from '../errors.js';
import { YahooMailService } from '../mail/yahoo-client.js';
import { createYahooMailMcpServer } from './server.js';

const maxBodyBytes = 4 * 1024 * 1024;
const loopbackHost = /^(127\.0\.0\.1|localhost|\[::1\])(?::[0-9]+)?$/i;
const loopbackOrigin = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::[0-9]+)?$/i;

export interface HttpMcpServerHandle {
  server: Server;
  url: string;
  port: number;
  close(): Promise<void>;
}

interface HttpMcpServerOptions {
  config: AppConfig;
  serviceFactory?: () => YahooMailService;
  service?: YahooMailService;
}

function hash(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function jsonResponse(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function rpcError(res: ServerResponse, status: number, code: number, message: string): void {
  jsonResponse(res, status, { jsonrpc: '2.0', id: null, error: { code, message } });
}

async function readJson(req: IncomingMessage, res: ServerResponse): Promise<{ body: unknown } | undefined> {
  const contentLength = req.headers['content-length'];
  if (contentLength !== undefined && !/^\d+$/.test(contentLength)) {
    res.setHeader('Connection', 'close');
    rpcError(res, 400, -32600, 'Invalid Content-Length header.');
    req.resume();
    return undefined;
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  if (contentLength === undefined || Number(contentLength) <= maxBodyBytes) {
    // Keep the socket open long enough to write the 413 response on chunked requests.
    for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
      bytes += chunk.length;
      if (bytes > maxBodyBytes) break;
      chunks.push(chunk);
    }
    if (bytes <= maxBodyBytes) {
      try {
        return { body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown };
      } catch {
        rpcError(res, 400, -32700, 'Invalid JSON request body.');
        return undefined;
      }
    }
  }
  res.setHeader('Connection', 'close');
  rpcError(res, 413, -32600, 'Request body exceeds 4 MiB.');
  req.resume();
  return undefined;
}

export async function startHttpMcpServer({
  config,
  service,
  serviceFactory = () => new YahooMailService(config),
}: HttpMcpServerOptions): Promise<HttpMcpServerHandle> {
  const { host, port: configuredPort, authToken, allowedOrigins } = config.mcpHttp;
  if (!authToken || authToken.length < 16 || /\s/.test(authToken)) {
    throw new ConfigError('Set YAHOO_MCP_AUTH_TOKEN to a token of at least 16 characters without whitespace.');
  }
  const expected = hash(authToken);
  const validateHost = /^(127\.0\.0\.1|localhost|::1)$/i.test(host);
  const allowLoopbackOrigin = validateHost && allowedOrigins.length === 0;
  const origins = new Set(allowedOrigins);

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = req.url?.split('?', 1)[0];
    if (validateHost && !loopbackHost.test(req.headers.host ?? '')) {
      req.resume();
      rpcError(res, 403, -32000, 'Host header must identify a loopback address.');
      return;
    }
    const originHeader = req.headers.origin;
    res.setHeader('Vary', 'Origin');
    if (originHeader !== undefined) {
      const origin = parseHttpOrigin(originHeader);
      if (!origin || (!origins.has(origin) && !(allowLoopbackOrigin && loopbackOrigin.test(originHeader)))) {
        req.resume();
        rpcError(res, 403, -32000, 'Origin header is not allowed.');
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', originHeader);
    }
    if (path === '/health' && req.method === 'GET') {
      req.resume();
      jsonResponse(res, 200, { ok: true });
      return;
    }
    if (path !== '/mcp') {
      req.resume();
      rpcError(res, 404, -32000, 'Endpoint not found.');
      return;
    }
    if (req.method === 'OPTIONS') {
      req.resume();
      if (originHeader === undefined) {
        res.setHeader('Allow', 'POST');
        rpcError(res, 405, -32000, 'Stateless MCP accepts POST requests only.');
        return;
      }
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version',
        'Access-Control-Max-Age': '600',
      });
      res.end();
      return;
    }
    const token = /^Bearer +(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
    if (!token || !timingSafeEqual(hash(token), expected)) {
      req.resume();
      res.setHeader('WWW-Authenticate', 'Bearer');
      rpcError(res, 401, -32000, 'A valid Bearer token is required.');
      return;
    }
    if (req.method !== 'POST') {
      req.resume();
      res.setHeader('Allow', 'POST');
      rpcError(res, 405, -32000, 'Stateless MCP accepts POST requests only.');
      return;
    }
    if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
      req.resume();
      rpcError(res, 415, -32600, 'Content-Type must be application/json.');
      return;
    }
    const json = await readJson(req, res);
    if (!json || res.destroyed) return;

    const mcp = createYahooMailMcpServer(service ?? serviceFactory(), config);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    let closing: Promise<void> | undefined;
    const closeMcp = () => closing ??= mcp.close().catch(() => undefined);
    res.once('close', () => void closeMcp());
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res, json.body);
    } catch (error) {
      await closeMcp();
      throw error;
    }
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (res.destroyed) return;
      if (res.headersSent) res.destroy();
      else rpcError(res, 500, -32603, 'Internal server error.');
    });
  });
  const listening = once(server, 'listening');
  server.listen(configuredPort, host);
  await listening;
  const port = (server.address() as { port: number }).port;
  const url = 'http://' + (host.includes(':') ? '[' + host + ']' : host) + ':' + port + '/mcp';
  let closing: Promise<void> | undefined;
  return {
    server, url, port,
    close: () => closing ??= new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}
