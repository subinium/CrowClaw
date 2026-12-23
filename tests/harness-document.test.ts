/**
 * v0.10.0 harness — document model: build, validate (errors/warnings),
 * normalize, diff, PATCH ops, and minimal persistence of defaults.
 */
import { describe, expect, it } from 'vitest';
import { RuntimeConfigStore } from '../packages/runtime-node/src/config-store.js';
import {
  applyHarnessDocument,
  applyHarnessOps,
  buildHarnessDocument,
  diffHarnessDocuments,
  validateHarnessDocument,
  type HarnessDeps,
  type HarnessDocument,
} from '../packages/runtime-node/src/harness.js';

const TOOLS = ['echo', 'time', 'tool.list', 'web.search', 'web.fetch', 'workspace.read'];
const SKILLS = [
  { slug: 'web-research', name: 'Web Research', source: 'builtin', always: false },
  { slug: 'code-review', name: 'Code Review', source: 'builtin', always: false },
  { slug: 'debug-error', name: 'Debug Error', source: 'learned', always: false },
  { slug: 'house-rules', name: 'House Rules', source: 'local', always: true },
];

function makeDeps(store = new RuntimeConfigStore()): HarnessDeps & { toggled: Array<[string, boolean]> } {
  const toggled: Array<[string, boolean]> = [];
  return {
    configStore: store,
    listSkills: () => SKILLS,
    listToolNames: () => TOOLS,
    listBuiltInToolsets: () => [
      { name: 'minimal', description: 'Core', toolNames: ['echo', 'time', 'tool.list'] },
      { name: 'research', description: 'Web', toolNames: ['web.search', 'web.fetch'] },
    ],
    defaultPrimaryModel: () => 'gpt-4o',
    setSkillEnabled: (slug, enabled) => { toggled.push([slug, enabled]); },
    toggled,
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe('harness document: build', () => {
  it('describes the default runtime with no stored harness settings', () => {
    const doc = buildHarnessDocument(makeDeps());
    expect(doc.version).toBe(1);
    expect(doc.prompt.sections.map((s) => s.id)).toEqual(['persona', 'system', 'base', 'agent', 'runtime', 'language', 'guidance', 'tools']);
    expect(doc.prompt.sections.find((s) => s.id === 'base')?.locked).toBe(true);
    expect(doc.models).toEqual({ primary: 'gpt-4o', fallbackChain: [] });
    // always-on first, then by name; no custom order means priority null
    expect(doc.skills.map((s) => s.slug)).toEqual(['house-rules', 'code-review', 'debug-error', 'web-research']);
    expect(doc.skills.every((s) => s.priority === null)).toBe(true);
    expect(doc.tools.toolsets.map((t) => [t.name, t.builtIn])).toEqual([['minimal', true], ['research', true]]);
    expect(doc.presets.map((p) => p.name)).toEqual(['web-research', 'code-development', 'data-analysis', 'minimal']);
    expect(doc.agent.requireApprovalForDangerousTools).toBe(true);
    expect(doc.agent.temperature).toBeNull();
  });

  it('never includes provider secrets', () => {
    const store = new RuntimeConfigStore();
    store.setProviderConfig({
      primary: { name: 'p', provider: 'openai', model: 'gpt-4o', apiKey: 'sk-primary-secret' },
      fallback: { name: 'f', provider: 'anthropic', model: 'claude-sonnet-4', apiKey: 'sk-fallback-secret' },
      fast: { name: 'fast', provider: 'openai', model: 'gpt-4o-mini', apiKey: 'sk-fast-secret' },
    });
    store.saveMcpServer({ name: 'github', command: 'npx', args: [], env: { GITHUB_TOKEN: 'ghp_secret' }, custom: true });
    const doc = buildHarnessDocument(makeDeps(store));
    const text = JSON.stringify(doc);
    expect(text).not.toContain('secret');
    expect(doc.models.fallbackChain).toEqual(['fallback']);
    expect(doc.models.fast).toBe('gpt-4o-mini');
    expect(doc.mcp).toEqual([{ name: 'github', enabled: true, order: 0 }]);
  });
});

describe('harness document: validate', () => {
  it('round-trips: the built document is valid and diffs to nothing', () => {
    const deps = makeDeps();
    const doc = buildHarnessDocument(deps);
    const result = validateHarnessDocument(clone(doc), deps);
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
    expect(diffHarnessDocuments(doc, result.document!).changes).toEqual([]);
  });

  it('reports structural errors with paths', () => {
    const deps = makeDeps();
    const doc = clone(buildHarnessDocument(deps)) as unknown as Record<string, unknown>;
    doc.version = 2;
    doc.extra = true;
    delete doc.mcp;
    const result = validateHarnessDocument(doc, deps);
    expect(result.valid).toBe(false);
    const paths = result.errors.map((e) => e.path);
    expect(paths).toContain('version');
    expect(paths).toContain('extra');
    expect(paths).toContain('mcp');
  });

  it('rejects disabling the locked base section, bad agent values and unknown fields', () => {
    const deps = makeDeps();
    const doc = clone(buildHarnessDocument(deps));
    doc.prompt.sections.find((s) => s.id === 'base')!.enabled = false;
    (doc.agent as unknown as Record<string, unknown>).temperature = 3;
    (doc.agent as unknown as Record<string, unknown>).maxToolIterations = 0;
    (doc.agent as unknown as Record<string, unknown>).bogus = 1;
    (doc.identity as unknown as Record<string, unknown>).nickname = 'x';
    const result = validateHarnessDocument(doc, deps);
    const paths = result.errors.map((e) => e.path);
    expect(paths).toContain('prompt.sections[2].enabled');
    expect(paths).toContain('agent.temperature');
    expect(paths).toContain('agent.maxToolIterations');
    expect(paths).toContain('agent.bogus');
    expect(paths).toContain('identity.nickname');
  });

  it('protects built-in toolsets and checks references', () => {
    const deps = makeDeps();
    const doc = clone(buildHarnessDocument(deps));
    doc.tools.toolsets[0]!.tools = ['echo'];
    doc.tools.activeToolset = 'does-not-exist';
    doc.skills.push({ ...doc.skills[0]! });
    doc.presets[0]!.name = 'bad name!';
    doc.activePreset = 'nope';
    const result = validateHarnessDocument(doc, deps);
    const messages = result.errors.map((e) => `${e.path} ${e.message}`).join('\n');
    expect(messages).toMatch(/tools\.toolsets\[0\]\.tools .*read-only/);
    expect(messages).toMatch(/tools\.activeToolset .*Unknown toolset/);
    expect(messages).toMatch(/skills\[4\]\.slug .*Duplicate/);
    expect(messages).toMatch(/presets\[0\]\.name/);
    expect(messages).toMatch(/activePreset/);
  });

  it('warns (not errors) on unknown skills, tools and ignored positional fields', () => {
    const deps = makeDeps();
    const doc = clone(buildHarnessDocument(deps));
    doc.skills.push({ slug: 'future-skill', name: 'Future', source: 'local', enabled: true, pinned: false, priority: 7 });
    doc.tools.toolsets.push({ name: 'mine', tools: ['echo', 'not-a-tool'], builtIn: false });
    doc.tools.disabled = ['ghost-tool'];
    const result = validateHarnessDocument(doc, deps);
    expect(result.valid).toBe(true);
    const warned = result.warnings.map((w) => w.path);
    expect(warned).toContain('skills[4].slug');
    expect(warned).toContain('skills');
    expect(warned).toContain('tools.toolsets[2].tools[1]');
    expect(warned).toContain('tools.disabled[0]');
    expect(result.document!.tools.disabled).toEqual([]);
  });

  it('normalizes skills: always first, pinned next, then array order', () => {
    const deps = makeDeps();
    const doc = clone(buildHarnessDocument(deps));
    const bySlug = Object.fromEntries(doc.skills.map((s) => [s.slug, s]));
    doc.skills = [bySlug['web-research']!, bySlug['house-rules']!, bySlug['debug-error']!, { ...bySlug['code-review']!, pinned: true }];
    const result = validateHarnessDocument(doc, deps);
    expect(result.document!.skills.map((s) => s.slug)).toEqual(['house-rules', 'code-review', 'web-research', 'debug-error']);
    expect(result.document!.skills.map((s) => s.priority)).toEqual([0, 1, 2, 3]);
  });

  it('warns when requireApprovalForDangerousTools is turned off', () => {
    const deps = makeDeps();
    const doc = clone(buildHarnessDocument(deps));
    doc.agent.requireApprovalForDangerousTools = false;
    const result = validateHarnessDocument(doc, deps);
    expect(result.valid).toBe(true);
    expect(result.warnings.some((w) => /CROWCLAW_ALLOW_UNGATED_TOOLS/.test(w.message))).toBe(true);
  });
});

describe('harness document: apply', () => {
  it('stores nothing for an unchanged default document', async () => {
    const deps = makeDeps();
    const doc = validateHarnessDocument(clone(buildHarnessDocument(deps)), deps).document!;
    await applyHarnessDocument(doc, deps);
    expect(deps.configStore.getHarnessSettings()).toEqual({});
    expect(buildHarnessDocument(deps)).toEqual(doc);
  });

  it('persists ordering, toggles, custom toolsets and presets; rebuild matches', async () => {
    const deps = makeDeps();
    const doc = clone(buildHarnessDocument(deps));
    doc.identity = { name: 'Corvid', systemPrompt: 'You are terse.' };
    const tools = doc.prompt.sections.findIndex((s) => s.id === 'tools');
    const [toolSection] = doc.prompt.sections.splice(tools, 1);
    doc.prompt.sections.unshift(toolSection!);
    doc.prompt.sections.find((s) => s.id === 'runtime')!.enabled = false;
    doc.models.primary = 'gpt-4.1';
    doc.models.fallbackChain = ['gpt-4o-mini', 'anthropic:claude-sonnet-4'];
    doc.skills = [...doc.skills].reverse();
    doc.skills.find((s) => s.slug === 'debug-error')!.enabled = false;
    doc.tools.toolsets.push({ name: 'focus', description: 'Two tools', tools: ['web.fetch', 'echo'], builtIn: false });
    doc.tools.activeToolset = 'focus';
    doc.tools.disabled = ['time'];
    doc.presets = [doc.presets[3]!, doc.presets[0]!, { ...doc.presets[1]!, name: 'code-dev-copy', model: 'gpt-4.1-mini', systemPromptAppend: 'Prefer small diffs.' }];
    doc.activePreset = 'code-dev-copy';
    doc.agent.temperature = 0.2;
    doc.agent.maxTokens = 2048;

    const result = validateHarnessDocument(doc, deps);
    expect(result.errors).toEqual([]);
    await applyHarnessDocument(result.document!, deps);

    const store = deps.configStore;
    const settings = store.getHarnessSettings();
    expect(settings.promptSections?.[0]).toEqual({ id: 'tools', enabled: true });
    expect(settings.promptSections?.find((s) => s.id === 'runtime')?.enabled).toBe(false);
    expect(settings.primaryModel).toBe('gpt-4.1');
    expect(settings.fallbackChain).toEqual(['gpt-4o-mini', 'anthropic:claude-sonnet-4']);
    expect(settings.customToolsets).toEqual([{ name: 'focus', description: 'Two tools', tools: ['web.fetch', 'echo'] }]);
    expect(store.getActiveToolset()).toBe('focus');
    expect(store.getDisabledTools()).toEqual(['time']);
    expect(store.isSkillEnabled('debug-error')).toBe(false);
    expect(deps.toggled).toEqual([['debug-error', false]]);
    expect(store.getConfigPresets().map((p) => p.name)).toEqual(['minimal', 'web-research', 'code-dev-copy']);
    expect(store.getActiveConfigPresetName()).toBe('code-dev-copy');
    expect(store.getAgentConfig()).toMatchObject({ name: 'Corvid', systemPrompt: 'You are terse.', temperature: 0.2, maxTokens: 2048 });

    const rebuilt = buildHarnessDocument(deps);
    expect(diffHarnessDocuments(result.document!, rebuilt).changes).toEqual([]);
  });

  it('clears optional identity/agent fields with empty strings and null', async () => {
    const deps = makeDeps();
    deps.configStore.setAgentConfig({ name: 'Old', systemPrompt: 'Old prompt', temperature: 1 });
    const doc = clone(buildHarnessDocument(deps));
    doc.identity = { name: '', systemPrompt: '' };
    doc.agent.temperature = null;
    await applyHarnessDocument(validateHarnessDocument(doc, deps).document!, deps);
    const agent = deps.configStore.getAgentConfig();
    expect(agent.name).toBeUndefined();
    expect(agent.systemPrompt).toBeUndefined();
    expect(agent.temperature).toBeUndefined();
  });
});

describe('harness document: diff', () => {
  it('summarizes keyed-list changes as add/remove/field/reorder', () => {
    const deps = makeDeps();
    const before = buildHarnessDocument(deps);
    const after: HarnessDocument = clone(before);
    after.presets = [after.presets[1]!, after.presets[0]!, after.presets[2]!];
    after.presets[2]!.model = 'gpt-4.1';
    after.skills = after.skills.filter((s) => s.slug !== 'web-research');
    after.identity.systemPrompt = 'Hi';
    const diff = diffHarnessDocuments(before, after);
    expect(diff.summary).toContain('presets: reordered');
    expect(diff.summary).toContain('presets: removed "minimal"');
    expect(diff.summary).toContain('presets.data-analysis.model: null -> "gpt-4.1"');
    expect(diff.summary).toContain('skills: removed "web-research"');
    expect(diff.summary).toContain('identity.systemPrompt: "" -> "Hi"');
  });
});

describe('harness document: PATCH ops', () => {
  it('moves, toggles, sets, adds and removes by key', () => {
    const doc = buildHarnessDocument(makeDeps());
    const result = applyHarnessOps(doc, [
      { op: 'move', path: '/presets', key: 'minimal', to: 0 },
      { op: 'toggle', path: '/skills/web-research/pinned' },
      { op: 'toggle', path: '/prompt/sections/guidance/enabled', value: false },
      { op: 'set', path: '/identity/systemPrompt', value: 'Be brief.' },
      { op: 'add', path: '/models/fallbackChain', value: 'openrouter:anthropic/claude-3.5-haiku' },
      { op: 'remove', path: '/presets/data-analysis' },
    ]);
    expect(result.errors).toEqual([]);
    const next = result.document as HarnessDocument;
    expect(next.presets.map((p) => p.name)).toEqual(['minimal', 'web-research', 'code-development']);
    expect(next.skills.find((s) => s.slug === 'web-research')?.pinned).toBe(true);
    expect(next.prompt.sections.find((s) => s.id === 'guidance')?.enabled).toBe(false);
    expect(next.identity.systemPrompt).toBe('Be brief.');
    expect(next.models.fallbackChain).toEqual(['openrouter:anthropic/claude-3.5-haiku']);
    // escaped "/" inside a key (RFC 6901 ~1)
    const removed = applyHarnessOps(next, [{ op: 'remove', path: '/models/fallbackChain/openrouter:anthropic~1claude-3.5-haiku' }]);
    expect((removed.document as HarnessDocument).models.fallbackChain).toEqual([]);
    // the input document is not mutated
    expect(doc.presets[0]!.name).toBe('web-research');
  });

  it('reports bad ops with their index', () => {
    const doc = buildHarnessDocument(makeDeps());
    const result = applyHarnessOps(doc, [
      { op: 'toggle', path: '/identity/systemPrompt' },
      { op: 'move', path: '/presets', key: 'missing', to: 0 },
      { op: 'explode', path: '/skills' },
      { op: 'set', path: 'no-slash', value: 1 },
    ]);
    expect(result.ok).toBe(false);
    expect(result.errors.map((e) => e.path)).toEqual(['ops[0].path', 'ops[1]', 'ops[2].op', 'ops[3].path']);
    expect(applyHarnessOps(doc, []).ok).toBe(false);
  });
});
