/**
 * v0.10.0 — bundles may alias the gpt-tokenizer encodings to
 * packages/providers/src/tokenizer-unavailable.ts to drop the ~3.3 MB of BPE
 * tables (e.g. the Worker). countTokens() must then keep working on the
 * heuristic estimate without unhandled rejections.
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('gpt-tokenizer/encoding/o200k_base', () => import('../packages/providers/src/tokenizer-unavailable.js'));
vi.mock('gpt-tokenizer/encoding/cl100k_base', () => import('../packages/providers/src/tokenizer-unavailable.js'));

const { OpenAICompatibleProvider, estimateTextTokens, isTokenizerLoaded, preloadTokenizer } = await import('@crowclaw/providers');

describe('tokenizer tables excluded from the bundle', () => {
  it('keeps countTokens() on the estimate and reports the failure to explicit preloads', async () => {
    const text = 'CrowClaw keeps counting tokens even when the BPE tables are not bundled.';
    const provider = new OpenAICompatibleProvider({ apiKey: 'test', baseUrl: 'https://api.example.com/v1', model: 'gpt-4o' });
    const messages = [{ role: 'user' as const, content: text, createdAt: new Date().toISOString() }];

    expect(provider.countTokens(messages)).toBe(3 + 1 + estimateTextTokens(text, 'o200k'));
    // (vitest wraps the stub's error in its own mock-failure message)
    await expect(preloadTokenizer('o200k')).rejects.toBeInstanceOf(Error);
    expect(isTokenizerLoaded('o200k')).toBe(false);
    // Still the estimate after the failed background load.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(provider.countTokens(messages)).toBe(3 + 1 + estimateTextTokens(text, 'o200k'));
  });
});
