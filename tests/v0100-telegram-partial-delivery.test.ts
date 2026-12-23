import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendTelegramMessage } from '../packages/gateway/src/index.js';
import { executeWithRetry } from '../packages/gateway/src/retry.js';

type Reply = { ok: boolean; description?: string; result?: { message_id: number }; parameters?: { retry_after: number } };

function mockTelegram(replies: Reply[]) {
  const sent: string[] = [];
  let call = 0;
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    sent.push(String((JSON.parse(String(init?.body)) as { text: string }).text));
    const reply = replies[Math.min(call, replies.length - 1)] ?? { ok: true };
    call++;
    return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
  }));
  return sent;
}

const ok = (id: number): Reply => ({ ok: true, result: { message_id: id } });
const fail: Reply = { ok: false, description: 'Too Many Requests', parameters: { retry_after: 0.01 } };
const longText = `${'a'.repeat(4000)}\n${'b'.repeat(4000)}\n${'c'.repeat(100)}`;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sendTelegramMessage partial delivery', () => {
  it('retries a failed later chunk in place instead of resending earlier chunks', async () => {
    const sent = mockTelegram([ok(1), fail, ok(2), ok(3)]);
    const result = await sendTelegramMessage('token', 'chat', longText);
    expect(result.ok).toBe(true);
    // chunk 0 once, chunk 1 twice (fail + retry), chunk 2 once
    expect(sent).toHaveLength(4);
    expect(sent[0]?.startsWith('a')).toBe(true);
    expect(sent[1]?.startsWith('b')).toBe(true);
    expect(sent[2]?.startsWith('b')).toBe(true);
    expect(sent[3]?.startsWith('c')).toBe(true);
  });

  it('marks a later-chunk failure as non-retryable and executeWithRetry stops', async () => {
    const sent = mockTelegram([ok(1), fail, fail, fail, fail, fail, fail]);
    const outcome = await executeWithRetry(
      () => sendTelegramMessage('token', 'chat', longText),
      { maxAttempts: 4, baseDelayMs: 1 },
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.attempts).toBe(1);
    expect(outcome.value).toMatchObject({ retryable: false, deliveredChunks: 1 });
    // chunk 0 sent exactly once: no duplicate of already-delivered content
    expect(sent.filter((text) => text.startsWith('a'))).toHaveLength(1);
  });

  it('still lets the outer retry handle a first-chunk failure', async () => {
    const sent = mockTelegram([fail, ok(1), ok(2), ok(3)]);
    const outcome = await executeWithRetry(
      () => sendTelegramMessage('token', 'chat', longText),
      { maxAttempts: 3, baseDelayMs: 1 },
    );
    expect(outcome.ok).toBe(true);
    expect(outcome.attempts).toBe(2);
    expect(sent.filter((text) => text.startsWith('a'))).toHaveLength(2);
  });
});
