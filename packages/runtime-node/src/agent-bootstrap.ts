import {
  AgentLoop,
  getAgentPreset,
  restoreFromCheckpoint,
  formatContextForPrompt,
  scoreComplexity,
  selectModelForComplexity,
  type CheckpointStore,
  type ContextEngineResult,
  type ParsedSkillFile,
  type ProviderAdapter,
  type ProviderRequest,
  type SessionCheckpoint,
  type ToolCatalog,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolExecutionResult,
  type ToolExecutor,
  type ToolManifest,
  type SupportedLocale,
} from '@crowclaw/core';
import { isModelOverridable } from '@crowclaw/providers';
import { InMemorySessionStore, type MessageStore as MessageStoreInterface } from '@crowclaw/storage';
import { ToolRegistry } from '@crowclaw/tools';
import { createProviderFromSlot } from './provider-factory.js';
import type { ConfigPreset, ProviderConfig, ProviderSlot, RuntimeConfigStore } from './config-store.js';
import { effectiveFallbackChain, findCustomToolset, FALLBACK_SLOT_NAMES } from './harness.js';
import type { EventBus } from './event-bus.js';
import type { FeedbackLedger } from './runtime-support.js';
import type { Logger } from './logger.js';
import type { NodeRuntimeOptions } from './runtime-support.js';

export interface ExecutionOverrides {
  agentPreset?: string;
  toolsetPreset?: string;
  skillSlugs?: string[];
  model?: string;
}

export interface AgentBootstrapContext {
  options: NodeRuntimeOptions;
  provider: () => ProviderAdapter;
  store: InMemorySessionStore;
  configStore: RuntimeConfigStore;
  tools: ToolRegistry;
  toolsetPresets: Map<string, ReturnType<typeof import('@crowclaw/tools').listToolsetPresets>[number]>;
  skillRegistry: {
    resolve(): ParsedSkillFile[];
  };
  personaRegistry: {
    getActive(): { prompt?: string };
    getActivePrompt?(locale: SupportedLocale): string;
  };
  getPersonaPrompt: () => string | undefined;
  plugins: unknown;
  usageTracker: unknown;
  checkpointStore: CheckpointStore;
  autoResumedCheckpointIds: Set<string>;
  securityAuditLog: unknown;
  eventBus: EventBus;
  log: Logger;
  contextEngineReady: Promise<void>;
  getContextEngineResult: () => ContextEngineResult | null;
  frozenMemoryReady: Promise<unknown>;
  memoryProvider: {
    // #304 (v0.9.0 Hermes parity): recall/prefetch accept an optional
    // `options.sessionKey` so adapters that namespace by stable client key
    // can bind cross-/new/ recall to the right bucket. The extra arg is
    // optional — older provider implementations without it keep working.
    recall(
      sessionId: string,
      query: string,
      limit: number,
      scope?: unknown,
      scopeKey?: unknown,
      options?: { sessionKey?: string },
    ): Promise<Array<{ id: string; summary: string }>>;
    prefetch?: (
      sessionId: string,
      query: string,
      limit: number,
      options?: { sessionKey?: string },
    ) => Promise<Array<{ id: string; summary: string }>>;
  };
  userModelService: {
    getProfile(sessionId: string, userId: string): Promise<{ expertise: string[]; preferences: string[] }>;
    updateFromConversation(messages: unknown[], sessionId: string): Promise<unknown>;
  };
  frozenMemory: {
    size: number;
    formatForPrompt(): string;
    set(key: string, value: string, category?: string, sessionId?: string): void;
    prune(maxEntries: number): void;
    save(sessionId?: string): Promise<unknown>;
  };
  frozenUserProfile: {
    size: number;
    formatForPrompt(): string;
    set(key: string, value: string, category?: string, sessionId?: string): void;
    save(sessionId?: string): Promise<unknown>;
  };
  feedbackLedger: FeedbackLedger;
  messageStore: MessageStoreInterface;
  setActiveUsageSessionId: (sessionId: string | null) => void;
}

/**
 * Wrap a provider so every request carries the harness generation settings
 * unless the caller already set them. A Proxy keeps duck-typed capabilities
 * (generateStream, getModel, getToolUseGuidance, ...) visible to the agent
 * loop; withModel() results are wrapped too so model overrides keep them.
 */
