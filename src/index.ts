#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig, type AppConfig } from './config.js';
import { ConfigError } from './errors.js';
import { YahooMailService } from './mail/yahoo-client.js';
import { startHttpMcpServer } from './mcp/http.js';
import { createYahooMailMcpServer } from './mcp/server.js';
import { createErrorSanitizer, isMainModule, packageVersion } from './runtime.js';

const help = `Usage: yahoo-mail-mcp [options]

  --transport stdio|http     MCP transport (default: stdio)
  --host HOST                HTTP listen address (default: 127.0.0.1)
  --port PORT                HTTP listen port (default: 3333)
  --env-file PATH            Load settings from a dotenv file
  --mode MODE                read-only, draft-only, or full
  --help                     Show this help
  --version                  Show the installed version
`;

async function main(): Promise<void> {
  let config: AppConfig | undefined;
  try {
    const { values } = parseArgs({
      options: {
        transport: { type: 'string', default: 'stdio' },
        host: { type: 'string' },
        port: { type: 'string' },
        'env-file': { type: 'string' },
        mode: { type: 'string' },
        help: { type: 'boolean' },
        version: { type: 'boolean' },
      },
    });
    if (values.help || values.version) {
      process.stdout.write(values.help ? help : packageVersion() + '\n');
      return;
    }
    if (values.transport !== 'stdio' && values.transport !== 'http') {
      throw new ConfigError('--transport must be stdio or http.');
    }
    config = loadConfig({
      envFile: values['env-file'],
      env: {
        ...process.env,
        ...(values.mode !== undefined && { YAHOO_MAIL_MODE: values.mode }),
        ...(values.host !== undefined && { YAHOO_MCP_HTTP_HOST: values.host }),
        ...(values.port !== undefined && { YAHOO_MCP_HTTP_PORT: values.port }),
      },
    });

    const serverConfig = config;
    function installShutdown(close: () => Promise<void>): () => void {
      function shutdown(): void {
        process.removeListener('SIGINT', shutdown);
        process.removeListener('SIGTERM', shutdown);
        process.stdin.removeListener('end', shutdown);
        void close().catch((error: unknown) => reportError(error, serverConfig));
      }
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
      return shutdown;
    }

    if (values.transport === 'http') {
      const handle = await startHttpMcpServer({ config });
      installShutdown(handle.close);
      process.stderr.write('Yahoo Mail MCP listening at ' + handle.url + '\n');
    } else {
      const server = createYahooMailMcpServer(new YahooMailService(config), config);
      await server.connect(new StdioServerTransport());
      process.stdin.once('end', installShutdown(() => server.close()));
    }
  } catch (error) {
    reportError(error, config);
  }
}

function reportError(error: unknown, config?: AppConfig): void {
  process.stderr.write(createErrorSanitizer(config, process.env)(error) + '\n');
  process.exitCode = 1;
}

if (isMainModule(import.meta.url)) void main();
