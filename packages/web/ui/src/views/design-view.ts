/**
 * `<crowclaw-design-view>`: the living style guide at `#design`.
 *
 * Renders every design token and shared primitive from the real stylesheet,
 * so a token change is visible here before it ships. Not in the main nav;
 * reach it by URL or the command palette ("Open design system"). The
 * written guide is docs/design-system.md.
 */
import { LitElement, html, css, type TemplateResult } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { unsafeHTML } from 'lit/directives/unsafe-html.js';
import { styleMap } from 'lit/directives/style-map.js';
import {
  baseStyles,
  formStyles,
  cardStyles,
  tagStyles,
  sectionStyles,
  tabStyles,
  kvStyles,
  calloutStyles,
  utilityStyles,
  codeStyles,
} from '../lib/shared-styles.js';
import { onTablistKeydown } from '../lib/tabs.js';
import { renderMarkdown, highlightCodeBlocks } from '../lib/markdown.js';
import { getCurrentLocale, useT, type Locale } from '../lib/i18n.js';
import { showToast } from '../components/toast.js';
import '../components/button.js';
import '../components/modal.js';
import '../components/toggle-switch.js';
import '../components/empty.js';
import '../components/skeleton.js';
import '../components/status-dot.js';
import '../components/icon.js';

type ThemeMode = 'dark' | 'light' | 'system';

const COLOR_GROUPS: ReadonlyArray<{ title: string; note: string; tokens: string[] }> = [
  {
    title: 'Surfaces and lines',
    note: 'Three steps of elevation plus a recessed well. Borders separate; they never carry meaning.',
    tokens: ['--bg', '--surface-1', '--surface-2', '--surface-inset', '--border', '--border-strong', '--control-border', '--backdrop'],
  },
  {
    title: 'Text',
    note: 'Muted is for secondary copy, faint for metadata and placeholders only.',
    tokens: ['--text', '--text-muted', '--text-faint'],
  },
  {
    title: 'Accent',
    note: 'The one interactive color. Solid fills use the -strong variant so white text passes 4.5:1.',
    tokens: ['--accent', '--accent-hover', '--accent-active', '--accent-strong', '--accent-strong-hover', '--accent-soft', '--accent-border', '--on-accent'],
  },
  {
    title: 'Status',
    note: 'Reserved for state: success, warning, error, info. Never decoration.',
    tokens: [
      '--success', '--success-soft', '--success-border',
      '--warn', '--warn-soft', '--warn-border',
      '--error', '--error-soft', '--error-border', '--error-strong',
      '--info', '--info-soft', '--info-border',
    ],
  },
  {
    title: 'Tints and brand',
    note: 'Tints are translucent text-color overlays for hover/pressed rows. Brand red appears only in the logo.',
    tokens: ['--tint-subtle', '--tint-hover', '--tint-strong', '--brand-surface'],
  },
  {
    title: 'Syntax',
    note: 'Code highlighting only, so status colors keep their meaning inside code.',
    tokens: ['--syntax-keyword', '--syntax-string', '--syntax-number', '--syntax-function', '--syntax-type', '--syntax-comment'],
  },
];

const TYPE_SCALE = ['2xs', 'xs', 'sm', 'base', 'lg', 'xl', '2xl', '3xl'] as const;
const WEIGHTS = ['regular', 'medium', 'semibold', 'bold'] as const;
const LEADING = ['none', 'tight', 'snug', 'normal', 'relaxed'] as const;
const SPACING = ['0-5', '1', '1-5', '2', '3', '4', '5', '6', '8', '10', '12'] as const;
const RADII = ['xs', 'sm', 'md', 'lg', 'xl', 'pill'] as const;
const SHADOWS = ['sm', 'md', 'lg'] as const;
const Z_LAYERS = ['raised', 'sticky', 'popover', 'drawer', 'modal', 'palette', 'toast', 'skip-link'] as const;
const DURATIONS = ['fast', 'normal', 'slow'] as const;
const CONTROLS = ['sm', 'md', 'lg'] as const;
const STATUSES = ['running', 'ok', 'warn', 'error', 'idle', 'paused'] as const;
const DEMO_TABS = ['Overview', 'Activity', 'Settings'] as const;