export function withGenerationDefaults(
  provider: ProviderAdapter,
  defaults: { temperature?: number; maxTokens?: number },
): ProviderAdapter {
  if (defaults.temperature === undefined && defaults.maxTokens === undefined) return provider;
  const apply = (request: ProviderRequest): ProviderRequest => ({
    ...request,
    ...(request.temperature === undefined && defaults.temperature !== undefined ? { temperature: defaults.temperature } : {}),
    ...(request.maxTokens === undefined && defaults.maxTokens !== undefined ? { maxTokens: defaults.maxTokens } : {}),
  });
  return new Proxy(provider, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== 'function') return value;
      if (prop === 'generate' || prop === 'generateStream') {
        return (request: ProviderRequest) => (value as (r: ProviderRequest) => unknown).call(target, apply(request));
      }
      if (prop === 'withModel') {
        return (model: string) => withGenerationDefaults((value as (m: string) => ProviderAdapter).call(target, model), defaults);
      }
      return (value as (...args: unknown[]) => unknown).bind(target);
    },
  });
}

function readProcessEnv(name: string): string | undefined {
  return (globalThis as unknown as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name];
}

export function isInProgressCheckpoint(checkpoint: SessionCheckpoint): boolean {
  const metadata = checkpoint.metadata as SessionCheckpoint['metadata'] & { status?: string; checkpointStatus?: string };
  return metadata.status === 'in_progress' ||
    metadata.checkpointStatus === 'in_progress' ||
    checkpoint.metadata.label === 'in_progress';
}

