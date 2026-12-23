/**
 * v0.10.0 — runtime-node defers loading the embedded MCP/ACP servers and the
 * code-bridge route chain (@crowclaw/sandbox-executor) until first use.
 *
 * The first block checks the routes behave as before through the lazy path;
 * the second checks, in a fresh Node process against the built dist, that
 * importing and constructing the runtime does not load those modules.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createNodeRuntime } from '../packages/runtime-node/src/index.js';
import { routePaths } from '../packages/runtime-node/src/route-paths.js';

const ROOT = resolve(__dirname, '..');

describe('lazy-loaded runtime-node routes', () => {
  it('serves embedded MCP and ACP endpoints from one lazily created server pair', async () => {
    const runtime = createNodeRuntime({ configStorePath: null });

    const tools = await runtime.fetch(new Request(`http://localhost${routePaths.mcp.serverTools}`));
    expect(tools.status).toBe(200);
    const toolsBody = (await tools.json()) as { tools: Array<{ name: string }> };
    expect(toolsBody.tools.map((t) => t.name)).toContain('crowclaw.chat');

    const info = await runtime.fetch(new Request(`http://localhost${routePaths.acp.info}`));
    expect(info.status).toBe(200);
    expect(JSON.stringify(await info.json())).toContain('CrowClaw ACP');

    // ACP session state lives on the server instance, so a session created
    // through one request must be visible to the next.
    const created = await runtime.fetch(new Request(`http://localhost${routePaths.acp.sessions}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'lazy-load check' }),
    }));
    expect(created.status).toBe(200);
    const listed = await runtime.fetch(new Request(`http://localhost${routePaths.acp.sessions}`));
    expect(JSON.stringify(await listed.json())).toContain('lazy-load check');

    const rpc = await runtime.fetch(new Request(`http://localhost${routePaths.mcp.serverRequest}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }));
    expect(rpc.status).toBe(200);
    expect(JSON.stringify(await rpc.json())).toContain('crowclaw.chat');
  });

  it('serves code-bridge routes through the lazily imported handler', async () => {
    const runtime = createNodeRuntime({ configStorePath: null });
    const capabilities = await runtime.fetch(new Request(`http://localhost${routePaths.code.bridgeCapabilities}`));
    expect(capabilities.status).toBe(200);
    const body = (await capabilities.json()) as { directToolAliases?: Record<string, string> };
    expect(body.directToolAliases).toBeDefined();

    const exec = await runtime.fetch(new Request(`http://localhost${routePaths.code.exec}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ language: 'javascript', code: '1 + 1', toolBridge: true }),
    }));
    expect(exec.status).toBe(200);
    expect(JSON.stringify(await exec.json())).toContain('bridgeArtifacts');
  });
});

// `module.registerHooks` (Node >= 22.15) runs resolve hooks in-thread, so the
// child can report what it loaded without racing the off-thread hook worker.
const hasSyncHooks = typeof (await import('node:module') as { registerHooks?: unknown }).registerHooks === 'function';

describe('runtime-node startup module graph', () => {
  it.skipIf(!hasSyncHooks)('does not load the embedded protocol servers or sandbox-executor until needed', () => {
    const script = [
      `import { registerHooks } from 'node:module';`,
      `const seen = [];`,
      `registerHooks({ resolve(specifier, context, next) { const r = next(specifier, context); seen.push(r.url); return r; } });`,
      `const { createNodeRuntime } = await import('@crowclaw/runtime-node');`,
      `const imported = seen.length;`,
      `const runtime = createNodeRuntime({ configStorePath: null });`,
      `const startup = seen.length;`,
      `const acp = await runtime.fetch(new Request('http://localhost/api/acp/info'));`,
      `const bridge = await runtime.fetch(new Request('http://localhost/api/code/bridge/capabilities'));`,
      `process.stdout.write(JSON.stringify({ imported: seen.slice(0, imported), startup: seen.slice(0, startup), later: seen.slice(startup), status: [acp.status, bridge.status] }));`,
      `process.exit(0);`,
    ].join('\n');
    const dataDir = mkdtempSync(join(tmpdir(), 'crowclaw-lazy-load-'));
    let result: ReturnType<typeof spawnSync<string>>;
    try {
      result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: ROOT,
        encoding: 'utf8',
        env: { ...process.env, CROWCLAW_DASHBOARD_TOKEN: '', CROWCLAW_DATA_DIR: dataDir },
        timeout: 60_000,
      });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
    expect(result.status, result.stderr.slice(-2000)).toBe(0);
    const report = JSON.parse(result.stdout.slice(result.stdout.indexOf('{"imported"'))) as { imported: string[]; startup: string[]; later: string[]; status: number[] };
    expect(report.status).toEqual([200, 200]);
    const startup = report.startup.join('\n');
    const later = report.later.join('\n');
    expect(startup).toContain('packages/runtime-node/dist/index.js');
    // Importing the package never pulls in the BPE tables (providers construct
    // may start a background load, so only the import phase is checked).
    expect(report.imported.join('\n')).not.toContain('gpt-tokenizer');
    for (const lazy of ['mcp-acp-embed.js', 'bridge-routes.js', 'packages/sandbox-executor/', 'packages/acp/', 'packages/mcp-server/']) {
      expect(startup, `${lazy} loaded at startup`).not.toContain(lazy);
    }
    // ...and they do load once the routes are hit.
    for (const lazy of ['mcp-acp-embed.js', 'bridge-routes.js', 'packages/sandbox-executor/', 'packages/acp/', 'packages/mcp-server/']) {
      expect(later, `${lazy} not loaded on first use`).toContain(lazy);
    }
  });
});
