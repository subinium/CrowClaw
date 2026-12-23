/**
 * Local Node.js HTTP server for CrowClaw runtime-node.
 * Mocks @cloudflare/* so the runtime loads outside Workers, serves /docs/*
 * assets, and delegates everything else (HTTP, SSE, /ws) to the shared Node
 * host adapter.
 * Usage: CROWCLAW_DASHBOARD_TOKEN=your-token node scripts/serve-local.mjs
 */

import { createRequire, register } from 'node:module';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';

// Mock @cloudflare/sandbox before anything imports it (CJS + ESM paths).
const require = createRequire(import.meta.url);
globalThis.__cloudflare_sandbox_mock = {
  Sandbox: class Sandbox {},
  proxyToSandbox: async () => null,
  getSandbox: () => ({ exec: () => {} }),
};
const Module = require('node:module');
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@cloudflare/sandbox' || request.includes('@cloudflare/sandbox')) {
    return globalThis.__cloudflare_sandbox_mock;
  }
  if (request === '@cloudflare/containers' || request.includes('@cloudflare/containers')) {
    return { Container: class Container {} };
  }
  return origLoad.apply(this, arguments);
};
register('./mock-cloudflare-loader.mjs', import.meta.url);

const { createNodeRuntime, serveNode, closeOnSignals } = await import('../packages/runtime-node/dist/index.js');

// Sensible OpenRouter defaults when only the key is present.
if (process.env.OPENROUTER_API_KEY && !process.env.OPENROUTER_MODEL) {
  process.env.OPENROUTER_MODEL = 'openai/gpt-4o-mini';
}
if (process.env.OPENROUTER_API_KEY && !process.env.OPENROUTER_BASE_URL) {
  process.env.OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
}

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const port = Number.parseInt(process.env.PORT ?? '3333', 10);
const host = process.env.HOST ?? '127.0.0.1';
const runtime = createNodeRuntime({
  workingDirectory: process.cwd(),
  version: pkg.version,
  hostname: host,
});

const MIME_TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.gif': 'image/gif',
  '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json',
};
const docsRoot = resolve(process.cwd(), 'docs');

/** Static /docs/* assets (logo, hero, ...), confined to the docs directory. */
async function serveDocs(req, res) {
  if (req.method !== 'GET') return false;
  const { pathname } = new URL(req.url ?? '/', 'http://localhost');
  if (!pathname.startsWith('/docs/')) return false;
  const filePath = resolve(docsRoot, '.' + decodeURIComponent(pathname.slice('/docs'.length)));
  if (filePath !== docsRoot && !filePath.startsWith(docsRoot + sep)) {
    res.writeHead(404);
    res.end('Not found');
    return true;
  }
  try {
    const data = await readFile(filePath);
    res.writeHead(200, {
      'content-type': MIME_TYPES[extname(filePath)] ?? 'application/octet-stream',
      'cache-control': 'public, max-age=3600',
    });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
  return true;
}

const server = await serveNode(runtime, {
  port,
  hostname: host,
  onRequest: serveDocs,
  log: (message) => console.error(message),
});

const base = `http://${host === '0.0.0.0' ? 'localhost' : host}:${server.port}`;
console.log(`CrowClaw v${pkg.version} running at ${base}`);
console.log(`Dashboard token: ${process.env.CROWCLAW_DASHBOARD_TOKEN ? 'SET' : 'NOT SET (open access on localhost)'}`);
console.log(`Working directory: ${process.cwd()}`);
console.log('');
console.log('Try:');
console.log(`  curl ${base}/health`);
console.log(`  curl ${base}/`);
if (process.env.CROWCLAW_DASHBOARD_TOKEN) {
  console.log(`  curl -H "Authorization: Bearer $CROWCLAW_DASHBOARD_TOKEN" ${base}/api/tools`);
}

await closeOnSignals(server, { timeoutMs: 10_000, log: (message) => console.log(message) });
process.exit(0);
