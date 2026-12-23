/**
 * `<crowclaw-command-palette>` — Linear-style command palette opened by
 * Cmd+K / Ctrl+K (#178). Indexes four sources fetched lazily on first open:
 *
 *   - sessions  → GET /api/sessions?limit=200
 *   - memories  → GET /api/memory/snapshot
 *   - skills    → GET /api/skills
 *   - actions   → hardcoded (New chat / Reconnect WS / etc.)
 *
 * UI behaviour:
 *   - Tab cycles the active source filter
 *   - ArrowUp/Down moves the row cursor
 *   - Enter dispatches `crowclaw:cmdk-action` with the selected payload
 *   - Cmd/Ctrl+Enter dispatches the same with `newTab: true`
 *   - Esc closes; backdrop click closes
 *   - Recent searches persist to localStorage (max 20)
 *
 * Aggregation/scoring lives in `../lib/search.ts` so it can be unit-tested
 * without a DOM.
 */

import { LitElement, html, css, nothing } from 'lit';
import { customElement, state, query } from 'lit/decorators.js';
import { baseStyles } from '../lib/shared-styles.js';
import { api } from '../lib/api.js';
import {
  aggregateResults,
  loadRecent,
  saveRecent,
  type CommandResult,
  type CommandSource,
  type SessionLike,
  type MemoryLike,
  type SkillLike,
  type ActionLike,
} from '../lib/search.js';
// v0.8.1 (#248): single source of truth for action ids. The palette and the
// global keyboard registry agree on the same `crowclaw:cmdk-action` action
// strings; without this import they were free to drift. SHORTCUTS-derived
// actions appear in the Actions tab with their key combo as a hint, so
// users can learn the shortcut from the palette UI itself.
import { SHORTCUTS } from '../lib/keyboard.js';

interface SessionsResp {
  sessions?: Array<{ sessionId: string; title?: string; preview?: string }>;
}
interface MemorySnapshotResp {
  memory?: { entries?: Array<{ key: string; value: string; category?: string }> };
  user?: { entries?: Array<{ key: string; value: string; category?: string }> };
}
interface SkillsResp {
  skills?: Array<{ slug: string; title: string; summary?: string; triggerPhrases?: string[] }>;
}

// v0.8.1 (#248): Display key combos in the palette so users learn the
// shortcut while browsing actions. `cmd+,` etc. are kept as the source-of-
// truth shape (lowercase, no Unicode); the formatter prettifies them into
// the standard `⌘ ,` glyphs used elsewhere in the UI.
const PLATFORM_IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || '');

const formatKeyHint = (key: string): string => {
  // Chords like "g c" render as a sequence; otherwise split on `+`.
  if (key.includes(' ')) {
    return key.split(' ').map((k) => k.toUpperCase()).join(' then ');
  }
  return key
    .split('+')
    .map((part) => {
      const p = part.toLowerCase();
      if (p === 'cmd' || p === 'meta') return PLATFORM_IS_MAC ? '⌘' : 'Ctrl';
      if (p === 'ctrl') return 'Ctrl';
      if (p === 'shift') return PLATFORM_IS_MAC ? '⇧' : 'Shift';
      if (p === 'alt' || p === 'option') return PLATFORM_IS_MAC ? '⌥' : 'Alt';
      return part.length === 1 ? part.toUpperCase() : part;
    })
    .join(PLATFORM_IS_MAC ? ' ' : '+');
};

// Actions surfaced in the palette but NOT covered by the global SHORTCUTS
// table. These are kept as a manual list so the palette can offer entry
// points for things that don't deserve a dedicated keybinding.
const PALETTE_ONLY_ACTIONS: ActionLike[] = [
  { id: 'reconnect-ws',     label: 'Reconnect WS',      hint: 'Drop and re-establish transport' },
  { id: 'toggle-scheduler', label: 'Toggle scheduler',  hint: 'Pause or resume background jobs' },
  { id: 'switch-persona',   label: 'Switch persona',    hint: 'Pick a different agent persona' },
  { id: 'switch-preset',    label: 'Switch preset',     hint: 'Apply a config preset' },
  { id: 'goto-design',      label: 'Open design system', hint: 'Tokens and component reference' },
  { id: 'toggle-theme',     label: 'Toggle light/dark theme', hint: 'Switch the dashboard color scheme' },
];

