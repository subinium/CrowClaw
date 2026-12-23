/**
 * The dashboard ships highlight.js core plus a curated grammar set
 * (packages/web/ui/src/lib/highlight.ts). Fence labels models commonly emit
 * must still resolve, and unknown ones must fail soft.
 */
import { describe, it, expect } from 'vitest';
import hljs, { HIGHLIGHT_LANGUAGES, EXTRA_ALIASES } from '../packages/web/ui/src/lib/highlight.js';

describe('curated highlight.js', () => {
  it('registers exactly the curated grammars', () => {
    expect(hljs.listLanguages().sort()).toEqual(Object.keys(HIGHLIGHT_LANGUAGES).sort());
  });

  it.each([
    'js', 'jsx', 'ts', 'tsx', 'json', 'sh', 'bash', 'zsh', 'console', 'py', 'go', 'golang',
    'rs', 'yml', 'yaml', 'html', 'xml', 'svg', 'css', 'sql', 'diff', 'patch', 'md', 'text', 'txt',
    ...Object.keys(EXTRA_ALIASES),
  ])('resolves fence label %s', (label) => {
    expect(hljs.getLanguage(label)).toBeTruthy();
  });

  it('highlights TypeScript into hljs token spans', () => {
    const out = hljs.highlight('const x: number = 1; // n', { language: 'ts' }).value;
    expect(out).toContain('hljs-keyword');
    expect(out).toContain('hljs-comment');
  });

  it('returns nothing for grammars outside the set (callers leave the block plain)', () => {
    expect(hljs.getLanguage('haskell')).toBeUndefined();
  });
});
