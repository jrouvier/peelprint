#!/usr/bin/env node
// peelprint-mcp: the PeelPrint MCP server.
//
//   peelprint-mcp                         stdio (Claude Desktop, Claude Code)
//   peelprint-mcp --http [--port 8765]    Streamable HTTP on 127.0.0.1:8765/mcp
//
// Settings (flags win over the environment):
//   --url URL              PEELPRINT_URL            the PeelPrint server (default http://127.0.0.1:8080)
//                          PEELPRINT_USER / PEELPRINT_PASSWORD   its basic-auth credentials, if any
//   --allow-print          PEELPRINT_MCP_ALLOW_PRINT=1           register print_label and print_queue
//   --http                 PEELPRINT_MCP_TRANSPORT=http
//   --host HOST            PEELPRINT_MCP_HOST       HTTP bind address (default 127.0.0.1)
//   --port PORT            PEELPRINT_MCP_PORT       HTTP port (default 8765)
//   --allowed-hosts a,b    PEELPRINT_MCP_ALLOWED_HOSTS   Host names the HTTP transport answers to
//                          PEELPRINT_MCP_TOKEN      require "Authorization: Bearer <token>" over HTTP

import { createServer as createHttpServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { parseArgs } from 'node:util';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { NodeStreamableHTTPServerTransport, hostHeaderValidation, localhostHostValidation } from '@modelcontextprotocol/node';
import { PeelPrintClient } from './peelprint.js';
import { createServer, VERSION } from './server.js';
import { loadCore } from './renderer.js';

const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v ?? '').trim());

export function settings(argv = process.argv.slice(2), env = process.env) {
  const { values } = parseArgs({
    args: argv,
    options: {
      url: { type: 'string' },
      'allow-print': { type: 'boolean' },
      http: { type: 'boolean' },
      host: { type: 'string' },
      port: { type: 'string' },
      'allowed-hosts': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean' },
    },
    strict: true,
  });
  return {
    help: values.help,
    version: values.version,
    url: values.url ?? env.PEELPRINT_URL ?? 'http://127.0.0.1:8080',
    user: env.PEELPRINT_USER ?? null,
    password: env.PEELPRINT_PASSWORD ?? null,
    allowPrint: Boolean(values['allow-print']) || truthy(env.PEELPRINT_MCP_ALLOW_PRINT),
    http: Boolean(values.http) || env.PEELPRINT_MCP_TRANSPORT === 'http',
    host: values.host ?? env.PEELPRINT_MCP_HOST ?? '127.0.0.1',
    port: Number(values.port ?? env.PEELPRINT_MCP_PORT ?? 8765),
    allowedHosts: (values['allowed-hosts'] ?? env.PEELPRINT_MCP_ALLOWED_HOSTS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    token: env.PEELPRINT_MCP_TOKEN || null,
  };
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

/** Start the Streamable HTTP transport. Resolves to the node:http server. */
export async function serveHttp(opts) {
  const client = new PeelPrintClient(opts);
  await loadCore();
  // DNS rebinding defence: only answer to known Host names.
  const validateHost = opts.allowedHosts.length
    ? hostHeaderValidation(['localhost', '127.0.0.1', '[::1]', ...opts.allowedHosts])
    : localhostHostValidation();
  if (!LOOPBACK.has(opts.host) && !opts.allowedHosts.length) {
    console.error(`peelprint-mcp: listening on ${opts.host} but only localhost Host names are accepted; pass --allowed-hosts`);
  }
  const expected = opts.token ? Buffer.from(`Bearer ${opts.token}`) : null;
  const http = createHttpServer(async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found: the MCP endpoint is /mcp\n');
      return;
    }
    if (!validateHost(req, res)) return;
    // Browsers send Origin; a page on another site must not drive this server.
    const origin = req.headers.origin;
    if (origin) {
      let host = null;
      try { host = new URL(origin).host; } catch { /* refused below */ }
      if (host !== req.headers.host) {
        res.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'cross-origin request refused' }));
        return;
      }
    }
    if (expected) {
      const got = Buffer.from(req.headers.authorization ?? '');
      if (got.length !== expected.length || !timingSafeEqual(got, expected)) {
        res.writeHead(401, { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer' }).end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
    }
    // Stateless: a fresh server and transport per request.
    try {
      const server = await createServer({ client, allowPrint: opts.allowPrint });
      const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => { transport.close(); server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (e) {
      console.error('peelprint-mcp:', e);
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'internal error' }));
    }
  });
  await new Promise((resolve, reject) => {
    http.once('error', reject);
    http.listen(opts.port, opts.host, resolve);
  });
  return http;
}

export async function serveStdio(opts) {
  const client = new PeelPrintClient(opts);
  const server = await createServer({ client, allowPrint: opts.allowPrint });
  await server.connect(new StdioServerTransport());
  return server;
}

const HELP = `peelprint-mcp ${VERSION}: an MCP server for PeelPrint

Usage: peelprint-mcp [--url URL] [--allow-print] [--http [--host H] [--port P] [--allowed-hosts a,b]]

Without --http it speaks MCP on stdin/stdout. See the README (MCP server) for
every setting and a Claude Desktop / Claude Code configuration example.
`;

async function main() {
  let opts;
  try {
    opts = settings();
  } catch (e) {
    console.error(`peelprint-mcp: ${e.message}\n\n${HELP}`);
    process.exit(2);
  }
  if (opts.help) {
    process.stdout.write(HELP);
    return;
  }
  if (opts.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  const mode = opts.allowPrint ? 'queue and print' : 'queue only';
  if (opts.http) {
    const http = await serveHttp(opts);
    const { port } = http.address();
    console.error(`peelprint-mcp: http://${opts.host.includes(':') ? `[${opts.host}]` : opts.host}:${port}/mcp -> ${opts.url} (${mode})`);
    const stop = () => http.close(() => process.exit(0));
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  } else {
    await serveStdio(opts);
    console.error(`peelprint-mcp: stdio -> ${opts.url} (${mode})`);
  }
}

const invoked = (() => {
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();
if (invoked) {
  main().catch((e) => {
    console.error('peelprint-mcp:', e.message);
    process.exit(1);
  });
}