// Lazy getter so the SHORTCUTS import is dereferenced AFTER both modules have
// finished loading. lib/keyboard.ts side-effect-imports this file (so the
// custom-element decorator runs before `registerCommandPalette` calls
// `createElement`), and this file imports SHORTCUTS from lib/keyboard.ts —
// a top-level spread of SHORTCUTS would observe an undefined binding during
// the cycle's evaluation phase. Reading inside a function defers access to
// runtime, by which time the cycle is fully initialised.
const buildHardcodedActions = (): ActionLike[] => [
  // SHORTCUTS-derived actions: the action `id` is the same string the keyboard
  // registry dispatches via `crowclaw:cmdk-action`, so a palette click and a
  // shortcut press hit the exact same listener in app.ts. `open-palette` is
  // skipped because the palette is already open when the user sees this list.
  ...SHORTCUTS
    .filter((s) => s.action !== 'open-palette')
    .map((s): ActionLike => ({
      id: s.action,
      label: s.description,
      hint: formatKeyHint(s.key),
    })),
  ...PALETTE_ONLY_ACTIONS,
];

const SOURCES: readonly CommandSource[] = ['sessions', 'memories', 'skills', 'actions'] as const;

const SOURCE_ICON: Record<CommandSource, string> = {
  sessions: '#',
  memories: 'M',
  skills: 'S',
  actions: '>',
};

const SOURCE_LABEL: Record<CommandSource, string> = {
  sessions: 'Sessions',
  memories: 'Memory',
  skills: 'Skills',
  actions: 'Actions',
};

@customElement('crowclaw-command-palette')
export class CrowClawCommandPalette extends LitElement {
  static styles = [baseStyles, css`
    :host {
      display: contents;
      font-family: var(--font-sans);
    }

    .overlay {
      /* v0.8.4 #245: dropped the legacy glass blur per the visual-reset
         (no glass surfaces). The bg-overlay token carries the contrast. */
      position: fixed;
      inset: 0;
      z-index: var(--z-palette);
      display: none;
      align-items: flex-start;
      justify-content: center;
      padding-top: 14vh;
      background: var(--backdrop);
    }
    .overlay.on { display: flex; }

    .panel {
      width: min(640px, 92vw);
      max-height: 70vh;
      display: flex;
      flex-direction: column;
      background: var(--surface-1);
      border: 1px solid var(--border);
      border-radius: var(--radius-lg);
      box-shadow: var(--shadow-lg);
      overflow: hidden;
    }

    .input-wrap {
      display: flex;
      align-items: center;
      gap: var(--sp-3);
      padding: var(--sp-4) var(--sp-5);
      border-bottom: 1px solid var(--border);
    }
    .input-wrap:focus-within { box-shadow: inset 0 -2px 0 var(--accent); }

    .input-icon {
      color: var(--text-muted);
      font-size: var(--text-sm);
      font-family: var(--font-mono);
    }

    .input {
      flex: 1;
      background: transparent;
      border: none;
      outline: none;
      color: var(--text);
      font-size: var(--text-lg);
      font-family: inherit;
    }
    .input::placeholder { color: var(--text-muted); }

    .kbd {
      display: inline-flex;
      align-items: center;
      padding: var(--sp-0-5) var(--sp-1-5);
      font-size: var(--text-2xs);
      font-family: var(--font-mono);
      color: var(--text-muted);
      background: var(--surface-1);
      border: 1px solid var(--border);
      border-radius: var(--radius-xs);
    }

    .tabs {
      display: flex;
      gap: 0;
      padding: 0 var(--sp-3);
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
    }
    .tab {
      padding: var(--sp-2) var(--sp-3);
      font-size: var(--text-xs);
      font-weight: var(--weight-medium);
      text-transform: uppercase;
      letter-spacing: 0.6px;
      color: var(--text-muted);
      cursor: pointer;
      border: none;
      background: transparent;
      border-bottom: 2px solid transparent;
      font-family: inherit;
    }
    .tab.active {
      color: var(--accent);
      border-bottom-color: var(--accent);
    }
    .tab .count {
      margin-left: var(--sp-1-5);
      font-size: var(--text-2xs);
      opacity: 0.7;
    }

    .list {
      flex: 1;
      overflow-y: auto;
      padding: var(--sp-2) 0;
    }
    .list::-webkit-scrollbar { width: 6px; }
    .list::-webkit-scrollbar-thumb {
      background: var(--tint-strong);
      border-radius: var(--radius-xs);
    }

    .row {
      display: flex;
      align-items: center;
      gap: var(--sp-3);
      padding: var(--sp-2) var(--sp-5);
      cursor: pointer;
      border-left: 2px solid transparent;
    }
    .row.active {
      background: var(--surface-1);
      border-left-color: var(--accent);
    }
    .row .ic {
      width: 18px;
      height: 18px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: var(--text-xs);
      font-family: var(--font-mono);
      color: var(--text-muted);
      background: var(--surface-1);
      border-radius: var(--radius-xs);
      flex-shrink: 0;
    }
    .row .body {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: var(--sp-0-5);
    }
    .row .title {
      color: var(--text);
      font-size: var(--text-sm);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .row .crumb {
      color: var(--text-muted);
      font-size: var(--text-xs);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .empty, .loading {
      padding: var(--sp-8) var(--sp-5);
      text-align: center;
      font-size: var(--text-sm);
      color: var(--text-muted);
    }

    .empty.group-label {
      padding: var(--sp-2) var(--sp-5) var(--sp-1);
      text-align: left;
      font-size: var(--text-2xs);
      letter-spacing: var(--tracking-caps);
      text-transform: uppercase;
    }

    .footer {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: var(--sp-2) var(--sp-5);
      border-top: 1px solid var(--border);
      font-size: var(--text-2xs);
      color: var(--text-muted);
      gap: var(--sp-3);
      flex-wrap: wrap;
      flex-shrink: 0;
    }
    .footer .grp { display: inline-flex; align-items: center; gap: var(--sp-1); }
  `];

