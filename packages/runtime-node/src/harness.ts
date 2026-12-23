/**
 * Harness document — one plain-JSON view of everything that shapes the agent:
 * identity, prompt section order, model routing, skills, toolsets, MCP order,
 * config presets (MCP+Skill+Tool bundles) and agent loop settings.
 *
 * The document is derived from RuntimeConfigStore + live registries on every
 * read and written back through the store, so runtime-config.json stays the
 * single source of truth. Secrets never enter the document: provider slots
 * are reduced to model ids and MCP servers to names.
 *
 * See docs/harness.md for the format and ordering semantics.
 */

import {
  compareSkillOrder,
  isPromptSectionId,
  LOCKED_PROMPT_SECTIONS,
  resolvePromptSections,
  type ParsedSkillFile,
  type PromptSectionId,
} from '@crowclaw/core';
import { validateAgentConfigPatch } from './config-schema.js';
import type {
  AgentConfigPatch,
  ConfigPreset,
  CustomToolsetConfig,
  HarnessSettings,
  ProviderConfig,
  RuntimeConfigStore,
} from './config-store.js';

export const HARNESS_VERSION = 1;

export interface HarnessPromptSection {
  id: string;
  label: string;
  enabled: boolean;
  locked?: boolean;
}

export interface HarnessSkill {
  slug: string;
  name: string;
  source: string;
  enabled: boolean;
  pinned: boolean;
  /** Rank derived from position when a custom order is stored; null = natural order. */
  priority: number | null;
  always?: boolean;
}

export interface HarnessToolset {
  name: string;
  description?: string;
  tools: string[];
  builtIn: boolean;
}

export interface HarnessMcpServer {
  name: string;
  enabled: boolean;
  order: number;
}

export interface HarnessPreset {
  name: string;
  description?: string;
  order: number;
  toolset: string | null;
  skills: string[];
  mcp: string[];
  model: string | null;
  tools: string[];
  systemPromptAppend: string | null;
}

export interface HarnessAgentSettings {
  temperature: number | null;
  maxTokens: number | null;
  maxToolIterations: number;
  concurrentToolCalls: boolean;
  synthesizeOnExhaustion: boolean;
  maxToolResultLength: number;
  requireApprovalForDangerousTools: boolean;
}

export interface HarnessDocument {
  version: typeof HARNESS_VERSION;
  identity: { name: string; systemPrompt: string };
  prompt: { sections: HarnessPromptSection[] };
  models: { primary: string | null; fallbackChain: string[]; fast?: string; vision?: string };
  skills: HarnessSkill[];
  tools: { activeToolset: string | null; toolsets: HarnessToolset[]; disabled: string[] };
  mcp: HarnessMcpServer[];
  presets: HarnessPreset[];
  activePreset: string | null;
  agent: HarnessAgentSettings;
}

export interface HarnessIssue {
  path: string;
  message: string;
}

export interface HarnessValidation {
  valid: boolean;
  errors: HarnessIssue[];
  warnings: HarnessIssue[];
  /** Normalized document (only when valid). */
  document?: HarnessDocument;
}

export interface HarnessChange {
  path: string;
  before: unknown;
  after: unknown;
}

export interface HarnessDiff {
  changes: HarnessChange[];
  summary: string[];
}

export interface HarnessSkillInfo {
  slug: string;
  name: string;
  source: string;
  always: boolean;
}

export interface HarnessBuiltInToolset {
  name: string;
  description?: string;
  toolNames: string[];
}

/** Live runtime views the document is derived from. */
export interface HarnessDeps {
  configStore: RuntimeConfigStore;
  listSkills: () => HarnessSkillInfo[];
  listToolNames: () => string[];
  listBuiltInToolsets: () => HarnessBuiltInToolset[];
  /** Model the primary provider uses when no override is set. */
  defaultPrimaryModel: () => string | null;
  /** Keeps the skill registry's own enabled flag in sync with the store. */
  setSkillEnabled?: (slug: string, enabled: boolean) => void;
}

export const PROMPT_SECTION_LABELS: Record<PromptSectionId, string> = {
  persona: 'Persona',
  system: 'System prompt',
  base: 'Entrypoint prompt and safety notices',
  agent: 'Agent role',
  runtime: 'Runtime context',
  language: 'Response language',
  guidance: 'Reasoning guidance',
  tools: 'Tool list',
};

/** Provider slots a fallback chain entry may name instead of a model id. */
export const FALLBACK_SLOT_NAMES = ['fallback', 'fast', 'vision', 'compression'] as const;

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_IDENTITY_NAME = 120;
const MAX_SYSTEM_PROMPT = 32_000;
const MAX_PROMPT_APPEND = 8_000;
const MAX_DESCRIPTION = 500;
const MAX_MODEL_SPEC = 200;

const TOP_LEVEL_KEYS = ['version', 'identity', 'prompt', 'models', 'skills', 'tools', 'mcp', 'presets', 'activePreset', 'agent'];

// ---------------------------------------------------------------------------
// Derived views shared with agent-bootstrap
// ---------------------------------------------------------------------------

/** Fallback chain the runtime uses: explicit chain, else the legacy single fallback slot. */
export function effectiveFallbackChain(settings: HarnessSettings, providerConfig: ProviderConfig | null): string[] {
  if (Array.isArray(settings.fallbackChain)) return [...settings.fallbackChain];
  return providerConfig?.fallback ? ['fallback'] : [];
}

/** Custom toolset lookup used by the tool registry filter. */
export function findCustomToolset(settings: HarnessSettings, name: string | null | undefined): CustomToolsetConfig | undefined {
  if (!name) return undefined;
  return settings.customToolsets?.find((t) => t.name === name);
}

