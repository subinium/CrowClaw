// @vitest-environment jsdom
//
// Harness studio: pure draft helpers, route wiring, and en/ko key parity.
// Tests read UI source directly (not the generated dashboard bundle).

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  docsEqual,
  normalizeSkillOrder,
  reindexOrder,
  uniqueName,
  type HarnessSkill,
} from '../packages/web/ui/src/views/harness-view.js';
import { translations } from '../packages/web/ui/src/i18n/translations.js';

const read = (path: string) => readFileSync(resolve(__dirname, '..', path), 'utf-8');

const skill = (slug: string, extra: Partial<HarnessSkill> = {}): HarnessSkill => ({
  slug, name: slug, source: 'builtin', enabled: true, pinned: false, priority: null, ...extra,
});

describe('harness studio helpers', () => {
  it('orders skills like the runtime: always, pinned, then position', () => {
    const ordered = normalizeSkillOrder([
      skill('a'),
      skill('b', { pinned: true }),
      skill('c', { always: true }),
      skill('d'),
    ]);
    expect(ordered.map((s) => s.slug)).toEqual(['c', 'b', 'a', 'd']);
    expect(ordered.map((s) => s.priority)).toEqual([0, 1, 2, 3]);
  });

  it('ignores derived skill priority when tracking dirty state', () => {
    const saved = { skills: [skill('a'), skill('b')] };
    const draft = { skills: [skill('a', { priority: 0 }), skill('b', { priority: 1 })] };
    expect(docsEqual(saved, draft)).toBe(true);
    expect(docsEqual(saved, { skills: [skill('b'), skill('a')] })).toBe(false);
    expect(docsEqual(saved, { skills: [skill('a', { enabled: false }), skill('b')] })).toBe(false);
  });

  it('reindexes order fields and picks unique names', () => {
    expect(reindexOrder([{ name: 'x', order: 5 }, { name: 'y', order: 0 }])).toEqual([
      { name: 'x', order: 0 },
      { name: 'y', order: 1 },
    ]);
    expect(uniqueName('preset', [])).toBe('preset');
    expect(uniqueName('preset', ['preset', 'preset-2'])).toBe('preset-3');
    expect(uniqueName('my preset!', [])).toBe('my-preset-');
  });
});

describe('harness studio wiring', () => {
  const view = read('packages/web/ui/src/views/harness-view.ts');

  it('is routed at #harness with a sidebar entry', () => {
    const app = read('packages/web/ui/src/app.ts');
    const sidebar = read('packages/web/ui/src/components/sidebar.ts');
    const main = read('packages/web/ui/src/main.ts');
    expect(app).toContain("'harness'");
    expect(app).toContain('<crowclaw-harness-view></crowclaw-harness-view>');
    expect(sidebar).toContain("{ view: 'harness', labelKey: 'nav.harness', icon: ICONS.harness }");
    expect(main).toContain("import './views/harness-view.js';");
  });

  it('talks to the harness API with optimistic concurrency', () => {
    expect(view).toContain("'/api/harness'");
    expect(view).toContain("'/api/harness/validate'");
    expect(view).toContain("'/api/harness/export'");
    expect(view).toContain("'/api/harness/import'");
    expect(view).toContain("method: 'PUT'");
    expect(view).toContain("'if-match'");
    expect(view).toMatch(/metaKey \|\| event\.ctrlKey/);
    expect(view).toContain('@media (max-width: 900px)');
  });

  it('does not touch the settings view', () => {
    expect(view).not.toContain('settings-view');
  });
});

describe('harness i18n keys', () => {
  it('has the same harness keys in en and ko', () => {
    const en = Object.keys(translations.en).filter((k) => k.startsWith('harness.')).sort();
    const ko = Object.keys(translations.ko).filter((k) => k.startsWith('harness.')).sort();
    expect(en.length).toBeGreaterThan(50);
    expect(ko).toEqual(en);
  });

  it('defines every key the studio references', () => {
    const view = read('packages/web/ui/src/views/harness-view.ts');
    const referenced = new Set([...view.matchAll(/t\('(harness\.[A-Za-z0-9_.]+)'/g)].map((m) => m[1]!));
    expect(referenced.size).toBeGreaterThan(30);
    const en = translations.en as Record<string, string>;
    expect([...referenced].filter((key) => !(key in en))).toEqual([]);
  });
});
