/**
 * v0.10.0 — lazy BPE tokenizer.
 *
 * `@crowclaw/providers` no longer imports the gpt-tokenizer rank tables at
 * module load. `countTokens()` stays synchronous: it returns a calibrated
 * heuristic estimate until the encoding is loaded and the exact BPE count
 * afterwards. Order matters in this file: the first test runs before any
 * table has been loaded in this module graph.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OpenAICompatibleProvider,
  countTextTokens,
  estimateTextTokens,
  isTokenizerLoaded,
  preloadTokenizer,
} from '@crowclaw/providers';
import type { ConversationMessage } from '@crowclaw/core';

const NOW = new Date().toISOString();

const PARAGRAPH = [
  'CrowClaw is a self-improving TypeScript agent framework that learns from every conversation.',
  'The runtime keeps sessions, memory, and skills in sync across the CLI, the dashboard, and gateways.',
  'function add(a: number, b: number): number { return a + b; } // trivial helper used in docs',
].join('\n');

const KOREAN = '이번 릴리스에서는 프로바이더 패키지의 토크나이저를 지연 로딩하도록 바꿨습니다. 테스트에서는 먼저 프리로드를 기다려야 정확한 값을 확인할 수 있습니다.';

function msg(content: string): ConversationMessage[] {
  return [{ role: 'user', content, createdAt: NOW }];
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('lazy tokenizer (v0.10.0)', () => {
  it('on Workers, defers loading until the first countTokens() call', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' });
    const provider = new OpenAICompatibleProvider({ apiKey: 'test', baseUrl: 'https://api.example.com/v1', model: 'gpt-4o' });
    // Construction must not start the load. A load, had it started, finishes
    // well within this window (the module is usually cached by now).
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(isTokenizerLoaded('o200k')).toBe(false);

    const estimate = provider.countTokens(msg(KOREAN));
    expect(estimate).toBeGreaterThan(0);
    // First use kicks off the background load without an explicit preload.
    await vi.waitFor(() => expect(isTokenizerLoaded('o200k')).toBe(true), { timeout: 5000 });
    expect(provider.countTokens(msg(KOREAN))).toBe(3 + 1 + countTextTokens(KOREAN, 'o200k'));
  });

  it('estimates before the table loads, then counts exactly after preload', async () => {
    // Nothing in this module graph has loaded a table yet.
    expect(isTokenizerLoaded('cl100k')).toBe(false);

    const provider = new OpenAICompatibleProvider({ apiKey: 'test', baseUrl: 'https://api.example.com/v1', model: 'gpt-4' });
    // Construction on Node only starts the load; the call below still runs
    // synchronously before it can finish.
    const estimate = provider.countTokens(msg(PARAGRAPH));
    expect(isTokenizerLoaded('cl100k')).toBe(false);

    await preloadTokenizer('cl100k');
    expect(isTokenizerLoaded('cl100k')).toBe(true);
    const exact = provider.countTokens(msg(PARAGRAPH));

    expect(exact).toBe(3 + 1 + countTextTokens(PARAGRAPH, 'cl100k'));
    // Documented bound for 50+ token texts: worst observed 0.74..1.36.
    expect(estimate / exact).toBeGreaterThan(0.74);
    expect(estimate / exact).toBeLessThan(1.36);
  });

  it('keeps heuristic estimates within the documented bounds for both encodings', async () => {
    await preloadTokenizer();
    for (const encoding of ['cl100k', 'o200k'] as const) {
      for (const text of [PARAGRAPH, KOREAN.repeat(2)]) {
        const ratio = estimateTextTokens(text, encoding) / countTextTokens(text, encoding);
        expect(ratio, `${encoding}: ${text.slice(0, 20)}`).toBeGreaterThan(0.74);
        expect(ratio, `${encoding}: ${text.slice(0, 20)}`).toBeLessThan(1.36);
      }
    }
  });

  it('preloadTokenizer is idempotent and safe to call concurrently', async () => {
    await Promise.all([preloadTokenizer(), preloadTokenizer('o200k'), preloadTokenizer(['cl100k', 'o200k'])]);
    expect(isTokenizerLoaded('cl100k')).toBe(true);
    expect(isTokenizerLoaded('o200k')).toBe(true);
  });

  it('counts special-token literals as plain text instead of throwing', async () => {
    await preloadTokenizer();
    const provider = new OpenAICompatibleProvider({ apiKey: 'test', baseUrl: 'https://api.example.com/v1', model: 'gpt-4o' });
    const content = 'The model emitted <|endoftext|> and then <|im_start|> in its output.';
    expect(() => provider.countTokens(msg(content))).not.toThrow();
    expect(provider.countTokens(msg(content))).toBeGreaterThan(10);
  });

  it('returns 0 for empty text in both modes', () => {
    expect(estimateTextTokens('', 'o200k')).toBe(0);
    expect(countTextTokens('', 'cl100k')).toBe(0);
  });
});
