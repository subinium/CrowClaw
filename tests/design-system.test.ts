/**
 * Design-system guardrails (v0.10.0). These read UI source, not the built
 * bundle, so they hold on a branch whose generated.ts is stale.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';

const ROOT = path.resolve(__dirname, '..');
const UI = path.join(ROOT, 'packages/web/ui/src');
const read = (rel: string) => readFileSync(path.join(UI, rel), 'utf-8');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
const SOURCES = walk(UI)
  .filter((p) => /\.(ts|css)$/.test(p) && !p.endsWith('.d.ts'))
  .map((p) => ({ rel: path.relative(UI, p), text: readFileSync(p, 'utf-8') }));
const STYLES = read('styles.css');

describe('tokens', () => {
  const REMOVED_ALIASES = [
    '--bg-primary', '--bg-secondary', '--bg-tertiary', '--bg-card', '--bg-card-hover',
    '--bg-input', '--bg-overlay', '--text-primary', '--text-secondary', '--warning',
  ];

  it('no UI source references a removed compat alias', () => {
    const hits = SOURCES.flatMap(({ rel, text }) =>
      REMOVED_ALIASES.filter((a) => new RegExp(`var\\(${a}[,)]`).test(text)).map((a) => `${rel}: ${a}`),
    );
    expect(hits).toEqual([]);
  });

  it('no bare --radius token (use --radius-xs..xl or --radius-pill)', () => {
    const hits = SOURCES.filter(({ text }) => /var\(--radius\)/.test(text)).map((s) => s.rel);
    expect(hits).toEqual([]);
  });

  it('no var(--token, #hex) fallbacks; every token is defined on :root', () => {
    const hits = SOURCES.flatMap(({ rel, text }) =>
      [...text.matchAll(/var\(--[\w-]+,\s*#[0-9a-fA-F]{3,8}\)/g)].map((m) => `${rel}: ${m[0]}`),
    );
    expect(hits).toEqual([]);
  });

  it('no raw rgba() colors outside styles.css', () => {
    const hits = SOURCES.filter(({ rel }) => rel !== 'styles.css').flatMap(({ rel, text }) =>
      [...text.matchAll(/rgba\([^)]*\)/g)].map((m) => `${rel}: ${m[0]}`),
    );
    expect(hits).toEqual([]);
  });

  it('no raw px font sizes in components', () => {
    const hits = SOURCES.filter(({ rel }) => rel !== 'styles.css').flatMap(({ rel, text }) =>
      [...text.matchAll(/font-size:\s*\d+px/g)].map((m) => `${rel}: ${m[0]}`),
    );
    expect(hits).toEqual([]);
  });

  it('defines the scales the guide documents', () => {
    for (const token of [
      '--text-2xs', '--text-3xl', '--weight-semibold', '--leading-normal', '--tracking-caps',
      '--sp-0-5', '--sp-12', '--control-sm', '--control-md', '--control-lg',
      '--radius-pill', '--z-modal', '--z-toast', '--focus-ring', '--focus-ring-offset',
      '--backdrop', '--surface-inset', '--accent-strong', '--on-accent',
      '--success-soft', '--warn-border', '--error-strong', '--info-soft', '--syntax-keyword',
    ]) {
      expect(STYLES, token).toMatch(new RegExp(`${token}:`));
    }
  });

  it('light theme overrides every base color token', () => {
    const block = (sel: RegExp) => STYLES.slice(STYLES.search(sel)).split('\n}')[0];
    const dark = block(/^:root \{/m);
    const light = block(/^:root\[data-theme='light'\] \{/m);
    const colorTokens = [...dark.matchAll(/^\s*(--[\w-]+):\s*(#[0-9a-f]{3,8}|rgba?\()/gim)].map((m) => m[1]);
    expect(colorTokens.length).toBeGreaterThan(20);
    const missing = colorTokens.filter((t) => t !== '--brand-surface' && !light.includes(`${t}:`));
    expect(missing).toEqual([]);
    expect(light).toContain('color-scheme: light');
  });

  it('reduced motion zeroes the duration tokens', () => {
    const rm = STYLES.slice(STYLES.indexOf('prefers-reduced-motion'));
    expect(rm).toMatch(/--duration-fast:\s*0ms/);
  });
});

describe('shared styles', () => {
  const shared = read('lib/shared-styles.ts');

  it('the buttonStyles stub is gone and nothing imports it', () => {
    expect(shared).not.toMatch(/export const buttonStyles/);
    const importers = SOURCES.filter(({ text }) => /\bbuttonStyles\b/.test(text)).map((s) => s.rel);
    expect(importers).toEqual([]);
  });

  it('baseStyles carries a zero-specificity focus ring for every interactive element', () => {
    expect(shared).toMatch(/:where\([^)]*button[^)]*\):focus-visible/);
    expect(shared).toContain('outline: var(--focus-ring)');
  });

  it('every component and view includes baseStyles', () => {
    const missing = SOURCES.filter(
      ({ rel, text }) => /^(components|views)\//.test(rel) && /static styles\s*=/.test(text) && !text.includes('baseStyles'),
    ).map((s) => s.rel);
    expect(missing).toEqual([]);
  });

  it('form controls get real styles (height, border, focus)', () => {
    const controls = shared.slice(shared.indexOf('export const controlStyles'));
    expect(controls).toContain('height: var(--control-md)');
    expect(controls).toContain('border: 1px solid var(--control-border)');
    expect(controls).toMatch(/:focus\s*\{[^}]*border-color: var\(--accent\)/);
    expect(controls).toContain("[aria-invalid='true']");
  });
});

describe('settings view', () => {
  const settings = read('views/settings-view.ts');

  it('uses crowclaw-button, not unstyled .btn buttons', () => {
    expect(settings).not.toMatch(/<button[^>]*class="btn\b/);
    expect(settings).toContain('<crowclaw-button');
  });

  it('has no inline style attributes', () => {
    expect(settings).not.toMatch(/\sstyle="/);
  });

  it('tabs are a keyboard-operable WAI-ARIA tablist', () => {
    expect(settings).toMatch(/role="tablist"[\s\S]{0,200}@keydown=\$\{onTablistKeydown\}/);
    expect(settings).toContain('role="tab"');
    expect(settings).toContain('role="tabpanel"');
    expect(settings).toMatch(/tabindex=\$\{selected \? '0' : '-1'\}/);
  });

  it('tab helper handles arrows, Home and End', () => {
    const tabs = read('lib/tabs.ts');
    for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) expect(tabs).toContain(key);
  });
});

describe('shell, nav and the #design guide', () => {
  const app = read('app.ts');
  const sidebar = read('components/sidebar.ts');

  it('nav items are data-driven and translated', () => {
    expect(sidebar).toMatch(/export const NAV_ITEMS/);
    expect(sidebar).toContain('NAV_ITEMS.map(');
    const translations = read('i18n/translations.ts');
    expect(translations).toContain("'nav.settings': '설정'");
  });

  it('#design is routable but not in the primary nav', () => {
    expect(app).toMatch(/ROUTABLE_VIEWS = \[[^\]]*'design'/);
    expect(sidebar).not.toMatch(/view: 'design'/);
    expect(read('components/command-palette.ts')).toContain("id: 'goto-design'");
    expect(read('main.ts')).toContain("import './views/design-view.js'");
  });

  it('the design view renders tokens and every primitive', () => {
    const view = read('views/design-view.ts');
    for (const needle of [
      "customElement('crowclaw-design-view')",
      'crowclaw:set-theme',
      '<crowclaw-button',
      'form-input',
      'form-select',
      'role="tablist"',
      '<crowclaw-modal',
      'showToast(',
      '<crowclaw-empty',
      '<crowclaw-skeleton-card',
      '<crowclaw-status-dot',
      '<crowclaw-toggle',
      'class="kv"',
      'renderMarkdown(',
    ]) {
      expect(view, needle).toContain(needle);
    }
  });

  it('modal is an accessible dialog with focus management', () => {
    const modal = read('components/modal.ts');
    expect(modal).toContain('role="dialog"');
    expect(modal).toContain('aria-modal="true"');
    expect(modal).toContain('aria-labelledby');
    expect(modal).toMatch(/Escape/);
    expect(modal).toMatch(/focusin/);
  });
});

describe('weight', () => {
  it('no Google Fonts; system font stacks', () => {
    const indexHtml = readFileSync(path.join(ROOT, 'packages/web/ui/index.html'), 'utf-8');
    expect(indexHtml).not.toContain('fonts.googleapis.com');
    expect(STYLES).toMatch(/--font-sans:\s*-apple-system/);
    expect(STYLES).toMatch(/--font-mono:\s*ui-monospace/);
  });

  it('highlight.js is the core build with a curated language set', () => {
    const imports = SOURCES.flatMap(({ text }) => [...text.matchAll(/from '(highlight\.js[^']*)'|import\('(highlight\.js[^']*)'\)/g)])
      .map((m) => m[1] ?? m[2]);
    expect(imports).toContain('highlight.js/lib/core');
    expect(imports).not.toContain('highlight.js');
  });

  it('UI libraries are devDependencies (inlined at build time)', () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'packages/web/package.json'), 'utf-8'));
    expect(pkg.dependencies ?? {}).toEqual({});
    for (const dep of ['lit', 'marked', 'dompurify', 'highlight.js']) expect(pkg.devDependencies[dep]).toBeTruthy();
    expect(pkg.scripts.analyze).toBeUndefined();
  });

  it('build-dashboard annotates DASHBOARD_HTML as string (no literal type in .d.ts)', () => {
    const script = readFileSync(path.join(ROOT, 'scripts/build-dashboard.mjs'), 'utf-8');
    expect(script).toContain('export const DASHBOARD_HTML: string = ');
  });
});