const CODE_SAMPLE = [
  '```ts',
  '// Tokens resolve per theme; components never hard-code color.',
  "export function tone(ok: boolean): 'ok' | 'er' {",
  "  return ok ? 'ok' : 'er';",
  '}',
  'const retries = 3;',
  '```',
].join('\n');

@customElement('crowclaw-design-view')
export class CrowClawDesignView extends LitElement {
  static styles = [
    baseStyles,
    formStyles,
    cardStyles,
    tagStyles,
    sectionStyles,
    tabStyles,
    kvStyles,
    calloutStyles,
    utilityStyles,
    codeStyles,
    css`
      :host {
        display: block;
        height: 100%;
        overflow-y: auto;
      }
      .page {
        max-width: 1080px;
        margin: 0 auto;
        padding: var(--sp-6) var(--sp-5) var(--sp-10);
      }
      .page-head {
        display: flex;
        align-items: flex-end;
        justify-content: space-between;
        gap: var(--sp-4);
        flex-wrap: wrap;
        padding-bottom: var(--sp-5);
        margin-bottom: var(--sp-6);
        border-bottom: 1px solid var(--border);
      }
      h1 {
        margin: 0 0 var(--sp-1);
        font-size: var(--text-2xl);
        font-weight: var(--weight-semibold);
        letter-spacing: var(--tracking-tight);
        line-height: var(--leading-tight);
      }
      .lede {
        margin: 0;
        max-width: 60ch;
        color: var(--text-muted);
        font-size: var(--text-sm);
      }
      section.block {
        margin-bottom: var(--sp-8);
      }
      .block > .section-header {
        margin-bottom: var(--sp-1);
      }
      .block > .hint {
        margin: 0 0 var(--sp-4);
      }
      h3.group-title {
        margin: var(--sp-5) 0 var(--sp-1);
        font-size: var(--text-sm);
        font-weight: var(--weight-semibold);
      }
      .group-note {
        margin: 0 0 var(--sp-3);
        font-size: var(--text-xs);
        color: var(--text-muted);
      }

      /* Segmented theme control */
      .segmented {
        display: inline-flex;
        padding: var(--sp-0-5);
        border: 1px solid var(--border);
        border-radius: var(--radius-sm);
        background: var(--surface-1);
      }
      .segmented button {
        height: var(--control-sm);
        padding: 0 var(--sp-3);
        border: none;
        border-radius: var(--radius-xs);
        background: transparent;
        color: var(--text-muted);
        font: inherit;
        font-size: var(--text-xs);
        cursor: pointer;
      }
      .segmented button:hover { color: var(--text); }
      .segmented button[aria-checked='true'] {
        background: var(--surface-2);
        color: var(--text);
        box-shadow: var(--shadow-sm);
      }

      /* Swatches */
      .swatches {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
        gap: var(--sp-3);
      }
      .swatch {
        border: 1px solid var(--border);
        border-radius: var(--radius-sm);
        overflow: hidden;
        background: var(--surface-1);
      }
      .chip {
        height: 48px;
        border-bottom: 1px solid var(--border);
        /* Checkerboard so translucent tokens read as translucent. */
        background-image:
          linear-gradient(45deg, var(--tint-subtle) 25%, transparent 25%),
          linear-gradient(-45deg, var(--tint-subtle) 25%, transparent 25%),
          linear-gradient(45deg, transparent 75%, var(--tint-subtle) 75%),
          linear-gradient(-45deg, transparent 75%, var(--tint-subtle) 75%);
        background-size: 12px 12px;
        background-position: 0 0, 0 6px, 6px -6px, -6px 0;
      }
      .chip > div { width: 100%; height: 100%; }
      .swatch-meta {
        padding: var(--sp-1-5) var(--sp-2);
        display: flex;
        flex-direction: column;
        gap: var(--sp-0-5);
        min-width: 0;
      }
      .swatch-name {
        font-family: var(--font-mono);
        font-size: var(--text-xs);
        color: var(--text);
      }
      .swatch-value {
        font-family: var(--font-mono);
        font-size: var(--text-2xs);
        color: var(--text-muted);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      /* Token tables */
      table.tokens {
        width: 100%;
        border-collapse: collapse;
        font-size: var(--text-sm);
      }
      table.tokens th,
      table.tokens td {
        text-align: left;
        padding: var(--sp-2) var(--sp-3);
        border-bottom: 1px solid var(--border);
        vertical-align: middle;
      }
      table.tokens th {
        font-size: var(--text-2xs);
        font-weight: var(--weight-semibold);
        text-transform: uppercase;
        letter-spacing: var(--tracking-caps);
        color: var(--text-faint);
      }
      table.tokens td.tok {
        font-family: var(--font-mono);
        font-size: var(--text-xs);
        color: var(--text-muted);
        white-space: nowrap;
        width: 1%;
      }
      table.tokens td.val {
        font-family: var(--font-mono);
        font-size: var(--text-xs);
        color: var(--text-faint);
        white-space: nowrap;
        width: 1%;
      }
      .sample { color: var(--text); }
      .bar {
        height: var(--sp-3);
        background: var(--accent-soft);
        border: 1px solid var(--accent-border);
        border-radius: var(--radius-xs);
      }
      .ctl-sample {
        background: var(--accent-soft);
        border: 1px solid var(--accent-border);
        border-radius: var(--radius-sm);
        width: 120px;
      }

      .tiles {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(120px, 1fr));
        gap: var(--sp-4);
      }
      .tile {
        height: 72px;
        display: flex;
        align-items: flex-end;
        padding: var(--sp-2);
        background: var(--surface-1);
        border: 1px solid var(--border-strong);
        font-family: var(--font-mono);
        font-size: var(--text-2xs);
        color: var(--text-muted);
      }

      /* Component demos */
      .demo {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--sp-3);
        padding: var(--sp-4);
        border: 1px solid var(--border);
        border-radius: var(--radius-md);
        background: var(--bg);
        margin-bottom: var(--sp-3);
      }
      .demo.column {
        flex-direction: column;
        align-items: stretch;
      }
      .demo-label {
        width: 100%;
        font-size: var(--text-2xs);
        font-weight: var(--weight-semibold);
        text-transform: uppercase;
        letter-spacing: var(--tracking-caps);
        color: var(--text-faint);
      }
      .two-col {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
        gap: var(--sp-4);
      }
      .dos {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: var(--sp-3);
        font-size: var(--text-xs);
        color: var(--text-muted);
      }
      .dos ul { margin: var(--sp-1) 0 0; padding-left: var(--sp-4); }
      .dos li { margin-bottom: var(--sp-0-5); }
      .status-row {
        display: inline-flex;
        align-items: center;
        gap: var(--sp-1-5);
        font-size: var(--text-xs);
        color: var(--text-muted);
      }
      .icon-row {
        display: inline-flex;
        flex-direction: column;
        align-items: center;
        gap: var(--sp-1);
        width: 72px;
        font-size: var(--text-2xs);
        color: var(--text-muted);
      }
      .icon-row crowclaw-icon { color: var(--text); }
      .tab-panel {
        font-size: var(--text-sm);
        color: var(--text-muted);
      }
      .modal-body {
        margin: 0;
        font-size: var(--text-sm);
        color: var(--text-muted);
      }
    `,
  ];

