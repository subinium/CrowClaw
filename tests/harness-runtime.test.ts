/**
 * v0.10.0 harness — runtime behavior: the harness settings actually reach the
 * agent (provider request, prompt order, fallback chain, presets) and
 * API-created skills survive a restart with the file store.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildSystemPrompt,
  filterAndBudgetSkills,
  resolvePromptSections,
  type ParsedSkillFile,
  type ProviderRequest,
  type ProviderResponse,
} from '@crowclaw/core';
import { FileSkillStore, InMemorySkillStore } from '@crowclaw/learning';
import { createNodeRuntime } from '../packages/runtime-node/src/index.js';
import { createRuntimeSkillStore } from '../packages/runtime-node/src/runtime-init.js';
import { withGenerationDefaults } from '../packages/runtime-node/src/agent-bootstrap.js';

const TOKEN = 'harness-runtime-token';
const auth = { authorization: `Bearer ${TOKEN}` };
beforeAll(() => { process.env.CROWCLAW_DASHBOARD_TOKEN = TOKEN; });
afterAll(() => { delete process.env.CROWCLAW_DASHBOARD_TOKEN; });

const DEFAULT_CHAT_PROMPT = 'You are CrowClaw, an AI assistant with tool-use capabilities.';

interface Call { model: string; request: ProviderRequest }

/** Fake provider family: withModel() shares the call log; models in `failing` throw. */
class FakeProvider {
  constructor(
    readonly model: string,
    readonly calls: Call[] = [],
    readonly failing: Set<string> = new Set(),
  ) {}
  getModel(): string { return this.model; }
  withModel(model: string): FakeProvider { return new FakeProvider(model, this.calls, this.failing); }
  async generate(request: ProviderRequest): Promise<ProviderResponse> {
    this.calls.push({ model: this.model, request });
    if (this.failing.has(this.model)) throw new Error(`${this.model} is down`);
    return { assistantMessage: `answer from ${this.model}` };
  }
}