function skillSortKey(info: HarnessSkillInfo, pinned: boolean, priority: number | undefined): ParsedSkillFile {
  return {
    manifest: { name: info.slug, description: '', triggers: [], always: info.always, pinned, priority },
    instructions: '',
    raw: '',
  };
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

export function buildHarnessDocument(deps: HarnessDeps): HarnessDocument {
  const store = deps.configStore;
  const settings = store.getHarnessSettings();
  const agent = store.getAgentConfig();
  const providerConfig = store.getProviderConfig();

  const sections: HarnessPromptSection[] = resolvePromptSections(settings.promptSections).map((s) => ({
    id: s.id,
    label: PROMPT_SECTION_LABELS[s.id],
    enabled: s.enabled,
    ...(LOCKED_PROMPT_SECTIONS.has(s.id) ? { locked: true } : {}),
  }));

  const pinned = new Set(settings.pinnedSkills ?? []);
  const ranks = settings.skillPriority ?? {};
  const hasCustomOrder = Object.keys(ranks).length > 0;
  const skillInfos = dedupeSkills(deps.listSkills());
  const sortedSkills = [...skillInfos].sort((a, b) => compareSkillOrder(
    skillSortKey(a, pinned.has(a.slug), ranks[a.slug]),
    skillSortKey(b, pinned.has(b.slug), ranks[b.slug]),
  ));
  const skills: HarnessSkill[] = sortedSkills.map((info, index) => ({
    slug: info.slug,
    name: info.name,
    source: info.source,
    enabled: store.isSkillEnabled(info.slug),
    pinned: pinned.has(info.slug),
    priority: hasCustomOrder ? index : null,
    ...(info.always ? { always: true } : {}),
  }));

  const builtIns = deps.listBuiltInToolsets();
  const toolsets: HarnessToolset[] = [
    ...builtIns.map((t) => ({ name: t.name, ...(t.description ? { description: t.description } : {}), tools: [...t.toolNames], builtIn: true })),
    ...(settings.customToolsets ?? []).map((t) => ({ name: t.name, ...(t.description ? { description: t.description } : {}), tools: [...t.tools], builtIn: false })),
  ];

  const mcpNames = orderedMcpNames(store, settings);
  const disabledMcp = new Set(settings.disabledMcpServers ?? []);
  const mcp: HarnessMcpServer[] = mcpNames.map((name, order) => ({ name, enabled: !disabledMcp.has(name), order }));

  const presets: HarnessPreset[] = store.getConfigPresets().map((p, order) => ({
    name: p.name,
    ...(p.description ? { description: p.description } : {}),
    order,
    toolset: p.toolset ?? null,
    skills: [...(p.skills ?? [])],
    mcp: [...(p.mcpServers ?? [])],
    model: p.model ?? null,
    tools: [...(p.tools ?? [])],
    systemPromptAppend: p.systemPromptAppend ?? null,
  }));

  const models: HarnessDocument['models'] = {
    primary: settings.primaryModel ?? deps.defaultPrimaryModel(),
    fallbackChain: effectiveFallbackChain(settings, providerConfig),
  };
  if (providerConfig?.fast?.model) models.fast = providerConfig.fast.model;
  if (providerConfig?.vision?.model) models.vision = providerConfig.vision.model;

  return {
    version: HARNESS_VERSION,
    identity: { name: agent.name ?? '', systemPrompt: agent.systemPrompt ?? '' },
    prompt: { sections },
    models,
    skills,
    tools: {
      activeToolset: store.getActiveToolset(),
      toolsets,
      disabled: [...store.getDisabledTools()].sort(),
    },
    mcp,
    presets,
    activePreset: store.getActiveConfigPresetName(),
    agent: {
      temperature: agent.temperature ?? null,
      maxTokens: agent.maxTokens ?? null,
      maxToolIterations: agent.maxToolIterations,
      concurrentToolCalls: agent.concurrentToolCalls,
      synthesizeOnExhaustion: agent.synthesizeOnExhaustion,
      maxToolResultLength: agent.maxToolResultLength,
      requireApprovalForDangerousTools: agent.requireApprovalForDangerousTools,
    },
  };
}

function dedupeSkills(skills: HarnessSkillInfo[]): HarnessSkillInfo[] {
  const seen = new Map<string, HarnessSkillInfo>();
  for (const skill of skills) seen.set(skill.slug, skill);
  return [...seen.values()];
}

function orderedMcpNames(store: RuntimeConfigStore, settings: HarnessSettings): string[] {
  const known = new Set<string>([
    ...store.getMcpServers().map((s) => s.name),
    ...Object.keys(store.getMcpConnections()),
  ]);
  const ordered: string[] = [];
  for (const name of settings.mcpOrder ?? []) {
    if (known.has(name) && !ordered.includes(name)) ordered.push(name);
  }
  for (const name of known) {
    if (!ordered.includes(name)) ordered.push(name);
  }
  return ordered;
}

// ---------------------------------------------------------------------------
// Validate + normalize
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class IssueCollector {
  readonly errors: HarnessIssue[] = [];
  readonly warnings: HarnessIssue[] = [];
  error(path: string, message: string): void { this.errors.push({ path, message }); }
  warn(path: string, message: string): void { this.warnings.push({ path, message }); }
}

function checkKeys(obj: Json, allowed: string[], path: string, issues: IssueCollector): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) issues.error(`${path}.${key}`, `Unknown field "${key}"`);
  }
}

function readString(obj: Json, key: string, path: string, issues: IssueCollector, opts: { max: number; allowNull?: boolean }): string | null | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (value === null && opts.allowNull) return null;
  if (typeof value !== 'string') {
    issues.error(`${path}.${key}`, `Expected ${opts.allowNull ? 'string or null' : 'string'}`);
    return undefined;
  }
  if (value.length > opts.max) {
    issues.error(`${path}.${key}`, `Text is ${value.length} characters; maximum is ${opts.max}`);
    return undefined;
  }
  return value;
}

function readBoolean(obj: Json, key: string, path: string, issues: IssueCollector, fallback: boolean): boolean {
  const value = obj[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') {
    issues.error(`${path}.${key}`, 'Expected boolean');
    return fallback;
  }
  return value;
}

function readStringList(value: unknown, path: string, issues: IssueCollector, opts: { unique?: boolean; max?: number } = {}): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    issues.error(path, 'Expected an array of strings');
    return [];
  }
  const out: string[] = [];
  value.forEach((item, index) => {
    if (typeof item !== 'string' || item.trim() === '') {
      issues.error(`${path}[${index}]`, 'Expected a non-empty string');
      return;
    }
    if (opts.max !== undefined && item.length > opts.max) {
      issues.error(`${path}[${index}]`, `Entry is longer than ${opts.max} characters`);
      return;
    }
    if (opts.unique && out.includes(item)) {
      issues.error(`${path}[${index}]`, `Duplicate entry "${item}"`);
      return;
    }
    out.push(item);
  });
  return out;
}