  @state() private _theme: 'dark' | 'light' = 'dark';
  @state() private _mode: ThemeMode = 'system';
  @state() private _values: Record<string, string> = {};
  @state() private _tab = 0;
  @state() private _modalOpen = false;
  @state() private _toggleOn = true;
  @state() private _locale: Locale = 'en';

  private _observer: MutationObserver | null = null;
  private readonly _codeHtml = renderMarkdown(CODE_SAMPLE);

  connectedCallback(): void {
    super.connectedCallback();
    this._locale = getCurrentLocale();
    this._syncTheme();
    // The shell owns the theme; observe it so swatch values follow toggles
    // made anywhere (header select, palette, this page).
    this._observer = new MutationObserver(() => this._syncTheme());
    this._observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'lang'] });
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this._observer?.disconnect();
    this._observer = null;
  }

  protected updated(): void {
    if (this.shadowRoot) highlightCodeBlocks(this.shadowRoot);
  }

  private _syncTheme(): void {
    const root = document.documentElement;
    this._theme = root.dataset.theme === 'light' ? 'light' : 'dark';
    const stored = localStorage.getItem('crowclaw:theme');
    this._mode = stored === 'light' || stored === 'dark' ? stored : 'system';
    this._locale = getCurrentLocale();
    const cs = getComputedStyle(root);
    const all = [
      ...COLOR_GROUPS.flatMap((g) => g.tokens),
      ...TYPE_SCALE.map((k) => `--text-${k}`),
      ...WEIGHTS.map((k) => `--weight-${k}`),
      ...LEADING.map((k) => `--leading-${k}`),
      ...SPACING.map((k) => `--sp-${k}`),
      ...RADII.map((k) => `--radius-${k}`),
      ...SHADOWS.map((k) => `--shadow-${k}`),
      ...Z_LAYERS.map((k) => `--z-${k}`),
      ...DURATIONS.map((k) => `--duration-${k}`),
      ...CONTROLS.map((k) => `--control-${k}`),
      '--focus-ring',
      '--ease-standard',
      '--ease-spring',
      '--tracking-caps',
      '--tracking-tight',
    ];
    const next: Record<string, string> = {};
    for (const name of all) next[name] = cs.getPropertyValue(name).trim();
    this._values = next;
  }

  private _setTheme(mode: ThemeMode): void {
    window.dispatchEvent(new CustomEvent('crowclaw:set-theme', { detail: { mode } }));
  }

  private _v(name: string): string {
    return this._values[name] || '';
  }

  render() {
    const t = useT(this._locale);
    return html`
      <div class="page">
        <header class="page-head">
          <div>
            <h1>${t('design.title')}</h1>
            <p class="lede">${t('design.subtitle')}</p>
          </div>
          <div class="row">
            <span class="text-xs text-muted" id="theme-label">${t('design.theme')}</span>
            <div class="segmented" role="radiogroup" aria-labelledby="theme-label">
              ${(['dark', 'light', 'system'] as const).map(
                (m) => html`<button
                  type="button"
                  role="radio"
                  aria-checked=${this._mode === m ? 'true' : 'false'}
                  @click=${() => this._setTheme(m)}
                >${m[0].toUpperCase() + m.slice(1)}</button>`,
              )}
            </div>
          </div>
        </header>

        ${this._renderPrinciples()}
        ${this._renderColor()}
        ${this._renderType()}
        ${this._renderSpace()}
        ${this._renderShape()}
        ${this._renderLayers()}
        ${this._renderButtons()}
        ${this._renderForms()}
        ${this._renderContainers()}
        ${this._renderFeedback()}
        ${this._renderData()}
        ${this._renderIcons()}
      </div>
    `;
  }

  private _block(id: string, title: string, hint: string, body: TemplateResult | TemplateResult[]) {
    return html`
      <section class="block" aria-labelledby="ds-${id}">
        <h2 class="section-header" id="ds-${id}">${title}</h2>
        <p class="hint">${hint}</p>
        ${body}
      </section>
    `;
  }

  private _renderPrinciples() {
    const items: Array<[string, string]> = [
      ['Calm operator console', 'Neutral surfaces, no gradients or glow. The agent is the loud part, not the chrome.'],
      ['Dense but legible', '13px body, 32px controls, 4px grid. Tables over cards when rows compare.'],
      ['One accent', 'Blue means "you can act here". Nothing else is blue.'],
      ['Status colors only for status', 'Green, amber, red and cyan always mean a state, and always pair with text or an icon.'],
      ['Motion only for feedback', 'Transitions confirm an action or show progress. All of it stops under reduced motion.'],
    ];
    return this._block(
      'principles',
      'Principles',
      'Read docs/design-system.md for the long form.',
      html`<div class="two-col">
        ${items.map(
          ([title, body]) => html`<div class="card compact">
            <div class="strong text-sm">${title}</div>
            <div class="text-xs text-muted mt-2">${body}</div>
          </div>`,
        )}
      </div>`,
    );
  }

  private _renderColor() {
    return this._block(
      'color',
      'Color',
      `Showing the ${this._theme} theme. Values are read live from :root, so they follow the theme toggle.`,
      COLOR_GROUPS.map(
        (g) => html`
          <h3 class="group-title">${g.title}</h3>
          <p class="group-note">${g.note}</p>
          <div class="swatches">
            ${g.tokens.map(
              (tok) => html`<div class="swatch">
                <div class="chip"><div style=${styleMap({ 'background': `var(${tok})` })}></div></div>
                <div class="swatch-meta">
                  <span class="swatch-name">${tok}</span>
                  <span class="swatch-value" title=${this._v(tok)}>${this._v(tok)}</span>
                </div>
              </div>`,
            )}
          </div>
        `,
      ),
    );
  }

  private _renderType() {
    return this._block(
      'type',
      'Typography',
      'System font stacks (no web fonts). Body copy is --text-sm; --text-2xs is the floor, used for caps labels and badges.',
      html`
        <table class="tokens">
          <thead><tr><th>Token</th><th>Value</th><th>Sample</th></tr></thead>
          <tbody>
            ${TYPE_SCALE.map(
              (k) => html`<tr>
                <td class="tok">--text-${k}</td>
                <td class="val">${this._v(`--text-${k}`)}</td>
                <td class="sample" style=${styleMap({ 'font-size': `var(--text-${k})` })}>Agent run finished in 4.2s / 에이전트 실행 완료</td>
              </tr>`,
            )}
          </tbody>
        </table>
        <div class="two-col mt-5">
          <table class="tokens">
            <thead><tr><th>Weight</th><th>Value</th><th>Sample</th></tr></thead>
            <tbody>
              ${WEIGHTS.map(
                (k) => html`<tr>
                  <td class="tok">--weight-${k}</td>
                  <td class="val">${this._v(`--weight-${k}`)}</td>
                  <td class="sample" style=${styleMap({ 'font-weight': `var(--weight-${k})` })}>Session settings</td>
                </tr>`,
              )}
            </tbody>
          </table>
          <table class="tokens">
            <thead><tr><th>Leading</th><th>Value</th><th>Use</th></tr></thead>
            <tbody>
              ${LEADING.map(
                (k) => html`<tr>
                  <td class="tok">--leading-${k}</td>
                  <td class="val">${this._v(`--leading-${k}`)}</td>
                  <td class="text-xs text-muted">${
                    { none: 'Icons, badges', tight: 'Headings', snug: 'Dense UI rows', normal: 'Body copy', relaxed: 'Long-form markdown' }[k]
                  }</td>
                </tr>`,
              )}
            </tbody>
          </table>
        </div>
        <div class="demo mt-3">
          <span class="demo-label">Caps label (--tracking-caps ${this._v('--tracking-caps')}) and mono</span>
          <span class="sec-h">Section label</span>
          <code class="mono text-xs">session_01HZX2 / 1,284 tokens</code>
        </div>
      `,
    );
  }

  private _renderSpace() {
    return this._block(
      'space',
      'Spacing and sizing',
      '4px grid. Use --sp-* for padding, margin and gap; 1px hairlines are the only raw values.',
      html`
        <table class="tokens">
          <thead><tr><th>Token</th><th>Value</th><th></th></tr></thead>
          <tbody>
            ${SPACING.map(
              (k) => html`<tr>
                <td class="tok">--sp-${k}</td>
                <td class="val">${this._v(`--sp-${k}`)}</td>
                <td><div class="bar" style=${styleMap({ 'width': `var(--sp-${k})` })}></div></td>
              </tr>`,
            )}
          </tbody>
        </table>
        <table class="tokens mt-5">
          <thead><tr><th>Control height</th><th>Value</th><th></th></tr></thead>
          <tbody>
            ${CONTROLS.map(
              (k) => html`<tr>
                <td class="tok">--control-${k}</td>
                <td class="val">${this._v(`--control-${k}`)}</td>
                <td><div class="ctl-sample" style=${styleMap({ 'height': `var(--control-${k})` })}></div></td>
              </tr>`,
            )}
          </tbody>
        </table>
      `,
    );
  }

  private _renderShape() {
    return this._block(
      'shape',
      'Radius and elevation',
      'Small radii keep the console feel. Shadows only on things that float (menus, modals, toasts).',
      html`
        <div class="tiles">
          ${RADII.map(
            (k) => html`<div class="tile" style=${styleMap({ 'border-radius': `var(--radius-${k})` })}>--radius-${k}<br />${this._v(`--radius-${k}`)}</div>`,
          )}
        </div>
        <div class="tiles mt-5">
          ${SHADOWS.map(
            (k) => html`<div class="tile" style=${styleMap({ 'border-radius': `var(--radius-md)`, 'border-color': `var(--border)`, 'box-shadow': `var(--shadow-${k})` })}>--shadow-${k}</div>`,
          )}
        </div>
      `,
    );
  }

  private _renderLayers() {
    return this._block(
      'layers',
      'Layers and motion',
      'Pick a z-index token by role; never invent a number. Durations collapse to 0ms under prefers-reduced-motion.',
      html`<div class="two-col">
        <table class="tokens">
          <thead><tr><th>Layer</th><th>Value</th></tr></thead>
          <tbody>
            ${Z_LAYERS.map((k) => html`<tr><td class="tok">--z-${k}</td><td class="val">${this._v(`--z-${k}`)}</td></tr>`)}
          </tbody>
        </table>
        <table class="tokens">
          <thead><tr><th>Motion</th><th>Value</th></tr></thead>
          <tbody>
            ${DURATIONS.map((k) => html`<tr><td class="tok">--duration-${k}</td><td class="val">${this._v(`--duration-${k}`)}</td></tr>`)}
            <tr><td class="tok">--ease-standard</td><td class="val">${this._v('--ease-standard')}</td></tr>
            <tr><td class="tok">--ease-spring</td><td class="val">${this._v('--ease-spring')}</td></tr>
            <tr><td class="tok">--focus-ring</td><td class="val">${this._v('--focus-ring')}</td></tr>
          </tbody>
        </table>
      </div>`,
    );
  }

  private _renderButtons() {
    const variants = ['primary', 'secondary', 'ghost', 'danger'] as const;
    return this._block(
      'buttons',
      'Buttons',
      'One primary per view region. Danger only for destructive, confirmed actions. Ghost for toolbars and low-emphasis actions.',
      html`
        ${(['sm', 'md', 'lg'] as const).map(
          (size) => html`<div class="demo">
            <span class="demo-label">Size ${size}</span>
            ${variants.map((v) => html`<crowclaw-button variant=${v} size=${size}>${v[0].toUpperCase() + v.slice(1)}</crowclaw-button>`)}
          </div>`,
        )}
        <div class="demo">
          <span class="demo-label">States</span>
          <crowclaw-button variant="primary" loading>Saving</crowclaw-button>
          <crowclaw-button variant="secondary" disabled>Disabled</crowclaw-button>
          <crowclaw-button variant="ghost" size="sm" aria-label="Refresh"><crowclaw-icon name="refresh" size="14"></crowclaw-icon></crowclaw-button>
        </div>
        <div class="dos">
          <div><strong class="text-success">Do</strong><ul><li>Label with a verb: "Save changes", "Run now".</li><li>Use sm inside cards and table rows.</li></ul></div>
          <div><strong class="text-error">Don't</strong><ul><li>Style a raw &lt;button class="btn"&gt;.</li><li>Put two primary buttons side by side.</li></ul></div>
        </div>
      `,
    );
  }

  private _renderForms() {
    return this._block(
      'forms',
      'Form controls',
      'Shared .form-input / .form-select with a 3:1 outline. A field is label + control + optional hint or error.',
      html`<div class="two-col">
        <div class="demo column">
          <div class="form-group">
            <label class="form-label" for="ds-name">Name</label>
            <input id="ds-name" class="form-input" placeholder="research-agent" />
            <div class="form-hint">Lowercase, used in URLs.</div>
          </div>
          <div class="form-group">
            <label class="form-label" for="ds-model">Model</label>
            <select id="ds-model" class="form-select">
              <option>claude-sonnet-5-5</option>
              <option>claude-opus-5-5</option>
            </select>
          </div>
          <div class="form-group">
            <label class="form-label" for="ds-prompt">System prompt</label>
            <textarea id="ds-prompt" class="form-input" rows="3" placeholder="You are a careful operator..."></textarea>
          </div>
        </div>
        <div class="demo column">
          <div class="form-group">
            <label class="form-label" for="ds-cron">Schedule</label>
            <input id="ds-cron" class="form-input" value="every 5 minutes" aria-invalid="true" aria-describedby="ds-cron-err" />
            <div class="form-error" id="ds-cron-err">Use cron syntax, e.g. */5 * * * *</div>
          </div>
          <div class="form-group">
            <label class="form-label" for="ds-ro">Read only</label>
            <input id="ds-ro" class="form-input" value="sk-...a1b2" readonly />
          </div>
          <div class="form-group">
            <label class="form-label" for="ds-dis">Disabled</label>
            <input id="ds-dis" class="form-input" value="Managed by preset" disabled />
          </div>
          <div class="row">
            <input class="form-input sm" placeholder="Small" aria-label="Small input" />
            <label class="row text-sm"><input type="checkbox" checked /> Checkbox</label>
          </div>
          <div class="form-actions">
            <crowclaw-button variant="secondary">Cancel</crowclaw-button>
            <crowclaw-button variant="primary">Save</crowclaw-button>
          </div>
        </div>
      </div>`,
    );
  }

  private _renderContainers() {
    return this._block(
      'containers',
      'Cards, sections, tabs, tags',
      'Cards group one object. Section headers name a region. Tabs switch panels in place (arrow keys move between tabs).',
      html`
        <div class="two-col">
          <div class="card">
            <div class="row between">
              <span class="strong text-sm">web.search</span>
              <span class="tag ok">enabled</span>
            </div>
            <p class="text-xs text-muted mt-2 mb-0">Static card. Hover does nothing because it is not clickable.</p>
          </div>
          <div class="card interactive" tabindex="0">
            <div class="strong text-sm">Nightly digest</div>
            <p class="text-xs text-muted mt-2 mb-0">.card.interactive: hover and focus for cards that open something.</p>
          </div>
        </div>

        <div class="demo column mt-3">
          <span class="demo-label">Section header and caps label</span>
          <div class="section-header">Scheduled jobs <span class="tag pill">3</span></div>
          <div class="sec-h">Recent runs</div>
        </div>

        <div class="demo column">
          <span class="demo-label">Tabs</span>
          <div class="tabs" role="tablist" aria-label="Demo tabs" @keydown=${onTablistKeydown}>
            ${DEMO_TABS.map(
              (name, i) => html`<button
                type="button"
                class="tab"
                role="tab"
                id="ds-tab-${i}"
                aria-selected=${this._tab === i ? 'true' : 'false'}
                aria-controls="ds-tabpanel"
                tabindex=${this._tab === i ? 0 : -1}
                @click=${() => { this._tab = i; }}
              >${name}</button>`,
            )}
          </div>
          <div class="tab-panel" role="tabpanel" id="ds-tabpanel" aria-labelledby="ds-tab-${this._tab}">
            ${DEMO_TABS[this._tab]} panel.
          </div>
        </div>

        <div class="demo">
          <span class="demo-label">Tags</span>
          <span class="tag">default</span>
          <span class="tag ac">accent</span>
          <span class="tag ok">ok</span>
          <span class="tag wn">warn</span>
          <span class="tag er">error</span>
          <span class="tag in">info</span>
          <span class="tag pill">12</span>
        </div>

        <div class="demo">
          <span class="demo-label">Toggle</span>
          <crowclaw-toggle
            label="Auto-approve read-only tools"
            ?checked=${this._toggleOn}
            @change=${(e: CustomEvent<boolean>) => { this._toggleOn = e.detail; }}
          ></crowclaw-toggle>
          <crowclaw-toggle label="Disabled" disabled></crowclaw-toggle>
        </div>
      `,
    );
  }

  private _renderFeedback() {
    return this._block(
      'feedback',
      'Feedback',
      'Modal for decisions, toast for outcomes, callout for persistent inline problems, empty and skeleton for absent or loading data.',
      html`
        <div class="demo">
          <span class="demo-label">Modal and toast</span>
          <crowclaw-button variant="secondary" @click=${() => { this._modalOpen = true; }}>Open modal</crowclaw-button>
          <crowclaw-button variant="ghost" @click=${() => showToast('Settings saved', 'success')}>Success toast</crowclaw-button>
          <crowclaw-button variant="ghost" @click=${() => showToast('Could not reach the runtime', 'error')}>Error toast</crowclaw-button>
          <crowclaw-button variant="ghost" @click=${() => showToast('Reconnecting...', 'info')}>Info toast</crowclaw-button>
        </div>
        <crowclaw-modal
          title="Delete session?"
          size="sm"
          ?open=${this._modalOpen}
          @close=${() => { this._modalOpen = false; }}
        >
          <p class="modal-body">This removes the transcript and its checkpoints. It cannot be undone.</p>
          <crowclaw-button slot="footer" variant="secondary" @click=${() => { this._modalOpen = false; }}>Cancel</crowclaw-button>
          <crowclaw-button slot="footer" variant="danger" @click=${() => { this._modalOpen = false; }}>Delete</crowclaw-button>
        </crowclaw-modal>

        <div class="demo column">
          <span class="demo-label">Callouts</span>
          <div class="callout er" role="alert">Runtime returned 502. Retrying in 5s.</div>
          <div class="callout wn">Two MCP servers share the tool name fs.read.</div>
          <div class="callout ok">All 14 tools passed the health check.</div>
          <div class="callout in">Changes apply to new sessions only.</div>
        </div>

        <div class="two-col">
          <div class="demo column">
            <span class="demo-label">Empty</span>
            <crowclaw-empty
              icon="jobs"
              title="No scheduled jobs"
              description="Jobs run prompts on a schedule and report back here."
              cta-label="Create a job"
            ></crowclaw-empty>
          </div>
          <div class="demo column">
            <span class="demo-label">Skeleton</span>
            <crowclaw-skeleton-card lines="3"></crowclaw-skeleton-card>
            <crowclaw-skeleton-list rows="3"></crowclaw-skeleton-list>
          </div>
        </div>

        <div class="demo">
          <span class="demo-label">Status dots (always paired with a label)</span>
          ${STATUSES.map(
            (s) => html`<span class="status-row"><crowclaw-status-dot status=${s} ?pulse=${s === 'running'}></crowclaw-status-dot>${s}</span>`,
          )}
        </div>
      `,
    );
  }

  private _renderData() {
    return this._block(
      'data',
      'Data display',
      'Key-value rows for one object, tables for many. Mono for ids, numbers and code. Code blocks use the syntax tokens.',
      html`<div class="two-col">
        <div class="card flush">
          <div class="kv"><span class="kv-k">Provider</span><span class="kv-v">anthropic</span></div>
          <div class="kv"><span class="kv-k">Model</span><span class="kv-v">claude-sonnet-5-5</span></div>
          <div class="kv"><span class="kv-k">Tokens today</span><span class="kv-v">48,210</span></div>
          <div class="kv"><span class="kv-k">Last run</span><span class="kv-v">2026-12-23 09:41</span></div>
        </div>
        <div class="card flush scroll-x">
          <table class="tokens">
            <thead><tr><th>Tool</th><th>Calls</th><th>Status</th></tr></thead>
            <tbody>
              <tr><td class="mono text-xs">web.search</td><td class="mono text-xs">128</td><td><span class="tag ok">ok</span></td></tr>
              <tr><td class="mono text-xs">fs.write</td><td class="mono text-xs">7</td><td><span class="tag wn">slow</span></td></tr>
              <tr><td class="mono text-xs">shell.exec</td><td class="mono text-xs">2</td><td><span class="tag er">denied</span></td></tr>
            </tbody>
          </table>
        </div>
      </div>
      <div class="mt-3">${unsafeHTML(this._codeHtml)}</div>`,
    );
  }

  private _renderIcons() {
    const names = ['x', 'check', 'alert', 'info', 'search', 'refresh', 'copy', 'pencil', 'trash', 'play', 'pause', 'settings'];
    return this._block(
      'icons',
      'Icons',
      '24px grid, 1.5 stroke, currentColor. 14px inline with text-xs/sm, 16px in nav and buttons. Icon-only buttons need aria-label.',
      html`<div class="demo">
        ${names.map((n) => html`<span class="icon-row"><crowclaw-icon name=${n} size="16"></crowclaw-icon>${n}</span>`)}
      </div>`,
    );
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'crowclaw-design-view': CrowClawDesignView;
  }
}