function call(runtime: ReturnType<typeof createNodeRuntime>, method: string, path: string, body?: unknown) {
  return runtime.fetch(new Request(`http://localhost${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...auth },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

async function chat(runtime: ReturnType<typeof createNodeRuntime>, sessionId: string) {
  const res = await call(runtime, 'POST', `/api/sessions/${sessionId}`, { userMessage: 'hello there' });
  expect(res.status).toBe(200);
  return res.json() as Promise<{ finalResponse?: string }>;
}

describe('harness reaches the agent', () => {
  it('AgentConfig systemPrompt, name, temperature and maxTokens reach the provider request', async () => {
    const provider = new FakeProvider('gpt-4o');
    const runtime = createNodeRuntime({ provider: provider as never, configStorePath: null });
    await chat(runtime, 'before');
    expect(provider.calls[0]!.request.temperature).toBeUndefined();
    expect(provider.calls[0]!.request.systemPrompt).toContain(DEFAULT_CHAT_PROMPT);

    const saved = await call(runtime, 'POST', '/api/config/agent', {
      name: 'Corvid',
      systemPrompt: 'You are a pirate. Answer in one line.',
      temperature: 0.2,
      maxTokens: 512,
    });
    expect(saved.status).toBe(200);
    await chat(runtime, 'after');
    const request = provider.calls.at(-1)!.request;
    expect(request.temperature).toBe(0.2);
    expect(request.maxTokens).toBe(512);
    expect(request.systemPrompt).toContain('Your name is Corvid.');
    expect(request.systemPrompt).toContain('You are a pirate. Answer in one line.');
    // The operator prompt replaces the entrypoint default prompt.
    expect(request.systemPrompt).not.toContain(DEFAULT_CHAT_PROMPT);
  });

  it('prompt section order and toggles from the harness shape the system prompt', async () => {
    const provider = new FakeProvider('gpt-4o');
    const runtime = createNodeRuntime({ provider: provider as never, configStorePath: null });
    const res = await call(runtime, 'PATCH', '/api/harness', {
      ops: [
        { op: 'set', path: '/identity/systemPrompt', value: 'OPERATOR-PROMPT' },
        { op: 'move', path: '/prompt/sections', key: 'tools', to: 0 },
        { op: 'toggle', path: '/prompt/sections/runtime/enabled', value: false },
      ],
    });
    expect(res.status).toBe(200);
    await chat(runtime, 'sections');
    const prompt = provider.calls.at(-1)!.request.systemPrompt ?? '';
    expect(prompt).not.toContain('Runtime context:');
    expect(prompt.indexOf('Available tools:')).toBeLessThan(prompt.indexOf('OPERATOR-PROMPT'));
    expect(prompt.indexOf('Available tools:')).toBe(0);
  });

  it('fallback chain entries are tried in order', async () => {
    const calls: Call[] = [];
    const provider = new FakeProvider('primary-model', calls, new Set(['primary-model', 'model-b']));
    const runtime = createNodeRuntime({ provider: provider as never, configStorePath: null });
    const res = await call(runtime, 'PATCH', '/api/harness', {
      ops: [{ op: 'set', path: '/models/fallbackChain', value: ['model-b', 'model-c', 'model-d'] }],
    });
    expect(res.status).toBe(200);
    const result = await chat(runtime, 'fallbacks');
    expect(calls.map((c) => c.model)).toEqual(['primary-model', 'model-b', 'model-c']);
    expect(result.finalResponse).toBe('answer from model-c');
  });

  it('the harness primary model override routes through withModel', async () => {
    const provider = new FakeProvider('gpt-4o');
    const runtime = createNodeRuntime({ provider: provider as never, configStorePath: null });
    await call(runtime, 'PATCH', '/api/harness', { ops: [{ op: 'set', path: '/models/primary', value: 'gpt-4.1' }] });
    await chat(runtime, 'primary');
    expect(provider.calls.at(-1)!.model).toBe('gpt-4.1');
    const doc = await (await call(runtime, 'GET', '/api/harness')).json() as { models: { primary: string } };
    expect(doc.models.primary).toBe('gpt-4.1');
  });

  it('switching a config preset applies its model, extra tools and systemPromptAppend', async () => {
    const provider = new FakeProvider('gpt-4o');
    const runtime = createNodeRuntime({ provider: provider as never, configStorePath: null });
    const tools = (await (await call(runtime, 'GET', '/api/tools')).json() as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    const minimal = ['echo', 'time', 'tool.list'];
    const extra = tools.find((name) => !minimal.includes(name))!;
    expect(extra).toBeTruthy();
    // A disabled extra tool is re-enabled by the switch.
    await call(runtime, 'POST', `/api/tools/${encodeURIComponent(extra)}/toggle`, { disabled: true });

    const saved = await call(runtime, 'POST', '/api/config-presets', {
      name: 'haiku-mode',
      toolset: 'minimal',
      tools: [extra],
      model: 'model-z',
      systemPromptAppend: 'Always answer as a haiku.',
      skills: [],
      mcpServers: [],
    });
    expect(saved.status).toBe(200);
    const switched = await call(runtime, 'POST', '/api/config-presets/switch', { name: 'haiku-mode' });
    const switchBody = await switched.json() as { ok: boolean; applied: { model: string; tools: string[] } };
    expect(switchBody.applied).toMatchObject({ model: 'model-z', tools: [extra] });

    await chat(runtime, 'preset');
    const last = provider.calls.at(-1)!;
    expect(last.model).toBe('model-z');
    expect(last.request.systemPrompt).toContain('Always answer as a haiku.');
    expect(last.request.availableTools.map((t) => t.name).sort()).toEqual([...minimal, extra].sort());
  });

  it('custom toolsets register tools in the user order', async () => {
    const provider = new FakeProvider('gpt-4o');
    const runtime = createNodeRuntime({ provider: provider as never, configStorePath: null });
    const res = await call(runtime, 'PATCH', '/api/harness', {
      ops: [
        { op: 'add', path: '/tools/toolsets', value: { name: 'ordered', tools: ['tool.list', 'time', 'echo'] } },
        { op: 'set', path: '/tools/activeToolset', value: 'ordered' },
      ],
    });
    expect(res.status).toBe(200);
    await chat(runtime, 'custom-toolset');
    expect(provider.calls.at(-1)!.request.availableTools.map((t) => t.name)).toEqual(['tool.list', 'time', 'echo']);
  });

  it('withGenerationDefaults keeps explicit request values and provider capabilities', async () => {
    const provider = new FakeProvider('gpt-4o');
    const wrapped = withGenerationDefaults(provider as never, { temperature: 0.1, maxTokens: 99 }) as unknown as FakeProvider;
    expect(wrapped.getModel()).toBe('gpt-4o');
    await wrapped.generate({ messages: [], availableTools: [], temperature: 0.9 });
    expect(provider.calls[0]!.request).toMatchObject({ temperature: 0.9, maxTokens: 99 });
    const switched = wrapped.withModel('gpt-4.1');
    await switched.generate({ messages: [], availableTools: [] });
    expect(provider.calls[1]).toMatchObject({ model: 'gpt-4.1', request: { temperature: 0.1, maxTokens: 99 } });
  });
});

describe('prompt builder sections', () => {
  const tools = [{ name: 'echo', description: 'Echo', runtime: 'worker' as const, streaming: false, stateful: false, requiresWorkspace: false, requiresNetwork: false, dangerLevel: 'low' as const }];
  const input = {
    personaPrompt: 'PERSONA',
    systemPrompt: 'SYSTEM',
    basePrompt: 'BASE',
    agentPreset: { role: 'Reviewer', goal: 'Ship' },
    runtimeName: 'node',
    locale: 'en' as const,
    availableTools: tools,
  };

  it('default order is unchanged and explicit default sections are identical', () => {
    const plain = buildSystemPrompt({ ...input, systemPrompt: undefined })!;
    expect(plain.indexOf('PERSONA')).toBeLessThan(plain.indexOf('BASE'));
    expect(plain.indexOf('BASE')).toBeLessThan(plain.indexOf('Agent identity:'));
    expect(plain.indexOf('Approach:')).toBeLessThan(plain.indexOf('Available tools:'));
    expect(buildSystemPrompt({ ...input, sections: resolvePromptSections() })).toBe(buildSystemPrompt(input));
  });

  it('reorders, disables, and keeps the locked base section on', () => {
    const prompt = buildSystemPrompt({
      ...input,
      sections: [
        { id: 'tools' }, { id: 'system' }, { id: 'base', enabled: false }, { id: 'persona', enabled: false },
        { id: 'guidance', enabled: false }, { id: 'bogus' }, { id: 'tools' },
      ],
    })!;
    expect(prompt.startsWith('Available tools:')).toBe(true);
    expect(prompt).toContain('BASE');
    expect(prompt).not.toContain('PERSONA');
    expect(prompt).not.toContain('Approach:');
    // Missing sections come back after their default neighbour.
    expect(resolvePromptSections([{ id: 'tools' }, { id: 'persona' }]).map((s) => s.id))
      .toEqual(['tools', 'persona', 'system', 'base', 'agent', 'runtime', 'language', 'guidance']);
  });
});

describe('skill priority order', () => {
  const skill = (name: string, extra: Partial<ParsedSkillFile['manifest']> = {}): ParsedSkillFile => ({
    manifest: { name, description: name, triggers: [], ...extra },
    instructions: 'x'.repeat(400),
    raw: '',
  });

  it('sorts always, then pinned, then priority rank, then name', () => {
    const ordered = filterAndBudgetSkills([
      skill('alpha'),
      skill('bravo', { priority: 2 }),
      skill('charlie', { priority: 0 }),
      skill('delta', { pinned: true, priority: 5 }),
      skill('echo', { always: true }),
      skill('foxtrot', { pinned: true }),
    ]).map((s) => s.manifest.name);
    expect(ordered).toEqual(['echo', 'delta', 'foxtrot', 'charlie', 'bravo', 'alpha']);
  });

  it('priority decides which skills survive the token budget', () => {
    const kept = filterAndBudgetSkills([skill('aaa'), skill('zzz', { priority: 0 })], { maxTokenBudget: 120 })
      .map((s) => s.manifest.name);
    expect(kept).toEqual(['zzz']);
  });
});

describe('skill store persistence', () => {
  it('defaults to a file store under the data dir outside tests', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'crowclaw-skills-'));
    try {
      expect(createRuntimeSkillStore({}, dataDir, false)).toBeInstanceOf(FileSkillStore);
      expect(createRuntimeSkillStore({}, dataDir, true)).toBeInstanceOf(InMemorySkillStore);
      const explicit = new InMemorySkillStore();
      expect(createRuntimeSkillStore({ skillStore: explicit }, dataDir, false)).toBe(explicit);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('skills created through the API survive a runtime restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crowclaw-skills-'));
    try {
      const first = createNodeRuntime({ configStorePath: null, skillStore: new FileSkillStore(dir) });
      const created = await call(first, 'POST', '/api/skills', { title: 'Release Checklist', summary: 'Steps before tagging', steps: ['bump', 'tag'] });
      expect(created.status).toBe(200);

      const second = createNodeRuntime({ configStorePath: null, skillStore: new FileSkillStore(dir) });
      await new Promise((resolve) => setTimeout(resolve, 50));
      const listed = await (await call(second, 'GET', '/api/skills')).json() as { skills: Array<{ slug: string; source: string }> };
      expect(listed.skills.find((s) => s.slug === 'release-checklist')?.source).toBe('learned');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