export function createAgentBootstrap(ctx: AgentBootstrapContext) {
  let approvalWarning: 'ignored' | 'honored' | null = null;

  function getActiveConfigPreset(): ConfigPreset | null {
    return ctx.configStore.getActiveConfigPreset();
  }

  function buildConfiguredSkillManifests(overrides?: ExecutionOverrides): ParsedSkillFile[] {
    let skills = ctx.skillRegistry.resolve()
      .filter((skill) => ctx.configStore.isSkillEnabled(skill.manifest.name));

    if (overrides?.skillSlugs && overrides.skillSlugs.length > 0) {
      const allowed = new Set(overrides.skillSlugs);
      skills = skills.filter((s) => allowed.has(s.manifest.name));
    }

    // Harness ordering hints: filterAndBudgetSkills sorts by always, pinned,
    // priority rank, then name, which decides who survives the token budget.
    const harness = ctx.configStore.getHarnessSettings();
    const pinned = new Set(harness.pinnedSkills ?? []);
    const ranks = harness.skillPriority ?? {};
    if (pinned.size === 0 && Object.keys(ranks).length === 0) return skills;
    return skills.map((skill) => {
      const name = skill.manifest.name;
      const rank = ranks[name];
      if (!pinned.has(name) && rank === undefined) return skill;
      return {
        ...skill,
        manifest: {
          ...skill.manifest,
          ...(pinned.has(name) ? { pinned: true } : {}),
          ...(rank !== undefined ? { priority: rank } : {}),
        },
      };
    });
  }

  function buildConfiguredToolRegistry(overrides?: ExecutionOverrides): ToolRegistry {
    const activeToolset = overrides?.toolsetPreset ?? ctx.configStore.getActiveToolset();
    const disabledTools = new Set(ctx.configStore.getDisabledTools());
    // Tools named by the active config preset are added on top of the toolset.
    const presetTools = overrides?.toolsetPreset ? [] : (getActiveConfigPreset()?.tools ?? []);

    const customToolset = findCustomToolset(ctx.configStore.getHarnessSettings(), activeToolset);
    if (customToolset) {
      // Register in the user's order: it is the order the provider sees.
      const filtered = new ToolRegistry();
      for (const name of [...customToolset.tools, ...presetTools]) {
        if (disabledTools.has(name) || filtered.get(name)) continue;
        const definition = ctx.tools.get(name);
        if (definition) filtered.register(definition);
      }
      return filtered;
    }

    if (!activeToolset) {
      if (disabledTools.size === 0) {
        return ctx.tools;
      }
      const filtered = new ToolRegistry();
      for (const manifest of ctx.tools.list()) {
        if (disabledTools.has(manifest.name)) continue;
        const definition = ctx.tools.get(manifest.name);
        if (definition) filtered.register(definition);
      }
      return filtered;
    }

    const preset = ctx.toolsetPresets.get(activeToolset);
    if (!preset || preset.toolNames.length === 0) {
      if (disabledTools.size === 0) {
        return ctx.tools;
      }
      const filtered = new ToolRegistry();
      for (const manifest of ctx.tools.list()) {
        if (disabledTools.has(manifest.name)) continue;
        const definition = ctx.tools.get(manifest.name);
        if (definition) filtered.register(definition);
      }
      return filtered;
    }

    const filtered = new ToolRegistry();
    for (const manifest of ctx.tools.list()) {
      if (!preset.toolNames.includes(manifest.name) && !presetTools.includes(manifest.name)) continue;
      if (disabledTools.has(manifest.name)) continue;
      const definition = ctx.tools.get(manifest.name);
      if (definition) filtered.register(definition);
    }
    return filtered;
  }

  function resolveConfiguredAgentPreset(overrides?: ExecutionOverrides): { role: string; goal: string; backstory?: string } | undefined {
    if (overrides?.agentPreset) {
      const preset = getAgentPreset(overrides.agentPreset);
      if (preset) return { role: preset.role, goal: preset.goal, backstory: preset.backstory };
    }

    const configured = ctx.configStore.getAgentPreset();
    if (configured?.role?.trim() || configured?.goal?.trim() || configured?.backstory?.trim()) {
      return {
        role: configured.role,
        goal: configured.goal,
        backstory: configured.backstory
      };
    }

    const activePreset = ctx.configStore.getActivePreset();
    if (!activePreset) return undefined;

    const preset = getAgentPreset(activePreset);
    if (!preset) return undefined;

    return {
      role: preset.role,
      goal: preset.goal,
      backstory: preset.backstory
    };
  }

  /**
   * Model precedence: explicit request override > active config preset model
   * > harness primary model override > provider default.
   */
  function resolveModelOverride(overrides?: ExecutionOverrides): string | undefined {
    return overrides?.model
      ?? getActiveConfigPreset()?.model
      ?? ctx.configStore.getHarnessSettings().primaryModel
      ?? undefined;
  }

  function resolveProvider(overrides?: ExecutionOverrides): ProviderAdapter {
    const provider = ctx.provider();
    const model = resolveModelOverride(overrides);
    if (model) {
      if (isModelOverridable(provider)) {
        return provider.withModel(model);
      }
      ctx.log.warn('Model override requested but provider does not support withModel()', { requestedModel: model });
    }
    return provider;
  }

  /**
   * Turn the harness fallback chain into providers, in order. Entries are
   * provider slot names, `provider:model` specs, or bare model ids (run on the
   * primary provider's credentials via withModel). Unusable entries are
   * skipped with a warning instead of failing the turn.
   */
  function buildFallbackProviders(providerCfg: ProviderConfig | null): { providers: ProviderAdapter[]; names: string[] } {
    const chain = effectiveFallbackChain(ctx.configStore.getHarnessSettings(), providerCfg);
    const providers: ProviderAdapter[] = [];
    const names: string[] = [];
    const primary = ctx.provider();
    const primaryType = providerCfg?.primary?.provider;
    for (const entry of chain) {
      try {
        if ((FALLBACK_SLOT_NAMES as readonly string[]).includes(entry)) {
          const slot = providerCfg?.[entry as keyof ProviderConfig] as ProviderSlot | undefined;
          if (!slot) {
            ctx.log.warn('Fallback chain entry skipped: provider slot not configured', { entry });
            continue;
          }
          providers.push(createProviderFromSlot(slot));
          names.push(slot.provider);
          continue;
        }
        const colon = entry.indexOf(':');
        const prefix = colon > 0 ? entry.slice(0, colon) : '';
        const knownPrefix = ['openai', 'anthropic', 'openrouter', 'google', 'custom'].includes(prefix);
        const model = knownPrefix ? entry.slice(colon + 1) : entry;
        if (!knownPrefix || prefix === primaryType) {
          if (!isModelOverridable(primary)) {
            ctx.log.warn('Fallback chain entry skipped: primary provider cannot switch models', { entry });
            continue;
          }
          providers.push(primary.withModel(model));
          names.push(primaryType ?? 'primary');
          continue;
        }
        // Different provider family: reuse credentials from any configured
        // slot of that family; without one the call fails and the loop moves on.
        const sameFamily = (['primary', ...FALLBACK_SLOT_NAMES] as Array<keyof ProviderConfig>)
          .map((key) => providerCfg?.[key] as ProviderSlot | undefined)
          .find((slot) => slot?.provider === prefix && (slot.apiKey || slot.baseUrl));
        providers.push(createProviderFromSlot({
          name: entry,
          provider: prefix,
          model,
          ...(sameFamily?.apiKey ? { apiKey: sameFamily.apiKey } : {}),
          ...(sameFamily?.baseUrl ? { baseUrl: sameFamily.baseUrl } : {}),
        }));
        names.push(prefix);
      } catch (err: unknown) {
        ctx.log.warn('Fallback chain entry skipped', { entry, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { providers, names };
  }

  /**
   * Dangerous-tool approval stays on unless the operator both turns it off in
   * the agent config AND starts the runtime with CROWCLAW_ALLOW_UNGATED_TOOLS=1,
   * so a dashboard toggle alone can never silently remove the gate.
   */
  function resolveApprovalRequirement(): boolean {
    if (ctx.configStore.getAgentConfig().requireApprovalForDangerousTools !== false) return true;
    const optIn = readProcessEnv('CROWCLAW_ALLOW_UNGATED_TOOLS');
    if (optIn === '1' || optIn === 'true') {
      if (approvalWarning !== 'honored') {
        approvalWarning = 'honored';
        ctx.log.warn('Dangerous-tool approval disabled by agent config (CROWCLAW_ALLOW_UNGATED_TOOLS=1)', { component: 'security' });
      }
      return false;
    }
    if (approvalWarning !== 'ignored') {
      approvalWarning = 'ignored';
      ctx.log.warn('requireApprovalForDangerousTools=false ignored; set CROWCLAW_ALLOW_UNGATED_TOOLS=1 to honor it', { component: 'security' });
    }
    return true;
  }

  /** `system` prompt section: identity name + system prompt + active preset append. */
  function buildHarnessSystemPrompt(): string | undefined {
    const agentConfig = ctx.configStore.getAgentConfig();
    const parts = [
      agentConfig.name?.trim() ? `Your name is ${agentConfig.name.trim()}.` : null,
      agentConfig.systemPrompt?.trim() || null,
      getActiveConfigPreset()?.systemPromptAppend?.trim() || null,
    ].filter((part): part is string => !!part);
    return parts.length > 0 ? parts.join('\n\n') : undefined;
  }

  function defaultApprovalDecider(tool: { manifest: { dangerLevel?: string } }): Promise<boolean> {
    const level = tool.manifest.dangerLevel;
    if (!level || level === 'low') {
      return Promise.resolve(true);
    }
    if (level === 'medium') {
      ctx.log.warn('Tool with medium danger level auto-approved', { dangerLevel: 'medium' });
      return Promise.resolve(true);
    }
    ctx.log.warn('Tool rejected by default approval decider', { dangerLevel: level });
    return Promise.resolve(false);
  }

  function instrumentToolRegistry(registry: ToolCatalog & ToolExecutor): ToolCatalog & ToolExecutor {
    return {
      list(): ToolManifest[] {
        return registry.list();
      },
      get(name: string): ToolDefinition | undefined {
        return registry.get(name);
      },
      async execute(name: string, input: Record<string, unknown>, context: ToolExecutionContext): Promise<ToolExecutionResult> {
        // Prefer the provider's toolCallId when the loop supplies one so bus
        // events correlate 1:1 with the loop's own tool-start/tool-end frames.
        const providedCallId = (context as { toolCallId?: unknown }).toolCallId;
        const callId = typeof providedCallId === 'string' && providedCallId.length > 0
          ? providedCallId
          : (typeof crypto !== 'undefined' && typeof (crypto as { randomUUID?: () => string }).randomUUID === 'function')
            ? (crypto as { randomUUID: () => string }).randomUUID()
            : `call-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        const sessionId = (context as { sessionId?: string }).sessionId;
        const startedAt = performance.now();
        ctx.eventBus.emit('tool:start', {
          callId,
          toolName: name,
          sessionId,
          args: input,
          startedAt: new Date().toISOString(),
        });
        try {
          const result = await registry.execute(name, input, context);
          const durationMs = Math.round(performance.now() - startedAt);
          ctx.eventBus.emit('tool:complete', {
            callId,
            toolName: name,
            sessionId,
            ok: result.ok,
            durationMs,
            output: result.output.length > 4000 ? `${result.output.slice(0, 4000)}…[truncated]` : result.output,
            outputLength: result.output.length,
            metadata: result.metadata,
          });
          return result;
        } catch (err) {
          const durationMs = Math.round(performance.now() - startedAt);
          ctx.eventBus.emit('tool:complete', {
            callId,
            toolName: name,
            sessionId,
            ok: false,
            durationMs,
            output: err instanceof Error ? err.message : String(err),
            error: true,
          });
          throw err;
        }
      }
    };
  }

  function createConfiguredAgent(overrides?: ExecutionOverrides, locale?: SupportedLocale): AgentLoop {
    const activePersonaPrompt = (
      ctx.personaRegistry.getActivePrompt?.(locale ?? 'en') ??
      ctx.personaRegistry.getActive().prompt ??
      ctx.getPersonaPrompt()
    );
    const providerCfg = ctx.configStore.getProviderConfig();
    const agentConfig = ctx.configStore.getAgentConfig();
    const harness = ctx.configStore.getHarnessSettings();
    const generation = { temperature: agentConfig.temperature, maxTokens: agentConfig.maxTokens };
    const fallback = buildFallbackProviders(providerCfg);
    const fallbackProviders = fallback.providers.map((p) => withGenerationDefaults(p, generation));
    // Compression keeps provider defaults: a low output cap would truncate summaries.
    const compressionProvider = providerCfg?.compression ? createProviderFromSlot(providerCfg.compression) : undefined;
    const harnessSystemPrompt = buildHarnessSystemPrompt();

    return new AgentLoop(withGenerationDefaults(resolveProvider(overrides), generation), instrumentToolRegistry(buildConfiguredToolRegistry(overrides)), ctx.store, {
      plugins: ctx.plugins as never,
      runtimeName: 'node',
      skills: buildConfiguredSkillManifests(overrides),
      agentPreset: resolveConfiguredAgentPreset(overrides),
      personaPrompt: activePersonaPrompt,
      ...(harnessSystemPrompt || harness.promptSections
        ? { prompt: { systemPrompt: harnessSystemPrompt, sections: harness.promptSections } }
        : {}),
      usageTracker: ctx.usageTracker as never,
      checkpointStore: ctx.checkpointStore,
      autoCheckpoint: ctx.options.autoCheckpoint ?? false,
      maxToolIterations: agentConfig.maxToolIterations,
      concurrentToolCalls: agentConfig.concurrentToolCalls,
      synthesizeOnExhaustion: agentConfig.synthesizeOnExhaustion,
      maxToolResultLength: agentConfig.maxToolResultLength,
      requireApprovalForDangerousTools: resolveApprovalRequirement(),
      approvalDecider: defaultApprovalDecider,
      securityAuditLog: ctx.securityAuditLog as never,
      eventBus: ctx.eventBus,
      providerName: providerCfg?.primary?.provider ?? 'openai-compatible',
      securityPolicy: {
        redactToolOutput: ctx.configStore.getSecurityPolicy().redactToolOutput,
        scanUserInput: ctx.configStore.getSecurityPolicy().scanUserInput,
        scanCommands: ctx.configStore.getSecurityPolicy().scanCommands,
        blockDangerousCommands: ctx.configStore.getSecurityPolicy().blockDangerousCommands,
      },
      ...(fallbackProviders.length > 0 ? { fallbackProviders, fallbackProviderNames: fallback.names } : {}),
      ...(compressionProvider ? { compressionProvider } : {}),
    });
  }

  async function autoResumeFromInProgressCheckpoint(sessionId: string): Promise<void> {
    if (ctx.options.autoResumeCheckpoints === false) return;
    const session = await ctx.store.get(sessionId);
    if (!session) return;
    const checkpoints = await ctx.checkpointStore.listBySession(sessionId);
    const checkpoint = checkpoints.slice().reverse().find((cp) => isInProgressCheckpoint(cp) && !ctx.autoResumedCheckpointIds.has(cp.id));
    if (!checkpoint) return;
    const restored = restoreFromCheckpoint(checkpoint, session);
    await ctx.store.put(restored.session);
    ctx.autoResumedCheckpointIds.add(checkpoint.id);
    ctx.eventBus.emit('session:resumed', {
      sessionId,
      action: 'checkpoint:auto-resume',
      checkpointId: checkpoint.id,
      reason: 'in_progress_checkpoint',
      messageCount: restored.session.messages.length,
    });
  }

  async function runConfiguredAgent(input: {
    sessionId: string;
    userMessage: string;
    userId?: string;
    workspaceId?: string;
    systemPrompt: string;
    locale?: SupportedLocale;
    /**
     * #304 (v0.9.0 Hermes parity): stable client-supplied memory namespace
     * key (Telegram chat_id, install ID, etc.). Plumbed into the memory
     * provider so cross-/new/ recall hits the same bucket.
     */
    sessionKey?: string;
  }, overrides?: ExecutionOverrides) {
    let memories: string[] = [];
    const contextAssembleStartedAt = performance.now();
    ctx.eventBus.emit('context:assemble_start', { sessionId: input.sessionId });
    await ctx.contextEngineReady;
    await ctx.frozenMemoryReady;
    await autoResumeFromInProgressCheckpoint(input.sessionId);

    try {
      // #304 (v0.9.0): forward sessionKey so adapters that namespace by
      // stable client identity (instead of rotating sessionId) bind recall
      // to the right bucket. Optional — providers without the extra arg
      // ignore it and keep the v0.8 behaviour.
      const memoryOptions = input.sessionKey ? { sessionKey: input.sessionKey } : undefined;
      const recallPromise = ctx.memoryProvider.prefetch
        ? ctx.memoryProvider.prefetch(input.sessionId, input.userMessage, 5, memoryOptions)
        : ctx.memoryProvider.recall(input.sessionId, input.userMessage, 5, undefined, undefined, memoryOptions);
      const [recalled, profile] = await Promise.all([
        recallPromise,
        ctx.userModelService.getProfile(input.sessionId, input.userId ?? 'default-user'),
      ]);
      if (recalled.length > 0) {
        ctx.eventBus.emit('memory:recalled', {
          sessionId: input.sessionId,
          query: input.userMessage,
          hits: recalled.length,
          ids: recalled.map((r) => r.id),
          summaries: recalled.map((r) => r.summary.slice(0, 200)),
        });
      }
      memories = recalled.map(r => r.summary);
      if (profile.expertise.length > 0 || profile.preferences.length > 0) {
        const profileParts: string[] = [];
        if (profile.expertise.length > 0) {
          profileParts.push(`User expertise: ${profile.expertise.slice(0, 8).join(', ')}`);
        }
        if (profile.preferences.length > 0) {
          profileParts.push(`User preferences: ${profile.preferences.slice(0, 5).join('; ')}`);
        }
        memories.push(...profileParts);
      }
    } catch {
      // Memory recall failed — proceed without memories.
    }

    if (ctx.frozenMemory.size > 0) {
      memories.push(ctx.frozenMemory.formatForPrompt());
    }
    if (ctx.frozenUserProfile.size > 0) {
      memories.push(ctx.frozenUserProfile.formatForPrompt());
    }

    const contextEngineResult = ctx.getContextEngineResult();
    if (contextEngineResult && contextEngineResult.files.length > 0) {
      memories.push(formatContextForPrompt(contextEngineResult));
    }

    const feedbackDigest = ctx.feedbackLedger.getDigest(30);
    if (feedbackDigest) {
      memories.push(feedbackDigest);
    }
    ctx.eventBus.emit('context:assemble_end', {
      sessionId: input.sessionId,
      memoryCount: memories.length,
      durationMs: Math.round(performance.now() - contextAssembleStartedAt),
    });

    const providerCfg = ctx.configStore.getProviderConfig();
    // The complexity router only picks a model when nothing else pinned one.
    if (providerCfg?.fast && !resolveModelOverride(overrides)) {
      const complexity = scoreComplexity(input.userMessage, buildConfiguredToolRegistry(overrides).list().length);
      const selectedModel = selectModelForComplexity(complexity, providerCfg.primary.model, providerCfg.fast.model);
      if (selectedModel !== providerCfg.primary.model) {
        overrides = { ...overrides, model: selectedModel };
      }
    }

    const turnStartedAt = new Date().toISOString();
    ctx.setActiveUsageSessionId(input.sessionId);
    // An operator system prompt replaces the per-entrypoint default prompt
    // (it renders in the `system` section); AgentLoop still appends its
    // safety notices to the now-empty base section.
    const hasOperatorPrompt = !!ctx.configStore.getAgentConfig().systemPrompt?.trim();
    let result: Awaited<ReturnType<AgentLoop['run']>>;
    try {
      result = await createConfiguredAgent(overrides, input.locale).run({
        agentId: ctx.options.agentId ?? 'crowclaw',
        ...input,
        ...(hasOperatorPrompt ? { systemPrompt: '' } : {}),
        memories,
      });
    } finally {
      ctx.setActiveUsageSessionId(null);
    }

    const allMsgs = result.session.messages;
    const newMsgs = allMsgs.filter(
      (m: { createdAt?: string }) => m.createdAt && m.createdAt >= turnStartedAt
    );
    if (newMsgs.length > 0) {
      const storedMsgs = newMsgs.map((m: { role: string; content: string; name?: string; createdAt?: string; metadata?: Record<string, unknown> }) => ({
        id: crypto.randomUUID(),
        sessionId: input.sessionId,
        role: m.role as 'system' | 'user' | 'assistant' | 'tool',
        content: m.content,
        name: m.name,
        createdAt: m.createdAt ?? new Date().toISOString(),
        metadata: m.metadata,
      }));
      void ctx.messageStore.appendBatch(storedMsgs).catch(() => {});
    }

    void (async () => {
      try {
        await ctx.userModelService.updateFromConversation(result.session.messages, input.sessionId);

        const profile = await ctx.userModelService.getProfile(input.sessionId, input.userId ?? 'default-user');
        if (profile.expertise.length > 0) {
          ctx.frozenUserProfile.set('expertise', profile.expertise.join(', '), 'profile', input.sessionId);
        }
        if (profile.preferences.length > 0) {
          ctx.frozenUserProfile.set('preferences', profile.preferences.join('; '), 'profile', input.sessionId);
        }
        await ctx.frozenUserProfile.save(input.sessionId);

        const turnToolMsgs = newMsgs.filter((m: { role: string }) => m.role === 'tool');
        for (const tm of turnToolMsgs.slice(-3)) {
          const name = (tm as { name?: string }).name ?? 'tool';
          const content = (tm as { content: string }).content;
          if (content && content.length > 10 && content.length < 500) {
            ctx.frozenMemory.set(`tool:${name}:${input.sessionId.slice(-6)}`, content.slice(0, 300), 'tool-result', input.sessionId);
          }
        }
        const assistantMsgs = newMsgs.filter((m: { role: string }) => m.role === 'assistant');
        const lastAssistant = assistantMsgs.at(-1) as { content: string } | undefined;
        if (lastAssistant?.content && /\b(decided|confirmed|set|created|updated|fixed|completed)\b/i.test(lastAssistant.content)) {
          const fact = lastAssistant.content.slice(0, 200);
          ctx.frozenMemory.set(`decision:${input.sessionId.slice(-6)}`, fact, 'decision', input.sessionId);
        }
        ctx.frozenMemory.prune(100);
        await ctx.frozenMemory.save(input.sessionId);
      } catch { /* best-effort */ }
    })();

    for (const tr of result.toolResults) {
      ctx.feedbackLedger.record({
        timestamp: new Date().toISOString(),
        toolName: tr.toolName,
        ok: tr.ok,
        error: tr.ok ? undefined : tr.output.slice(0, 200),
        sessionId: input.sessionId,
      });
    }

    return result;
  }

  return {
    buildConfiguredToolRegistry,
    createConfiguredAgent,
    runConfiguredAgent,
  };
}
