import { describe, expect, it } from 'vitest';
import type { ToolDefinition, ToolExecutionResult } from '@crowclaw/core';
import { ToolRegistry } from '@crowclaw/tools';
import { executeWithTools } from '@crowclaw/sandbox-executor';
import { buildUnderscoreAliases } from '../packages/sandbox-executor/src/tool-rpc.js';

// v0.10.0: underscore aliases were assigned onto the Proxy *handler* object,
// which a Proxy never reads, so `tools.web_fetch(...)` reached the bridge as
// `web_fetch` and the allowlist rejected it.

function makeTool(name: string, calls: string[]): ToolDefinition {
  return {
    manifest: {
      name,
      description: `test tool ${name}`,
      runtime: 'worker',
      streaming: false,
      stateful: false,
      requiresWorkspace: false,
      requiresNetwork: false,
      dangerLevel: 'low',
    },
    async execute(input): Promise<ToolExecutionResult> {
      calls.push(name);
      return { toolName: name, runtime: 'worker', ok: true, output: JSON.stringify({ name, input }) };
    },
  };
}

function registryWith(names: string[], calls: string[]): ToolRegistry {
  const registry = new ToolRegistry();
  for (const name of names) registry.register(makeTool(name, calls));
  return registry;
}

describe('buildUnderscoreAliases', () => {
  it('maps identifier-safe aliases to allowlisted canonical names', () => {
    expect(buildUnderscoreAliases(['web.fetch', 'browser.wait-for', 'echo'])).toEqual({
      web_fetch: 'web.fetch',
      browser_wait_for: 'browser.wait-for',
    });
  });

  it('drops ambiguous aliases and never shadows an exact allowlisted name', () => {
    expect(buildUnderscoreAliases(['a.b_c', 'a_b.c'])).toEqual({});
    expect(buildUnderscoreAliases(['web.fetch', 'web_fetch'])).toEqual({});
  });
});

describe('sandbox tools proxy underscore aliases', () => {
  it('lets allowlisted tools be called through the underscore alias', async () => {
    const calls: string[] = [];
    const result = await executeWithTools({
      language: 'js',
      code: `
        const out = await tools.web_fetch({ url: 'https://example.com' });
        return JSON.parse(out);
      `,
      toolRegistry: registryWith(['web.fetch'], calls),
      sessionId: 'alias-ok',
      policy: { allowedTools: ['web.fetch'] },
    });

    expect(result.error).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(calls).toEqual(['web.fetch']);
    expect(result.toolCalls.map((c) => [c.name, c.ok])).toEqual([['web.fetch', true]]);
    expect(result.returnValue).toEqual({ name: 'web.fetch', input: { url: 'https://example.com' } });
  });

  it('still rejects aliases of tools outside the allowlist', async () => {
    const calls: string[] = [];
    const result = await executeWithTools({
      language: 'js',
      code: `
        try {
          await tools.terminal_exec({ command: 'id' });
          return 'called';
        } catch (err) {
          return err.message;
        }
      `,
      toolRegistry: registryWith(['web.fetch', 'terminal.exec'], calls),
      sessionId: 'alias-denied',
      policy: { allowedTools: ['web.fetch'] },
    });

    expect(calls).toEqual([]);
    expect(result.returnValue).toMatch(/terminal_exec.*not in the sandbox allowedTools list/);
    expect(result.toolCalls).toEqual([expect.objectContaining({ name: 'terminal_exec', ok: false })]);
  });

  it('does not treat the tools proxy as a thenable', async () => {
    const calls: string[] = [];
    const result = await executeWithTools({
      language: 'js',
      code: `
        const t = await tools;
        return typeof t.web_fetch;
      `,
      toolRegistry: registryWith(['web.fetch'], calls),
      sessionId: 'alias-thenable',
      policy: { allowedTools: ['web.fetch'], timeoutMs: 2000 },
    });

    expect(result.ok).toBe(true);
    expect(result.returnValue).toBe('function');
    expect(result.toolCalls).toEqual([]);
  });
});
