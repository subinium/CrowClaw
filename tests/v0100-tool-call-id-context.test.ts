import { describe, expect, it } from 'vitest';
import type {
  AgentStreamEvent,
  ConversationMessage,
  ProviderAdapter,
  ProviderRequest,
  ProviderResponse,
  ToolCatalog,
  ToolExecutionContext,
  ToolExecutionResult,
  ToolExecutor,
} from '@crowclaw/core';
import { AgentLoop } from '@crowclaw/core';
import type { StreamChunk, StreamingProviderAdapter } from '@crowclaw/core/streaming';
import { InMemorySessionStore } from '@crowclaw/storage';
import { ToolRegistry } from '@crowclaw/tools';

class OneToolCallProvider implements ProviderAdapter, StreamingProviderAdapter {
  private calls = 0;
  async generate(_request: ProviderRequest): Promise<ProviderResponse> {
    return { assistantMessage: 'unused' };
  }
  async *generateStream(_request: ProviderRequest): AsyncGenerator<StreamChunk> {
    this.calls += 1;
    if (this.calls === 1) {
      yield { type: 'tool_use_start', toolName: 'echo', toolCallId: 'toolu_provider_1' };
      yield { type: 'tool_use_delta', toolInput: '{"msg":"hi"}' };
      yield { type: 'tool_use_end', toolName: 'echo', toolCallId: 'toolu_provider_1' };
      yield { type: 'done' };
    } else {
      yield { type: 'text', text: 'done' };
      yield { type: 'done' };
    }
  }
}

describe('ToolExecutionContext.toolCallId', () => {
  it('carries the provider tool call id the stream frames use', async () => {
    const registry = new ToolRegistry().register({
      manifest: {
        name: 'echo', description: 'Echo', runtime: 'worker', streaming: false, stateful: false,
        requiresWorkspace: false, requiresNetwork: false, dangerLevel: 'low',
      },
      async execute(input: Record<string, unknown>): Promise<ToolExecutionResult> {
        return { toolName: 'echo', runtime: 'worker', ok: true, output: JSON.stringify(input) };
      },
    });
    const seen: Array<string | undefined> = [];
    // Same shape as the runtime's instrumented registry wrapper.
    const tools: ToolCatalog & ToolExecutor = {
      list: () => registry.list(),
      get: (name) => registry.get(name),
      execute: (name, input, context: ToolExecutionContext) => {
        seen.push(context.toolCallId);
        return registry.execute(name, input, context);
      },
    };
    const agent = new AgentLoop(new OneToolCallProvider(), tools, new InMemorySessionStore(), { maxToolIterations: 3 });
    const events: AgentStreamEvent[] = [];
    for await (const event of agent.runStreaming({
      userMessage: 'go',
      sessionState: { agentId: 't', sessionId: 's', messages: [] as ConversationMessage[], updatedAt: new Date().toISOString() },
    })) {
      events.push(event);
    }
    const start = events.find((e) => e.type === 'tool-start') as { toolCallId: string } | undefined;
    expect(start?.toolCallId).toBeTruthy();
    expect(seen).toEqual([start?.toolCallId]);
  });
});