/** One warning per list: positional fields are output-only, so edits to them have no effect. */
function warnPositional(items: unknown[], field: 'priority' | 'order', path: string, issues: IssueCollector): void {
  const mismatch = items.some((item, index) => isObject(item) && item[field] !== undefined && item[field] !== null && item[field] !== index);
  if (mismatch) {
    issues.warn(path, `"${field}" values are ignored; order comes from array position (move entries to reorder)`);
  }
}

/**
 * Validate a harness document and return a normalized copy. `current` is the
 * document the runtime would return right now; omitted scalars inside blocks
 * fall back to it.
 */
export function validateHarnessDocument(input: unknown, deps: HarnessDeps, current: HarnessDocument = buildHarnessDocument(deps)): HarnessValidation {
  const issues = new IssueCollector();
  if (!isObject(input)) {
    issues.error('$', 'Harness document must be a JSON object');
    return { valid: false, errors: issues.errors, warnings: issues.warnings };
  }
  for (const key of Object.keys(input)) {
    if (!TOP_LEVEL_KEYS.includes(key)) issues.error(key, `Unknown top-level field "${key}"`);
  }
  if (input.version !== HARNESS_VERSION) {
    issues.error('version', `Unsupported version ${JSON.stringify(input.version)}; expected ${HARNESS_VERSION}`);
  }
  for (const block of ['identity', 'prompt', 'models', 'skills', 'tools', 'mcp', 'presets', 'agent']) {
    if (input[block] === undefined) issues.error(block, `Missing "${block}" block`);
  }
  if (issues.errors.length > 0) return { valid: false, errors: issues.errors, warnings: issues.warnings };

  const providerConfig = deps.configStore.getProviderConfig();
  const knownTools = new Set(deps.listToolNames());
  const skillInfos = dedupeSkills(deps.listSkills());
  const knownSkills = new Map(skillInfos.map((s) => [s.slug, s]));
  const builtIns = deps.listBuiltInToolsets();
  const builtInByName = new Map(builtIns.map((t) => [t.name, t]));

  // --- identity ---
  const identity = { ...current.identity };
  if (!isObject(input.identity)) {
    issues.error('identity', 'Expected an object');
  } else {
    checkKeys(input.identity, ['name', 'systemPrompt'], 'identity', issues);
    const name = readString(input.identity, 'name', 'identity', issues, { max: MAX_IDENTITY_NAME, allowNull: true });
    if (name !== undefined) identity.name = name ?? '';
    const systemPrompt = readString(input.identity, 'systemPrompt', 'identity', issues, { max: MAX_SYSTEM_PROMPT, allowNull: true });
    if (systemPrompt !== undefined) identity.systemPrompt = systemPrompt ?? '';
  }

  // --- prompt ---
  let sections: HarnessPromptSection[] = current.prompt.sections;
  if (!isObject(input.prompt) || !Array.isArray(input.prompt.sections)) {
    issues.error('prompt.sections', 'Expected { sections: [...] }');
  } else {
    checkKeys(input.prompt, ['sections'], 'prompt', issues);
    const seen = new Set<string>();
    const raw: Array<{ id: string; enabled: boolean }> = [];
    input.prompt.sections.forEach((entry, index) => {
      const path = `prompt.sections[${index}]`;
      if (!isObject(entry)) { issues.error(path, 'Expected an object'); return; }
      checkKeys(entry, ['id', 'label', 'enabled', 'locked'], path, issues);
      if (!isPromptSectionId(entry.id)) { issues.error(`${path}.id`, `Unknown prompt section "${String(entry.id)}"`); return; }
      if (seen.has(entry.id)) { issues.error(`${path}.id`, `Duplicate prompt section "${entry.id}"`); return; }
      seen.add(entry.id);
      const enabled = readBoolean(entry, 'enabled', path, issues, true);
      if (!enabled && LOCKED_PROMPT_SECTIONS.has(entry.id)) {
        issues.error(`${path}.enabled`, `Section "${entry.id}" carries runtime safety notices and cannot be disabled`);
      }
      raw.push({ id: entry.id, enabled });
    });
    for (const id of Object.keys(PROMPT_SECTION_LABELS)) {
      if (!seen.has(id)) issues.warn('prompt.sections', `Section "${id}" is missing; it will be placed after its default neighbour`);
    }
    sections = resolvePromptSections(raw).map((s) => ({
      id: s.id,
      label: PROMPT_SECTION_LABELS[s.id],
      enabled: s.enabled,
      ...(LOCKED_PROMPT_SECTIONS.has(s.id) ? { locked: true } : {}),
    }));
  }

  // --- models ---
  const models: HarnessDocument['models'] = { ...current.models, fallbackChain: [...current.models.fallbackChain] };
  if (!isObject(input.models)) {
    issues.error('models', 'Expected an object');
  } else {
    checkKeys(input.models, ['primary', 'fallbackChain', 'fast', 'vision'], 'models', issues);
    const primary = readString(input.models, 'primary', 'models', issues, { max: MAX_MODEL_SPEC, allowNull: true });
    if (primary !== undefined) models.primary = primary && primary.trim() ? primary.trim() : null;
    if (input.models.fallbackChain !== undefined) {
      models.fallbackChain = readStringList(input.models.fallbackChain, 'models.fallbackChain', issues, { unique: true, max: MAX_MODEL_SPEC });
    }
    models.fallbackChain.forEach((entry, index) => {
      if ((FALLBACK_SLOT_NAMES as readonly string[]).includes(entry) && !providerConfig?.[entry as keyof ProviderConfig]) {
        issues.warn(`models.fallbackChain[${index}]`, `Provider slot "${entry}" is not configured; it is skipped at runtime`);
      }
    });
    for (const slot of ['fast', 'vision'] as const) {
      const value = readString(input.models, slot, 'models', issues, { max: MAX_MODEL_SPEC, allowNull: true });
      if (value === undefined) continue;
      const next = value && value.trim() ? value.trim() : undefined;
      if (next === current.models[slot]) continue;
      if (!providerConfig?.[slot]) {
        issues.error(`models.${slot}`, `The ${slot} slot is not configured; add it in Connect > Providers (credentials live there)`);
      } else if (!next) {
        issues.error(`models.${slot}`, `Remove the ${slot} slot in Connect > Providers; the harness only edits its model`);
      } else {
        models[slot] = next;
      }
    }
  }

  // --- skills ---
  let skills: HarnessSkill[] = current.skills;
  if (!Array.isArray(input.skills)) {
    issues.error('skills', 'Expected an array');
  } else {
    warnPositional(input.skills, 'priority', 'skills', issues);
    const seen = new Set<string>();
    const listed: HarnessSkill[] = [];
    input.skills.forEach((entry, index) => {
      const path = `skills[${index}]`;
      if (!isObject(entry)) { issues.error(path, 'Expected an object'); return; }
      checkKeys(entry, ['slug', 'name', 'source', 'enabled', 'pinned', 'priority', 'always'], path, issues);
      if (typeof entry.slug !== 'string' || !entry.slug.trim()) { issues.error(`${path}.slug`, 'Expected a skill slug'); return; }
      if (seen.has(entry.slug)) { issues.error(`${path}.slug`, `Duplicate skill "${entry.slug}"`); return; }
      seen.add(entry.slug);
      const info = knownSkills.get(entry.slug);
      if (!info) issues.warn(`${path}.slug`, `Skill "${entry.slug}" is not loaded; its settings are kept for when it appears`);
      const existing = current.skills.find((s) => s.slug === entry.slug);
      listed.push({
        slug: entry.slug,
        name: info?.name ?? (typeof entry.name === 'string' ? entry.name : entry.slug),
        source: info?.source ?? (typeof entry.source === 'string' ? entry.source : 'unknown'),
        enabled: readBoolean(entry, 'enabled', path, issues, existing?.enabled ?? true),
        pinned: readBoolean(entry, 'pinned', path, issues, existing?.pinned ?? false),
        priority: null,
        ...(info?.always ? { always: true } : {}),
      });
    });
    // Runtime order: always-on first, then pinned, then array position.
    const ordered = [
      ...listed.filter((s) => s.always),
      ...listed.filter((s) => !s.always && s.pinned),
      ...listed.filter((s) => !s.always && !s.pinned),
    ];
    const unlisted = current.skills.filter((s) => !seen.has(s.slug));
    skills = [...ordered, ...unlisted.map((s) => ({ ...s }))];
    const natural = naturalSkillOrder(skills);
    const custom = skills.some((s, i) => s.slug !== natural[i]);
    skills = skills.map((s, i) => ({ ...s, priority: custom ? i : null }));
  }

  // --- tools ---
  let toolsBlock: HarnessDocument['tools'] = current.tools;
  if (!isObject(input.tools)) {
    issues.error('tools', 'Expected an object');
  } else {
    checkKeys(input.tools, ['activeToolset', 'toolsets', 'disabled'], 'tools', issues);
    const custom: HarnessToolset[] = [];
    const seenNames = new Set<string>();
    if (input.tools.toolsets !== undefined && !Array.isArray(input.tools.toolsets)) {
      issues.error('tools.toolsets', 'Expected an array');
    }
    const rawToolsets = Array.isArray(input.tools.toolsets) ? input.tools.toolsets : current.tools.toolsets;
    rawToolsets.forEach((entry, index) => {
      const path = `tools.toolsets[${index}]`;
      if (!isObject(entry)) { issues.error(path, 'Expected an object'); return; }
      checkKeys(entry, ['name', 'description', 'tools', 'builtIn'], path, issues);
      if (typeof entry.name !== 'string' || !NAME_PATTERN.test(entry.name)) {
        issues.error(`${path}.name`, 'Toolset names use letters, digits, ".", "_" or "-" (max 64)');
        return;
      }
      if (seenNames.has(entry.name)) { issues.error(`${path}.name`, `Duplicate toolset "${entry.name}"`); return; }
      seenNames.add(entry.name);
      const tools = readStringList(entry.tools, `${path}.tools`, issues, { unique: true, max: 200 });
      const builtIn = builtInByName.get(entry.name);
      if (builtIn) {
        if (entry.tools !== undefined && JSON.stringify(tools) !== JSON.stringify(builtIn.toolNames)) {
          issues.error(`${path}.tools`, `Built-in toolset "${entry.name}" is read-only; duplicate it under a new name to edit`);
        }
        return;
      }
      if (entry.builtIn === true) {
        issues.error(`${path}.builtIn`, `"${entry.name}" is not a built-in toolset`);
        return;
      }
      tools.forEach((tool, toolIndex) => {
        if (!knownTools.has(tool)) issues.warn(`${path}.tools[${toolIndex}]`, `Tool "${tool}" is not registered`);
      });
      const description = readString(entry, 'description', path, issues, { max: MAX_DESCRIPTION, allowNull: true });
      custom.push({ name: entry.name, ...(description ? { description } : {}), tools, builtIn: false });
    });

    let activeToolset = current.tools.activeToolset;
    if (input.tools.activeToolset !== undefined) {
      if (input.tools.activeToolset === null) {
        activeToolset = null;
      } else if (typeof input.tools.activeToolset !== 'string') {
        issues.error('tools.activeToolset', 'Expected string or null');
      } else {
        const requested = input.tools.activeToolset;
        if (!builtInByName.has(requested) && !custom.some((t) => t.name === requested)) {
          issues.error('tools.activeToolset', `Unknown toolset "${requested}"`);
        } else {
          activeToolset = requested;
        }
      }
    }

    let disabled = current.tools.disabled;
    if (input.tools.disabled !== undefined) {
      const listed = readStringList(input.tools.disabled, 'tools.disabled', issues, { unique: true, max: 200 });
      disabled = [];
      listed.forEach((tool, index) => {
        if (knownTools.has(tool)) disabled.push(tool);
        else issues.warn(`tools.disabled[${index}]`, `Tool "${tool}" is not registered and was dropped`);
      });
      disabled.sort();
    }

    toolsBlock = {
      activeToolset,
      toolsets: [
        ...builtIns.map((t) => ({ name: t.name, ...(t.description ? { description: t.description } : {}), tools: [...t.toolNames], builtIn: true })),
        ...custom,
      ],
      disabled,
    };
  }

  // --- mcp ---
  let mcp: HarnessMcpServer[] = current.mcp;
  if (!Array.isArray(input.mcp)) {
    issues.error('mcp', 'Expected an array');
  } else {
    warnPositional(input.mcp, 'order', 'mcp', issues);
    const knownMcp = new Set(current.mcp.map((m) => m.name));
    const seen = new Set<string>();
    const listed: HarnessMcpServer[] = [];
    input.mcp.forEach((entry, index) => {
      const path = `mcp[${index}]`;
      if (!isObject(entry)) { issues.error(path, 'Expected an object'); return; }
      checkKeys(entry, ['name', 'enabled', 'order'], path, issues);
      if (typeof entry.name !== 'string' || !entry.name.trim()) { issues.error(`${path}.name`, 'Expected a server name'); return; }
      if (seen.has(entry.name)) { issues.error(`${path}.name`, `Duplicate MCP server "${entry.name}"`); return; }
      seen.add(entry.name);
      if (!knownMcp.has(entry.name)) issues.warn(`${path}.name`, `MCP server "${entry.name}" is not configured; its order is kept for when it appears`);
      const existing = current.mcp.find((m) => m.name === entry.name);
      listed.push({ name: entry.name, enabled: readBoolean(entry, 'enabled', path, issues, existing?.enabled ?? true), order: 0 });
    });
    const unlisted = current.mcp.filter((m) => !seen.has(m.name));
    mcp = [...listed, ...unlisted].map((m, order) => ({ ...m, order }));
  }

  // --- presets ---
  let presets: HarnessPreset[] = current.presets;
  const toolsetNames = new Set(toolsBlock.toolsets.map((t) => t.name));
  if (!Array.isArray(input.presets)) {
    issues.error('presets', 'Expected an array');
  } else {
    warnPositional(input.presets, 'order', 'presets', issues);
    const seen = new Set<string>();
    const listed: HarnessPreset[] = [];
    input.presets.forEach((entry, index) => {
      const path = `presets[${index}]`;
      if (!isObject(entry)) { issues.error(path, 'Expected an object'); return; }
      checkKeys(entry, ['name', 'description', 'order', 'toolset', 'skills', 'mcp', 'model', 'tools', 'systemPromptAppend'], path, issues);
      if (typeof entry.name !== 'string' || !NAME_PATTERN.test(entry.name)) {
        issues.error(`${path}.name`, 'Preset names use letters, digits, ".", "_" or "-" (max 64)');
        return;
      }
      if (seen.has(entry.name)) { issues.error(`${path}.name`, `Duplicate preset "${entry.name}"`); return; }
      seen.add(entry.name);
      const toolset = readString(entry, 'toolset', path, issues, { max: 64, allowNull: true }) ?? null;
      if (toolset && !toolsetNames.has(toolset)) issues.warn(`${path}.toolset`, `Toolset "${toolset}" does not exist`);
      const presetSkills = readStringList(entry.skills, `${path}.skills`, issues, { unique: true, max: 200 });
      presetSkills.forEach((slug, i) => {
        if (!knownSkills.has(slug)) issues.warn(`${path}.skills[${i}]`, `Skill "${slug}" is not loaded`);
      });
      const presetTools = readStringList(entry.tools, `${path}.tools`, issues, { unique: true, max: 200 });
      presetTools.forEach((tool, i) => {
        if (!knownTools.has(tool)) issues.warn(`${path}.tools[${i}]`, `Tool "${tool}" is not registered`);
      });
      const model = readString(entry, 'model', path, issues, { max: MAX_MODEL_SPEC, allowNull: true });
      const append = readString(entry, 'systemPromptAppend', path, issues, { max: MAX_PROMPT_APPEND, allowNull: true });
      const description = readString(entry, 'description', path, issues, { max: MAX_DESCRIPTION, allowNull: true });
      listed.push({
        name: entry.name,
        ...(description ? { description } : {}),
        order: listed.length,
        toolset,
        skills: presetSkills,
        mcp: readStringList(entry.mcp, `${path}.mcp`, issues, { unique: true, max: 200 }),
        model: model && model.trim() ? model.trim() : null,
        tools: presetTools,
        systemPromptAppend: append && append.trim() ? append : null,
      });
    });
    presets = listed;
  }

  // --- activePreset ---
  let activePreset = current.activePreset;
  if (input.activePreset !== undefined) {
    if (input.activePreset === null) {
      activePreset = null;
    } else if (typeof input.activePreset !== 'string' || !presets.some((p) => p.name === input.activePreset)) {
      issues.error('activePreset', `Unknown preset ${JSON.stringify(input.activePreset)}`);
    } else {
      activePreset = input.activePreset;
    }
  } else if (activePreset && !presets.some((p) => p.name === activePreset)) {
    activePreset = null;
  }

  // --- agent ---
  const agent: HarnessAgentSettings = { ...current.agent };
  if (!isObject(input.agent)) {
    issues.error('agent', 'Expected an object');
  } else {
    const result = validateAgentConfigPatch(input.agent);
    for (const err of result.errors) {
      const field = err.field === 'name' || err.field === 'systemPrompt' ? `${err.field} (use identity.${err.field})` : err.field;
      issues.error(`agent.${field}`, err.message);
    }
    if (result.patch.name !== undefined || result.patch.systemPrompt !== undefined) {
      issues.error('agent', 'name and systemPrompt belong in the identity block');
    }
    const patch = result.patch as Partial<Record<keyof HarnessAgentSettings, unknown>>;
    for (const key of Object.keys(agent) as Array<keyof HarnessAgentSettings>) {
      if (patch[key] !== undefined) (agent as unknown as Record<string, unknown>)[key] = patch[key];
    }
    if (agent.requireApprovalForDangerousTools === false) {
      issues.warn('agent.requireApprovalForDangerousTools',
        'Dangerous-tool approval stays on unless the runtime is started with CROWCLAW_ALLOW_UNGATED_TOOLS=1');
    }
  }

  if (issues.errors.length > 0) {
    return { valid: false, errors: issues.errors, warnings: issues.warnings };
  }
  return {
    valid: true,
    errors: [],
    warnings: issues.warnings,
    document: {
      version: HARNESS_VERSION,
      identity,
      prompt: { sections },
      models,
      skills,
      tools: toolsBlock,
      mcp,
      presets,
      activePreset,
      agent,
    },
  };
}

