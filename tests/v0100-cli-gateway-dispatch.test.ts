import { describe, expect, it, vi } from 'vitest';
import type { ProviderRequest, ProviderResponse } from '@crowclaw/core';
import type { NormalizedInboundMessage } from '@crowclaw/gateway';
import { createCliGatewayDispatcher, CLI_GATEWAY_ERROR_REPLY } from '../packages/cli/src/gateway-dispatch.js';
import { createNodeRuntime } from '../packages/runtime-node/src/index.js';

// v0.10.0: the CLI long-poll gateway path posted `{ message }` to
// /api/sessions/gateway-<platform>-<chat> and read `reply ?? message`, but the
// route reads `userMessage` and returns `finalResponse`, so replies were always
// empty and the session key differed from the webhook path's `telegram:<chat>`.

function inbound(overrides: Partial<NormalizedInboundMessage> = {}): NormalizedInboundMessage {
  return {
    platform: 'telegram',
    channelId: '99',
    userId: '42',
    text: 'hello from telegram',
    raw: { update_id: 7, message: { chat: { id: 99, type: 'private' } } },
    receivedAt: new Date(0).toISOString(),
    externalChatId: '99',
    externalUserId: '42',
    deliveryId: '7',
    ...overrides,
  };
}

function fakeRuntime(handler: (request: Request) => Promise<Response>) {
  const requests: Array<{ url: string; body: Record<string, unknown>; headers: Headers }> = [];
  const fetch = vi.fn(async (request: Request) => {
    requests.push({ url: request.url, body: await request.clone().json(), headers: request.headers });
    return handler(request);
  });
  return { fetch, requests };
}

describe('createCliGatewayDispatcher (fake runtime)', () => {
  it('posts userMessage to the webhook-compatible session key and returns finalResponse', async () => {
    const runtime = fakeRuntime(async () => Response.json({ finalResponse: 'agent says hi', session: {} }));
    const dispatch = createCliGatewayDispatcher(runtime);

    await expect(dispatch(inbound())).resolves.toBe('agent says hi');
    expect(runtime.requests).toHaveLength(1);
    expect(new URL(runtime.requests[0]!.url).pathname).toBe('/api/sessions/telegram:99/message');
    expect(runtime.requests[0]!.body).toEqual({ userMessage: 'hello from telegram', userId: '42', workspaceId: '99' });
  });

  it('builds requests through the injected factory (dashboard token header)', async () => {
    const runtime = fakeRuntime(async () => Response.json({ finalResponse: 'ok' }));
    const dispatch = createCliGatewayDispatcher(runtime, {
      buildRequest: (url, init) => {
        const headers = new Headers(init.headers);
        headers.set('authorization', 'Bearer dash');
        return new Request(url, { ...init, headers });
      },
    });
    await dispatch(inbound());
    expect(runtime.requests[0]!.headers.get('authorization')).toBe('Bearer dash');
  });

  it('returns the error reply when the session route fails', async () => {
    const runtime = fakeRuntime(async () => Response.json({ error: 'boom' }, { status: 500 }));
    await expect(createCliGatewayDispatcher(runtime)(inbound())).resolves.toBe(CLI_GATEWAY_ERROR_REPLY);
  });

  it('returns an empty reply when the response has no finalResponse', async () => {
    const runtime = fakeRuntime(async () => Response.json({ ok: true }));
    await expect(createCliGatewayDispatcher(runtime)(inbound())).resolves.toBe('');
  });

  it('drops denied senders without running the agent', async () => {
    const runtime = {
      ...fakeRuntime(async () => Response.json({ finalResponse: 'should not run' })),
      gatewayIngress: { enforceAccess: vi.fn(() => Response.json({ ok: false }, { status: 403 })) },
    };
    await expect(createCliGatewayDispatcher(runtime)(inbound())).resolves.toBe('');
    expect(runtime.fetch).not.toHaveBeenCalled();
  });

  it('skips duplicate deliveries and releases the claim when the run fails', async () => {
    const claimed = new Set<string>();
    const idempotencyStore = {
      markIfAbsent: vi.fn(async (key: string) => (claimed.has(key) ? false : (claimed.add(key), true))),
      has: async (key: string) => claimed.has(key),
      mark: async (key: string) => { claimed.add(key); },
      unmark: vi.fn(async (key: string) => { claimed.delete(key); }),
    };
    let fail = true;
    const runtime = {
      ...fakeRuntime(async () => (fail ? new Response('nope', { status: 502 }) : Response.json({ finalResponse: 'done' }))),
      gatewayIngress: { enforceAccess: () => null, idempotencyStore },
    };
    const dispatch = createCliGatewayDispatcher(runtime);

    await expect(dispatch(inbound())).resolves.toBe(CLI_GATEWAY_ERROR_REPLY);
    expect(idempotencyStore.unmark).toHaveBeenCalledWith('telegram:99:7');

    fail = false;
    await expect(dispatch(inbound())).resolves.toBe('done');
    await expect(dispatch(inbound())).resolves.toBe('');
    expect(runtime.fetch).toHaveBeenCalledTimes(2);
  });

  it('replies only from the debounce leader with the merged text', async () => {
    const runtime = {
      ...fakeRuntime(async (request) => Response.json({ finalResponse: `echo:${(await request.json() as { userMessage: string }).userMessage}` })),
      gatewayIngress: {
        enforceAccess: () => null,
        debouncer: {
          debounce: vi.fn(async (_p: string, _u: string, _c: string, text: string) => (text === 'last' ? 'first\nlast' : { merged: true as const })),
        },
      },
    };
    const dispatch = createCliGatewayDispatcher(runtime);
    await expect(dispatch(inbound({ text: 'first', deliveryId: '1' }))).resolves.toBe('');
    await expect(dispatch(inbound({ text: 'last', deliveryId: '2' }))).resolves.toBe('echo:first\nlast');
    expect(runtime.fetch).toHaveBeenCalledTimes(1);
  });
});

