/**
 * v0.10.0 harness — /api/harness routes persisted through FileConfigStore,
 * POST /api/config pointer, agent config validation, and auth gating.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProviderRequest, ProviderResponse } from '@crowclaw/core';
import { createNodeRuntime } from '../packages/runtime-node/src/index.js';
import { FileConfigStore } from '../packages/runtime-node/src/config-store.js';
import type { HarnessDocument } from '../packages/runtime-node/src/harness.js';

const TOKEN = 'harness-routes-token';
const auth = { authorization: `Bearer ${TOKEN}` };

class EchoingProvider {
  async generate(_request: ProviderRequest): Promise<ProviderResponse> {
    return { assistantMessage: 'ok' };
  }
}

let dir: string;
beforeAll(() => { process.env.CROWCLAW_DASHBOARD_TOKEN = TOKEN; });
afterAll(() => { delete process.env.CROWCLAW_DASHBOARD_TOKEN; });
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

function makeRuntime() {
  dir = mkdtempSync(join(tmpdir(), 'crowclaw-harness-'));
  const configStorePath = join(dir, 'runtime-config.json');
  const runtime = createNodeRuntime({ provider: new EchoingProvider() as never, configStorePath });
  return { runtime, configStorePath };
}

function call(runtime: ReturnType<typeof createNodeRuntime>, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return runtime.fetch(new Request(`http://localhost${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...auth, ...headers },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  }));
}

async function getDoc(runtime: ReturnType<typeof createNodeRuntime>): Promise<{ doc: HarnessDocument; etag: string }> {
  const res = await call(runtime, 'GET', '/api/harness');
  expect(res.status).toBe(200);
  return { doc: await res.json() as HarnessDocument, etag: res.headers.get('etag') ?? '' };
}

async function reload(configStorePath: string): Promise<FileConfigStore> {
  const store = new FileConfigStore(configStorePath);
  await store.load();
  return store;
}

describe('/api/harness', () => {
  it('GET returns a versioned document with an ETag', async () => {
    const { runtime } = makeRuntime();
    const { doc, etag } = await getDoc(runtime);
    expect(doc.version).toBe(1);
    expect(etag).toMatch(/^"h-[0-9a-f]+"$/);
    expect(doc.tools.toolsets.filter((t) => t.builtIn).length).toBeGreaterThanOrEqual(11);
    expect(doc.skills.length).toBeGreaterThan(0);
  });

  it('PUT validates, applies atomically and persists through FileConfigStore', async () => {
    const { runtime, configStorePath } = makeRuntime();
    const { doc, etag } = await getDoc(runtime);
    doc.identity.systemPrompt = 'You are a careful release engineer.';
    doc.prompt.sections = [...doc.prompt.sections].reverse();
    doc.models.fallbackChain = ['gpt-4o-mini'];
    doc.presets = [...doc.presets].reverse();
    doc.tools.toolsets.push({ name: 'release', tools: ['echo', 'time'], builtIn: false });
    doc.tools.activeToolset = 'release';
    doc.agent.temperature = 0.3;

    const res = await call(runtime, 'PUT', '/api/harness', doc, { 'if-match': etag });
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; document: HarnessDocument; diff: { summary: string[] } };
    expect(body.ok).toBe(true);
    expect(body.diff.summary).toContain('presets: reordered');
    expect(body.diff.summary).toContain('prompt.sections: reordered');
    expect(body.document.identity.systemPrompt).toBe('You are a careful release engineer.');

    const store = await reload(configStorePath);
    expect(store.getAgentConfig().systemPrompt).toBe('You are a careful release engineer.');
    expect(store.getAgentConfig().temperature).toBe(0.3);
    expect(store.getHarnessSettings().promptSections?.[0]?.id).toBe('tools');
    expect(store.getHarnessSettings().fallbackChain).toEqual(['gpt-4o-mini']);
    expect(store.getHarnessSettings().customToolsets).toEqual([{ name: 'release', tools: ['echo', 'time'] }]);
    expect(store.getActiveToolset()).toBe('release');
    expect(store.getConfigPresets().map((p) => p.name)).toEqual(['minimal', 'data-analysis', 'code-development', 'web-research']);

    const raw = readFileSync(configStorePath, 'utf-8');
    expect(raw).not.toMatch(/sk-|apiKey": "[^"]/);
  });

  it('PUT rejects invalid documents without writing anything', async () => {
    const { runtime, configStorePath } = makeRuntime();
    const { doc } = await getDoc(runtime);
    doc.prompt.sections.find((s) => s.id === 'base')!.enabled = false;
    doc.identity.systemPrompt = 'should not be saved';
    const res = await call(runtime, 'PUT', '/api/harness', doc);
    expect(res.status).toBe(400);
    const body = await res.json() as { ok: boolean; error: { code: string }; errors: Array<{ path: string }> };
    expect(body.error.code).toBe('HARNESS_INVALID');
    expect(body.errors.map((e) => e.path)).toContain('prompt.sections[2].enabled');
    const store = await reload(configStorePath);
    expect(store.getAgentConfig().systemPrompt).toBeUndefined();
  });

  it('PUT with a stale If-Match returns 409', async () => {
    const { runtime } = makeRuntime();
    const { doc, etag } = await getDoc(runtime);
    await call(runtime, 'PATCH', '/api/harness', { ops: [{ op: 'set', path: '/identity/name', value: 'Other tab' }] });
    const res = await call(runtime, 'PUT', '/api/harness', doc, { 'if-match': etag });
    expect(res.status).toBe(409);
  });

  it('PATCH applies ops and persists', async () => {
    const { runtime, configStorePath } = makeRuntime();
    const res = await call(runtime, 'PATCH', '/api/harness', {
      ops: [
        { op: 'move', path: '/presets', key: 'minimal', to: 0 },
        { op: 'toggle', path: '/prompt/sections/guidance/enabled', value: false },
        { op: 'set', path: '/agent/maxTokens', value: 1024 },
      ],
    });
    expect(res.status).toBe(200);
    const store = await reload(configStorePath);
    expect(store.getConfigPresets()[0]?.name).toBe('minimal');
    expect(store.getHarnessSettings().promptSections?.find((s) => s.id === 'guidance')?.enabled).toBe(false);
    expect(store.getAgentConfig().maxTokens).toBe(1024);

    const bad = await call(runtime, 'PATCH', '/api/harness', { ops: [{ op: 'toggle', path: '/identity/name' }] });
    expect(bad.status).toBe(400);
    expect((await bad.json() as { error: { code: string } }).error.code).toBe('HARNESS_PATCH_INVALID');
  });

  it('validate returns errors and a diff without applying', async () => {
    const { runtime } = makeRuntime();
    const { doc } = await getDoc(runtime);
    const invalid = await call(runtime, 'POST', '/api/harness/validate', { ...doc, version: 9 });
    const invalidBody = await invalid.json() as { valid: boolean; errors: Array<{ path: string }> };
    expect(invalid.status).toBe(200);
    expect(invalidBody.valid).toBe(false);
    expect(invalidBody.errors[0]?.path).toBe('version');

    doc.identity.name = 'Preview';
    const ok = await call(runtime, 'POST', '/api/harness/validate', doc);
    const okBody = await ok.json() as { valid: boolean; diff: { summary: string[] } };
    expect(okBody.valid).toBe(true);
    expect(okBody.diff.summary).toEqual(['identity.name: "" -> "Preview"']);
    expect((await getDoc(runtime)).doc.identity.name).toBe('');
  });

  it('export is an attachment that import round-trips; dryRun reports the diff only', async () => {
    const { runtime } = makeRuntime();
    const exported = await call(runtime, 'GET', '/api/harness/export');
    expect(exported.status).toBe(200);
    expect(exported.headers.get('content-disposition')).toMatch(/^attachment; filename="crowclaw-harness-\d{4}-\d{2}-\d{2}\.json"$/);
    const doc = JSON.parse(await exported.text()) as HarnessDocument;

    doc.identity.systemPrompt = 'Imported prompt';
    const dry = await call(runtime, 'POST', '/api/harness/import?dryRun=1', doc);
    const dryBody = await dry.json() as { dryRun: boolean; diff: { summary: string[] } };
    expect(dryBody.dryRun).toBe(true);
    expect(dryBody.diff.summary).toEqual(['identity.systemPrompt: "" -> "Imported prompt"']);
    expect((await getDoc(runtime)).doc.identity.systemPrompt).toBe('');

    const applied = await call(runtime, 'POST', '/api/harness/import', doc);
    expect(applied.status).toBe(200);
    expect((await getDoc(runtime)).doc.identity.systemPrompt).toBe('Imported prompt');

    const garbage = await call(runtime, 'POST', '/api/harness/import', '{not json');
    expect(garbage.status).toBe(400);
  });

  it('mutations require the dashboard token when one is configured', async () => {
    const { runtime } = makeRuntime();
    const res = await runtime.fetch(new Request('http://localhost/api/harness', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }));
    expect(res.status).toBe(401);
    const read = await runtime.fetch(new Request('http://localhost/api/harness'));
    expect(read.status).toBe(401);
  });
});

describe('config routes', () => {
  it('POST /api/config returns 501 pointing at /api/harness (blocked fields still 403)', async () => {
    const { runtime } = makeRuntime();
    const res = await call(runtime, 'POST', '/api/config', { activeToolset: 'web' });
    expect(res.status).toBe(501);
    const body = await res.json() as { see: string; error: { code: string } };
    expect(body.see).toBe('/api/harness');
    expect(body.error.code).toBe('NOT_IMPLEMENTED');
    const blocked = await call(runtime, 'POST', '/api/config', { apiKey: 'sk-nope' });
    expect(blocked.status).toBe(403);
  });

  it('POST /api/config/agent whitelists fields and checks ranges', async () => {
    const { runtime, configStorePath } = makeRuntime();
    const unknown = await call(runtime, 'POST', '/api/config/agent', { madeUp: true });
    expect(unknown.status).toBe(400);
    const range = await call(runtime, 'POST', '/api/config/agent', { temperature: 5, maxToolIterations: 2.5 });
    expect(range.status).toBe(400);
    const errors = (await range.json() as { errors: Array<{ field: string }> }).errors.map((e) => e.field);
    expect(errors).toEqual(['temperature', 'maxToolIterations']);

    // The settings form sends maxTokens 0 for an emptied input: treated as "unset".
    const ok = await call(runtime, 'POST', '/api/config/agent', { name: 'Corvid', temperature: 0.5, maxTokens: 0, maxToolIterations: 8 });
    expect(ok.status).toBe(200);
    const config = (await ok.json() as { config: Record<string, unknown> }).config;
    expect(config).toMatchObject({ name: 'Corvid', temperature: 0.5, maxToolIterations: 8 });
    expect(config).not.toHaveProperty('maxTokens');
    const store = await reload(configStorePath);
    expect(store.getAgentConfig().name).toBe('Corvid');
  });

  it('FileConfigStore drops unknown agentConfig fields from older files', async () => {
    dir = mkdtempSync(join(tmpdir(), 'crowclaw-harness-'));
    const path = join(dir, 'runtime-config.json');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(path, JSON.stringify({
      agentConfig: { maxToolIterations: 9, junk: 'x', temperature: 'hot' },
      configPresets: [{ name: 'only-one', createdAt: 'a', updatedAt: 'a' }],
    }));
    const store = await reload(path);
    expect(store.getAgentConfig()).not.toHaveProperty('junk');
    expect(store.getAgentConfig()).not.toHaveProperty('temperature');
    expect(store.getAgentConfig().maxToolIterations).toBe(9);
    // The file's preset list is authoritative: deleted defaults stay deleted.
    expect(store.getConfigPresets().map((p) => p.name)).toEqual(['only-one']);
  });
});