  /** External "is open?" flag — read by `keyboard.ts` to toggle. */
  @state() open = false;
  @state() private _query = '';
  @state() private _activeSource: CommandSource = 'sessions';
  @state() private _activeIndex = 0;
  @state() private _loading = false;
  @state() private _sessions: SessionLike[] = [];
  @state() private _memories: MemoryLike[] = [];
  @state() private _skills: SkillLike[] = [];
  @state() private _recent: string[] = [];

  @query('.input') private _inputEl!: HTMLInputElement;

  private _loaded = false;

  /** Show the palette; lazy-load sources on first open. */
  show(): void {
    if (this.open) return;
    this.open = true;
    this._activeIndex = 0;
    this._recent = loadRecent();
    if (!this._loaded) void this._loadSources();
    // Focus the input after the next render tick so the @query resolves.
    requestAnimationFrame(() => this._inputEl?.focus());
  }

  /** Hide the palette and persist the current query (if any). */
  hide(): void {
    if (!this.open) return;
    this.open = false;
    if (this._query.trim()) {
      this._recent = saveRecent(this._query);
    }
  }

  private async _loadSources(): Promise<void> {
    this._loading = true;
    try {
      const [sessionsRes, memoryRes, skillsRes] = await Promise.allSettled([
        api<SessionsResp>('/api/sessions?limit=200'),
        api<MemorySnapshotResp>('/api/memory/snapshot'),
        api<SkillsResp>('/api/skills'),
      ]);

      if (sessionsRes.status === 'fulfilled') {
        this._sessions = (sessionsRes.value.sessions ?? []).map((s) => ({
          sessionId: s.sessionId,
          title: s.title,
          preview: s.preview,
        }));
      }

      if (memoryRes.status === 'fulfilled') {
        const mem = memoryRes.value.memory?.entries ?? [];
        const usr = memoryRes.value.user?.entries ?? [];
        this._memories = [...mem, ...usr].map((e) => ({
          key: e.key,
          value: e.value,
          category: e.category,
        }));
      }

      if (skillsRes.status === 'fulfilled') {
        this._skills = (skillsRes.value.skills ?? []).map((s) => ({
          slug: s.slug,
          title: s.title,
          summary: s.summary,
          triggerPhrases: s.triggerPhrases,
        }));
      }
      this._loaded = true;
    } finally {
      this._loading = false;
    }
  }

  private get _grouped(): Record<CommandSource, CommandResult[]> {
    return aggregateResults({
      query: this._query,
      sessions: this._sessions,
      memories: this._memories,
      skills: this._skills,
      actions: buildHardcodedActions(),
      perSource: 50,
    });
  }

  private _activeList(): CommandResult[] {
    return this._grouped[this._activeSource];
  }

  private _onInput = (e: Event) => {
    this._query = (e.target as HTMLInputElement).value;
    this._activeIndex = 0;
    // Auto-pick the first source that actually has results so an empty
    // active tab doesn't render "no results" while another tab matches.
    const grouped = this._grouped;
    if (grouped[this._activeSource].length === 0) {
      const next = SOURCES.find((s) => grouped[s].length > 0);
      if (next) this._activeSource = next;
    }
  };