class CountingProvider {
  readonly requests: ProviderRequest[] = [];

  async generate(request: ProviderRequest): Promise<ProviderResponse> {
    this.requests.push(request);
    return { assistantMessage: `handled:${request.messages.at(-1)?.content ?? ''}` };
  }
}

describe('createCliGatewayDispatcher (node runtime)', () => {
  it('applies the runtime access policy and shares the webhook session key', async () => {
    const provider = new CountingProvider();
    const runtime = createNodeRuntime({ provider, configStorePath: null });
    const dispatch = createCliGatewayDispatcher(runtime);

    // No telegram policy configured yet -> denied like the webhook path.
    await expect(dispatch(inbound({ deliveryId: '1' }))).resolves.toBe('');
    expect(provider.requests).toHaveLength(0);

    await runtime.fetch(new Request('http://localhost/api/gateway/telegram/policy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dmPolicy: 'open', groupPolicy: 'open' }),
    }));

    await expect(dispatch(inbound({ deliveryId: '2' }))).resolves.toBe('handled:hello from telegram');
    expect(provider.requests).toHaveLength(1);
    const session = await runtime.store.get('telegram:99');
    expect(session?.sessionId).toBe('telegram:99');
    await runtime.shutdown();
  });

  it('merges rapid long-poll messages into one agent run', async () => {
    const provider = new CountingProvider();
    const runtime = createNodeRuntime({ provider, configStorePath: null });
    await runtime.fetch(new Request('http://localhost/api/gateway/telegram/policy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dmPolicy: 'open', groupPolicy: 'open' }),
    }));
    const dispatch = createCliGatewayDispatcher(runtime);

    const replies = await Promise.all([
      dispatch(inbound({ text: 'a', deliveryId: '11' })),
      dispatch(inbound({ text: 'b', deliveryId: '12' })),
      dispatch(inbound({ text: 'c', deliveryId: '13' })),
    ]);
    expect(replies.filter(Boolean)).toEqual(['handled:a\nb\nc']);
    expect(provider.requests).toHaveLength(1);
    await runtime.shutdown();
  });
});