function naturalSkillOrder(skills: HarnessSkill[]): string[] {
  return [...skills]
    .sort((a, b) => compareSkillOrder(
      { manifest: { name: a.slug, description: '', triggers: [], always: a.always, pinned: a.pinned }, instructions: '', raw: '' },
      { manifest: { name: b.slug, description: '', triggers: [], always: b.always, pinned: b.pinned }, instructions: '', raw: '' },
    ))
    .map((s) => s.slug);
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

/**
 * Write a validated, normalized document to the store in one transaction
 * (one atomic file write for FileConfigStore). Settings that equal the
 * built-in default are stored as absent so runtime-config.json stays minimal.
 */
export async function applyHarnessDocument(doc: HarnessDocument, deps: HarnessDeps): Promise<void> {
  const store = deps.configStore;
  const current = buildHarnessDocument(deps);
  const settings = store.getHarnessSettings();
  const providerConfig = store.getProviderConfig();
  const knownSkills = new Set(dedupeSkills(deps.listSkills()).map((s) => s.slug));
  const knownTools = deps.listToolNames();
  const builtInNames = new Set(deps.listBuiltInToolsets().map((t) => t.name));
  const now = new Date().toISOString();

  // Prompt sections: store nothing when equal to the default order with everything on.
  const defaultSections = resolvePromptSections();
  const sectionsAreDefault = doc.prompt.sections.length === defaultSections.length
    && doc.prompt.sections.every((s, i) => s.id === defaultSections[i]!.id && s.enabled);

  // Skills: keep rank/pin entries for skills that are not loaded right now so a
  // slow-loading local skill directory does not wipe them.
  const priority: Record<string, number> = {};
  const hasCustomOrder = doc.skills.some((s) => s.priority !== null);
  if (hasCustomOrder) doc.skills.forEach((s, i) => { priority[s.slug] = i; });
  for (const [slug, rank] of Object.entries(settings.skillPriority ?? {})) {
    if (!knownSkills.has(slug) && !doc.skills.some((s) => s.slug === slug)) priority[slug] = rank;
  }
  const pinned = new Set(doc.skills.filter((s) => s.pinned).map((s) => s.slug));
  for (const slug of settings.pinnedSkills ?? []) {
    if (!knownSkills.has(slug) && !doc.skills.some((s) => s.slug === slug)) pinned.add(slug);
  }

  const legacyChain = effectiveFallbackChain({}, providerConfig);
  const chainIsLegacy = JSON.stringify(doc.models.fallbackChain) === JSON.stringify(legacyChain);
  const defaultPrimary = deps.defaultPrimaryModel();

  const mcpNames = doc.mcp.map((m) => m.name);
  const naturalMcp = orderedMcpNames(store, {});
  const mcpIsNatural = JSON.stringify(mcpNames) === JSON.stringify(naturalMcp);
  const disabledMcp = doc.mcp.filter((m) => !m.enabled).map((m) => m.name);
  for (const name of settings.disabledMcpServers ?? []) {
    if (!mcpNames.includes(name)) disabledMcp.push(name);
  }

  const customToolsets: CustomToolsetConfig[] = doc.tools.toolsets
    .filter((t) => !t.builtIn && !builtInNames.has(t.name))
    .map((t) => ({ name: t.name, ...(t.description ? { description: t.description } : {}), tools: [...t.tools] }));

  const existingPresets = new Map(store.getConfigPresets().map((p) => [p.name, p]));
  const presets: ConfigPreset[] = doc.presets.map((p) => {
    const existing = existingPresets.get(p.name);
    const next: ConfigPreset = {
      name: p.name,
      ...(p.description ? { description: p.description } : {}),
      ...(p.model ? { model: p.model } : {}),
      mcpServers: [...p.mcp],
      skills: [...p.skills],
      ...(p.toolset ? { toolset: p.toolset } : {}),
      ...(p.tools.length > 0 ? { tools: [...p.tools] } : {}),
      ...(p.systemPromptAppend ? { systemPromptAppend: p.systemPromptAppend } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: existing?.updatedAt ?? now,
    };
    if (existing && presetChanged(existing, next)) next.updatedAt = now;
    return next;
  });

  const agentPatch: AgentConfigPatch = {
    name: doc.identity.name.trim() ? doc.identity.name : null,
    systemPrompt: doc.identity.systemPrompt.trim() ? doc.identity.systemPrompt : null,
    temperature: doc.agent.temperature,
    maxTokens: doc.agent.maxTokens,
    maxToolIterations: doc.agent.maxToolIterations,
    concurrentToolCalls: doc.agent.concurrentToolCalls,
    synthesizeOnExhaustion: doc.agent.synthesizeOnExhaustion,
    maxToolResultLength: doc.agent.maxToolResultLength,
    requireApprovalForDangerousTools: doc.agent.requireApprovalForDangerousTools,
  };

  await store.transaction(() => {
    store.setAgentConfig(agentPatch);
    store.setHarnessSettings({
      promptSections: sectionsAreDefault ? undefined : doc.prompt.sections.map((s) => ({ id: s.id, enabled: s.enabled })),
      skillPriority: Object.keys(priority).length > 0 ? priority : undefined,
      pinnedSkills: pinned.size > 0 ? [...pinned] : undefined,
      fallbackChain: chainIsLegacy ? undefined : [...doc.models.fallbackChain],
      primaryModel: doc.models.primary && doc.models.primary !== defaultPrimary ? doc.models.primary : undefined,
      mcpOrder: mcpIsNatural ? undefined : mcpNames,
      disabledMcpServers: disabledMcp.length > 0 ? disabledMcp : undefined,
      customToolsets: customToolsets.length > 0 ? customToolsets : undefined,
    });

    for (const slot of ['fast', 'vision'] as const) {
      const slotConfig = providerConfig?.[slot];
      const model = doc.models[slot];
      if (slotConfig && model && model !== slotConfig.model) {
        store.setProviderSlot(slot, { ...slotConfig, model });
      }
    }

    for (const skill of doc.skills) {
      if (store.isSkillEnabled(skill.slug) !== skill.enabled) {
        store.toggleSkill(skill.slug, skill.enabled);
        deps.setSkillEnabled?.(skill.slug, skill.enabled);
      }
    }

    if (store.getActiveToolset() !== doc.tools.activeToolset) store.setActiveToolset(doc.tools.activeToolset);
    const disabledTools = new Set(doc.tools.disabled);
    for (const tool of knownTools) {
      if (store.isToolDisabled(tool) !== disabledTools.has(tool)) store.setToolDisabled(tool, disabledTools.has(tool));
    }

    // Disabling a server marks a live connection as disconnected so the
    // dashboard reflects it; enabling never spawns anything by itself.
    const connections = store.getMcpConnections();
    for (const server of doc.mcp) {
      const state = connections[server.name];
      if (!server.enabled && state && (state.status === 'connected' || state.status === 'connecting')) {
        store.setMcpConnection(server.name, { presetName: state.presetName, status: 'disconnected' });
      }
    }

    store.replaceConfigPresets(presets);
    if (current.activePreset !== doc.activePreset || store.getActiveConfigPresetName() !== doc.activePreset) {
      store.setActiveConfigPreset(doc.activePreset);
    }
  });
}

function presetChanged(a: ConfigPreset, b: ConfigPreset): boolean {
  const strip = (p: ConfigPreset) => {
    const { createdAt: _c, updatedAt: _u, ...rest } = p;
    return {
      ...rest,
      mcpServers: rest.mcpServers ?? [],
      skills: rest.skills ?? [],
      tools: rest.tools ?? [],
    };
  };
  return JSON.stringify(strip(a)) !== JSON.stringify(strip(b));
}

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

const KEYED_LISTS: Record<string, string> = {
  'prompt.sections': 'id',
  skills: 'slug',
  'tools.toolsets': 'name',
  mcp: 'name',
  presets: 'name',
};

/** Fields derived from position or from the runtime; reported through order changes instead. */
const DERIVED_FIELDS = new Set(['label', 'locked', 'priority', 'order', 'source', 'name', 'always', 'builtIn']);

/**
 * Human-oriented diff between two harness documents: keyed lists report
 * added/removed entries, per-entry field changes and order changes separately
 * so "moved skill X" does not show up as N unrelated index changes.
 */
export function diffHarnessDocuments(before: HarnessDocument, after: HarnessDocument): HarnessDiff {
  const changes: HarnessChange[] = [];
  const summary: string[] = [];
  walk('', before as unknown as Json, after as unknown as Json);
  return { changes, summary };

  function walk(prefix: string, a: Json, b: Json): void {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) {
      const path = prefix ? `${prefix}.${key}` : key;
      const left = a[key];
      const right = b[key];
      const listKey = KEYED_LISTS[path];
      if (listKey && Array.isArray(left) && Array.isArray(right)) {
        diffKeyedList(path, listKey, left as Json[], right as Json[]);
        continue;
      }
      if (isObject(left) && isObject(right)) {
        walk(path, left, right);
        continue;
      }
      if (JSON.stringify(left) !== JSON.stringify(right)) {
        changes.push({ path, before: left, after: right });
        summary.push(`${path}: ${describeValue(left)} -> ${describeValue(right)}`);
      }
    }
  }

  function diffKeyedList(path: string, keyField: string, left: Json[], right: Json[]): void {
    const leftKeys = left.map((item) => String(item[keyField]));
    const rightKeys = right.map((item) => String(item[keyField]));
    const leftByKey = new Map(left.map((item) => [String(item[keyField]), item]));
    for (const item of right) {
      const key = String(item[keyField]);
      const previous = leftByKey.get(key);
      if (!previous) {
        changes.push({ path: `${path}.${key}`, before: undefined, after: item });
        summary.push(`${path}: added "${key}"`);
        continue;
      }
      for (const field of new Set([...Object.keys(previous), ...Object.keys(item)])) {
        if (DERIVED_FIELDS.has(field) && field !== keyField) continue;
        if (JSON.stringify(previous[field]) !== JSON.stringify(item[field])) {
          changes.push({ path: `${path}.${key}.${field}`, before: previous[field], after: item[field] });
          summary.push(`${path}.${key}.${field}: ${describeValue(previous[field])} -> ${describeValue(item[field])}`);
        }
      }
    }
    for (const key of leftKeys) {
      if (!rightKeys.includes(key)) {
        changes.push({ path: `${path}.${key}`, before: leftByKey.get(key), after: undefined });
        summary.push(`${path}: removed "${key}"`);
      }
    }
    const commonLeft = leftKeys.filter((k) => rightKeys.includes(k));
    const commonRight = rightKeys.filter((k) => leftKeys.includes(k));
    if (JSON.stringify(commonLeft) !== JSON.stringify(commonRight)) {
      changes.push({ path: `${path}[order]`, before: commonLeft, after: commonRight });
      summary.push(`${path}: reordered`);
    }
  }
}

function describeValue(value: unknown): string {
  if (value === undefined) return '(unset)';
  if (typeof value === 'string') return value.length > 60 ? `"${value.slice(0, 57)}..."` : JSON.stringify(value);
  const text = JSON.stringify(value);
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

// ---------------------------------------------------------------------------
// PATCH operations
// ---------------------------------------------------------------------------

/**
 * PATCH body: `{ ops: HarnessOp[] }`. Paths are JSON-pointer style
 * (`/skills/web-research/pinned`); a segment inside a list of objects matches
 * the entry's key (id, slug or name) first and falls back to a numeric index.
 * `~1` encodes "/" and `~0` encodes "~" (RFC 6901).
 */
export type HarnessOp =
  | { op: 'move'; path: string; from?: number; key?: string; to: number }
  | { op: 'toggle'; path: string; value?: boolean }
  | { op: 'set'; path: string; value: unknown }
  | { op: 'add'; path: string; value: unknown; index?: number }
  | { op: 'remove'; path: string };

export interface HarnessOpsResult {
  ok: boolean;
  errors: HarnessIssue[];
  /** Document after the ops (not yet validated). */
  document?: unknown;
}

function decodePointer(path: string): string[] | null {
  if (typeof path !== 'string' || !path.startsWith('/')) return null;
  return path.slice(1).split('/').map((seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~'));
}

function findListIndex(list: unknown[], segment: string): number {
  const byKey = list.findIndex((item) => {
    if (typeof item === 'string') return item === segment;
    if (!isObject(item)) return false;
    return item.id === segment || item.slug === segment || item.name === segment;
  });
  if (byKey >= 0) return byKey;
  if (/^\d+$/.test(segment)) {
    const index = Number(segment);
    return index < list.length ? index : -1;
  }
  return -1;
}

/** Resolve the container + final key for a pointer; returns null when a segment is missing. */
function resolveParent(root: unknown, segments: string[]): { parent: unknown; key: string } | null {
  let node: unknown = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i]!;
    if (Array.isArray(node)) {
      const index = findListIndex(node, segment);
      if (index < 0) return null;
      node = node[index];
    } else if (isObject(node)) {
      if (!(segment in node)) return null;
      node = node[segment];
    } else {
      return null;
    }
  }
  return { parent: node, key: segments[segments.length - 1]! };
}

function resolveNode(root: unknown, segments: string[]): unknown {
  if (segments.length === 0) return root;
  const target = resolveParent(root, segments);
  if (!target) return undefined;
  const { parent, key } = target;
  if (Array.isArray(parent)) {
    const index = findListIndex(parent, key);
    return index < 0 ? undefined : parent[index];
  }
  return isObject(parent) ? parent[key] : undefined;
}

export function applyHarnessOps(doc: HarnessDocument, ops: unknown): HarnessOpsResult {
  const errors: HarnessIssue[] = [];
  if (!Array.isArray(ops) || ops.length === 0) {
    return { ok: false, errors: [{ path: 'ops', message: 'Expected a non-empty "ops" array' }] };
  }
  const next = JSON.parse(JSON.stringify(doc)) as Json;
  ops.forEach((raw, index) => {
    const at = `ops[${index}]`;
    if (!isObject(raw) || typeof raw.op !== 'string') { errors.push({ path: at, message: 'Expected { op, path, ... }' }); return; }
    const segments = decodePointer(raw.path as string);
    if (!segments || segments.length === 0 || segments.some((s) => s === '')) {
      errors.push({ path: `${at}.path`, message: 'Expected a JSON pointer such as "/skills/web-research/pinned"' });
      return;
    }
    switch (raw.op) {
      case 'move': {
        const list = resolveNode(next, segments);
        if (!Array.isArray(list)) { errors.push({ path: `${at}.path`, message: 'move targets a list' }); return; }
        const from = typeof raw.key === 'string' ? findListIndex(list, raw.key) : typeof raw.from === 'number' ? raw.from : -1;
        const to = raw.to;
        if (from < 0 || from >= list.length) { errors.push({ path: at, message: 'Entry to move was not found' }); return; }
        if (typeof to !== 'number' || !Number.isInteger(to) || to < 0 || to >= list.length) {
          errors.push({ path: `${at}.to`, message: `"to" must be an index between 0 and ${list.length - 1}` });
          return;
        }
        const [item] = list.splice(from, 1);
        list.splice(to, 0, item);
        return;
      }
      case 'toggle':
      case 'set': {
        const target = resolveParent(next, segments);
        if (!target) { errors.push({ path: `${at}.path`, message: 'Path does not exist' }); return; }
        const { parent, key } = target;
        let current: unknown;
        let write: (value: unknown) => void;
        if (Array.isArray(parent)) {
          const i = findListIndex(parent, key);
          if (i < 0) { errors.push({ path: `${at}.path`, message: `No entry "${key}"` }); return; }
          current = parent[i];
          write = (value) => { parent[i] = value; };
        } else if (isObject(parent)) {
          current = parent[key];
          write = (value) => { parent[key] = value; };
        } else {
          errors.push({ path: `${at}.path`, message: 'Path does not exist' });
          return;
        }
        if (raw.op === 'toggle') {
          if (typeof current !== 'boolean') { errors.push({ path: `${at}.path`, message: 'toggle targets a boolean field' }); return; }
          if (raw.value !== undefined && typeof raw.value !== 'boolean') { errors.push({ path: `${at}.value`, message: 'Expected boolean' }); return; }
          write(raw.value ?? !current);
        } else {
          if (!('value' in raw)) { errors.push({ path: `${at}.value`, message: 'set needs a value' }); return; }
          write(raw.value);
        }
        return;
      }
      case 'add': {
        const list = resolveNode(next, segments);
        if (!Array.isArray(list)) { errors.push({ path: `${at}.path`, message: 'add targets a list' }); return; }
        const position = raw.index === undefined ? list.length : raw.index;
        if (typeof position !== 'number' || !Number.isInteger(position) || position < 0 || position > list.length) {
          errors.push({ path: `${at}.index`, message: `"index" must be between 0 and ${list.length}` });
          return;
        }
        list.splice(position, 0, raw.value);
        return;
      }
      case 'remove': {
        const target = resolveParent(next, segments);
        if (!target || !Array.isArray(target.parent)) { errors.push({ path: `${at}.path`, message: 'remove targets a list entry' }); return; }
        const i = findListIndex(target.parent, target.key);
        if (i < 0) { errors.push({ path: `${at}.path`, message: `No entry "${target.key}"` }); return; }
        target.parent.splice(i, 1);
        return;
      }
      default:
        errors.push({ path: `${at}.op`, message: `Unknown op "${raw.op}" (move, toggle, set, add, remove)` });
    }
  });
  return errors.length > 0 ? { ok: false, errors } : { ok: true, errors, document: next };
}
