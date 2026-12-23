import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderRequest, ProviderResponse } from '@crowclaw/core';
import { createNodeRuntime } from '../packages/runtime-node/src/index.js';

// v0.10.0: gateway debouncer leader election + Telegram webhook reply retry.

class CountingProvider {
  readonly requests: ProviderRequest[] = [];

  async generate(request: ProviderRequest): Promise<ProviderResponse> {
    this.requests.push(request);
    return { assistantMessage: `handled:${request.messages.at(-1)?.content ?? ''}` };
  }
}

function telegramUpdate(updateId: number, text: string) {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1_700_000_000,
      text,
      from: { id: 42 },
      chat: { id: 99, type: 'private' },
    },
  };
}

async function createTelegramRuntime(provider: CountingProvider) {
  const runtime = createNodeRuntime({ provider, telegramWebhookSecret: 'tg-secret', configStorePath: null });
  await runtime.fetch(new Request('http://localhost/api/gateway/telegram/policy', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dmPolicy: 'open', groupPolicy: 'open' }),
  }));
  const existing = runtime.configStore.getGatewayConfig('telegram') ?? {};
  runtime.configStore.setGatewayConfig('telegram', { ...existing, token: 'bot-token' } as never);
  return runtime;
}

function postUpdate(runtime: { fetch(request: Request): Promise<Response> }, updateId: number, text: string) {
  return runtime.fetch(new Request('http://localhost/webhooks/telegram', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'tg-secret' },
    body: JSON.stringify(telegramUpdate(updateId, text)),
  }));
}

function stubTelegramApi(sendMessageResults: Array<{ ok: boolean; description?: string }>) {
  const sendMessageBodies: Array<{ chat_id: string; text: string }> = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith('/sendMessage')) {
      sendMessageBodies.push(JSON.parse(String(init?.body)));
      const next = sendMessageResults.shift() ?? { ok: true };
      return Response.json(next.ok ? { ok: true, result: { message_id: 1 } } : { ok: false, description: next.description });
    }
    return Response.json({ ok: true, result: true });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { sendMessageBodies };
}

describe('gateway debouncer leader election (webhook routes)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('three rapid Telegram messages produce one agent run and one reply', async () => {
    const provider = new CountingProvider();
    const runtime = await createTelegramRuntime(provider);
    const { sendMessageBodies } = stubTelegramApi([]);

    const responses = await Promise.all([
      postUpdate(runtime, 101, 'first'),
      postUpdate(runtime, 102, 'second'),
      postUpdate(runtime, 103, 'third'),
    ]);
    const payloads = await Promise.all(responses.map((r) => r.json() as Promise<Record<string, unknown>>));

    expect(responses.every((r) => r.status === 200)).toBe(true);
    const merged = payloads.filter((p) => p.merged === true);
    const leaders = payloads.filter((p) => typeof p.finalResponse === 'string');
    expect(merged).toHaveLength(2);
    expect(merged.every((p) => p.sessionId === 'telegram:99')).toBe(true);
    expect(leaders).toHaveLength(1);

    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.messages.find((m) => m.role === 'user')?.content).toBe('first\nsecond\nthird');
    expect(sendMessageBodies).toHaveLength(1);
    expect(sendMessageBodies[0]?.chat_id).toBe('99');
    expect(sendMessageBodies[0]?.text).toContain('first\nsecond\nthird');
    await runtime.shutdown();
  });

  it('retries the Telegram webhook reply through the shared delivery helper', async () => {
    const provider = new CountingProvider();
    const runtime = await createTelegramRuntime(provider);
    // First attempt fails with a non-parse error so the retry policy (not the
    // Markdown fallback inside sendTelegramMessage) is what re-sends.
    const { sendMessageBodies } = stubTelegramApi([{ ok: false, description: 'Too Many Requests: retry after 1' }]);
    const outbound: unknown[] = [];
    runtime.eventBus.subscribe((event) => { if (event.type === 'gateway:outbound') outbound.push(event); });

    const response = await postUpdate(runtime, 201, 'hello');
    expect(response.status).toBe(200);
    expect(provider.requests).toHaveLength(1);
    expect(sendMessageBodies).toHaveLength(2);
    expect(outbound).toHaveLength(2);
    await runtime.shutdown();
  });
});