  private _onKey = (e: KeyboardEvent) => {
    if (!this.open) return;

    if (e.key === 'Escape') {
      e.preventDefault();
      this.hide();
      return;
    }

    if (e.key === 'Tab') {
      e.preventDefault();
      const idx = SOURCES.indexOf(this._activeSource);
      const dir = e.shiftKey ? -1 : 1;
      this._activeSource = SOURCES[(idx + dir + SOURCES.length) % SOURCES.length];
      this._activeIndex = 0;
      return;
    }

    const list = this._activeList();
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      this._activeIndex = list.length === 0 ? 0 : (this._activeIndex + 1) % list.length;
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      this._activeIndex = list.length === 0 ? 0 : (this._activeIndex - 1 + list.length) % list.length;
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const item = list[this._activeIndex];
      if (item) this._fire(item, e.metaKey || e.ctrlKey);
    }
  };

  private _fire(result: CommandResult, newTab: boolean): void {
    if (this._query.trim()) this._recent = saveRecent(this._query);
    // v0.8.1 (#248): include a top-level `action` field when the result is an
    // action so app.ts (Agent A5) can use the same listener path it uses for
    // shortcut-triggered events (`detail: { action }`). For session/memory/
    // skill rows, `action` is omitted and the listener reads `detail.result`
    // as before — this keeps the existing palette UI shape intact.
    const detail: { result: CommandResult; newTab: boolean; action?: string } = { result, newTab };
    if (result.source === 'actions') {
      detail.action = result.id;
    }
    this.dispatchEvent(
      new CustomEvent('crowclaw:cmdk-action', {
        bubbles: true,
        composed: true,
        detail,
      }),
    );
    this.hide();
  }

  connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener('keydown', this._onKey);
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    window.removeEventListener('keydown', this._onKey);
  }

  render() {
    const grouped = this._grouped;
    const list = grouped[this._activeSource];
    const showRecents = !this._query.trim() && this._activeSource === 'sessions' && this._recent.length > 0;

    return html`
      <div class="overlay ${this.open ? 'on' : ''}" @click=${this._onBackdrop}>
        <div class="panel" @click=${(e: Event) => e.stopPropagation()}>
          <div class="input-wrap">
            <span class="input-icon">⌘K</span>
            <input
              class="input"
              type="text"
              .value=${this._query}
              @input=${this._onInput}
              placeholder="Search sessions, memories, skills, actions..."
              autocomplete="off"
              spellcheck="false"
            />
            <span class="kbd">esc</span>
          </div>

          <div class="tabs" role="tablist">
            ${SOURCES.map(
              (s) => html`
                <button
                  type="button"
                  class="tab ${this._activeSource === s ? 'active' : ''}"
                  role="tab"
                  aria-selected=${this._activeSource === s}
                  @click=${() => { this._activeSource = s; this._activeIndex = 0; }}
                >
                  ${SOURCE_LABEL[s]}<span class="count">${grouped[s].length}</span>
                </button>
              `,
            )}
          </div>

          <div class="list">
            ${this._loading
              ? html`<div class="loading">Loading...</div>`
              : showRecents
                ? this._renderRecents()
                : list.length === 0
                  ? html`<div class="empty">No results</div>`
                  : list.map((r, i) => this._renderRow(r, i === this._activeIndex))}
          </div>

          <div class="footer">
            <span class="grp"><span class="kbd">↑↓</span> navigate</span>
            <span class="grp"><span class="kbd">tab</span> switch source</span>
            <span class="grp"><span class="kbd">↵</span> open</span>
            <span class="grp"><span class="kbd">⌘↵</span> open in new tab</span>
          </div>
        </div>
      </div>
    `;
  }

  private _renderRow(r: CommandResult, isActive: boolean) {
    return html`
      <div
        class="row ${isActive ? 'active' : ''}"
        @mouseenter=${() => { this._activeIndex = this._activeList().indexOf(r); }}
        @click=${(e: MouseEvent) => this._fire(r, e.metaKey || e.ctrlKey)}
      >
        <span class="ic">${SOURCE_ICON[r.source]}</span>
        <span class="body">
          <span class="title">${r.title}</span>
          ${r.subtitle ? html`<span class="crumb">${r.subtitle}</span>` : nothing}
        </span>
      </div>
    `;
  }

  private _renderRecents() {
    return html`
      <div class="empty group-label">Recent</div>
      ${this._recent.map(
        (q) => html`
          <div class="row" @click=${() => { this._query = q; this._inputEl.value = q; this._activeIndex = 0; }}>
            <span class="ic">↺</span>
            <span class="body"><span class="title">${q}</span></span>
          </div>
        `,
      )}
    `;
  }

  private _onBackdrop = () => this.hide();
}

declare global {
  interface HTMLElementTagNameMap {
    'crowclaw-command-palette': CrowClawCommandPalette;
  }
}
