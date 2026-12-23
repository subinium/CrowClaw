import { LitElement, html, css, nothing, type TemplateResult } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import {
  api,
  authErrorKey,
  fetchAuthStatus,
  identityInitials,
  identityLabel,
  logout,
  providerLabelKey,
  roleLabelKey,
  takeAuthErrorFromUrl,
  verifyToken,
  type AuthStatus,
} from './lib/api.js';
import { connectWebSocket, type WsClient } from './lib/ws.js';
import { baseStyles, utilityStyles } from './lib/shared-styles.js';
import { getStoredLocale, setStoredLocale, useT, type Locale } from './lib/i18n.js';
import { showToast } from './components/toast.js';
// Event names live with the pill so a rename is a build error, not dead UI.
import { STATUS_PILL_ACTIONS } from './components/status-pill.js';
import './components/persona-pill.js';
import './components/active-model-badge.js';
import './components/modal.js';
import './components/button.js';
import './components/shortcut-help.js';

/** System status payload returned by GET /api/system/status. */
interface SystemStatus {
  /** Provider slot name. 'echo' = demo provider, 'none' = unconfigured. */
  provider?: string;
  /** True iff a real (non-echo) provider is configured. Derived if absent. */
  hasProvider?: boolean;
  /** True iff a config preset is bound. */
  hasPreset?: boolean;
  /** True iff the user has completed at least one chat. */
  firstChatComplete?: boolean;
  [key: string]: unknown;
}

/** Handle returned by `registerCommandPalette` in lib/keyboard.ts. */
interface CommandPaletteHandle {
  open(): void;
  close(): void;
  dispose(): void;
}

type RegisterCommandPaletteFn = (parent: HTMLElement) => CommandPaletteHandle;

/**
 * Fallback onboarding predicate (show onboarding when no real provider is
 * configured), used if views/onboarding-view.js fails to load.
 */
export function defaultShouldShowOnboarding(status: SystemStatus | null): boolean {
  if (!status) return false;
  if (typeof status.hasProvider === 'boolean') return !status.hasProvider;
  const provider = (status.provider ?? '').toLowerCase();
  return provider === '' || provider === 'none';
}

/**
 * Minimal Cmd+K registrar used if lib/keyboard.js fails to load: it only
 * dispatches `crowclaw:open-command-palette` so the shortcut stays alive.
 */
export function fallbackRegisterCommandPalette(_parent: HTMLElement): CommandPaletteHandle {
  void _parent;
  const handler = (e: KeyboardEvent) => {
    const isCmdK = (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k';
    if (!isCmdK) return;
    e.preventDefault();
    e.stopPropagation();
    document.dispatchEvent(new CustomEvent('crowclaw:open-command-palette'));
  };
  window.addEventListener('keydown', handler, { capture: true });
  return {
    open: () => document.dispatchEvent(new CustomEvent('crowclaw:open-command-palette')),
    close: () => document.dispatchEvent(new CustomEvent('crowclaw:close-command-palette')),
    dispose: () => window.removeEventListener('keydown', handler, { capture: true }),
  };
}

/**
 * Every hash route the shell knows. `design` (the living style guide) is
 * routable but deliberately absent from the sidebar nav. Legacy `#agent`
 * bookmarks redirect to `#settings` (the Agent surface lives there).
 */
/** Toast-worthy when published within the last 15s (or no timestamp: legacy frames). */
export function isFreshEvent(ts: string | undefined, now = Date.now()): boolean {
  if (!ts) return true;
  const at = Date.parse(ts);
  return !Number.isFinite(at) || now - at < 15_000;
}

export const ROUTABLE_VIEWS = ['chat', 'connect', 'automate', 'harness', 'settings', 'design', 'onboarding'] as const;
export type ViewName = (typeof ROUTABLE_VIEWS)[number];

export function isViewName(value: string): value is ViewName {
  return (ROUTABLE_VIEWS as readonly string[]).includes(value);
}

/** `#settings/agent` -> 'settings'; unknown hashes -> null. */
export function viewFromHash(hash: string): ViewName | null {
  const view = hash.replace(/^#/, '').split('/')[0];
  return isViewName(view) ? view : null;
}

interface ShellView {
  name: Exclude<ViewName, 'onboarding'>;
  render: () => TemplateResult;
  /** Mount only while active (heavy or rarely visited surfaces). */
  lazy?: boolean;
}

/** Main-area surfaces. Adding a view = one entry here + one NAV_ITEMS entry. */
const SHELL_VIEWS: readonly ShellView[] = [
  { name: 'chat', render: () => html`<crowclaw-chat-view></crowclaw-chat-view>` },
  {
    name: 'connect',
    render: () => html`
      <div class="mh"><h2>Connect</h2><p>Providers, integrations, and service connections</p></div>
      <div class="mb"><crowclaw-connect-view></crowclaw-connect-view></div>
    `,
  },
  { name: 'automate', render: () => html`<crowclaw-automate-view></crowclaw-automate-view>` },
  { name: 'harness', render: () => html`<crowclaw-harness-view></crowclaw-harness-view>` },
  { name: 'settings', render: () => html`<crowclaw-settings-view></crowclaw-settings-view>` },
  { name: 'design', render: () => html`<crowclaw-design-view></crowclaw-design-view>`, lazy: true },
];

interface PairingEntry {
  platform: string;
  senderId: string;
  code: string;
  expiresAt: string;
}

interface ActiveSession {
  id: string;
  sessionId?: string;
  model?: string;
  createdAt?: string;
  startedAt?: string;
  status?: string;
}

/* ------------------------------------------------------------------ */
/*  Pairing Modal                                                      */
/* ------------------------------------------------------------------ */

@customElement('crowclaw-pairing-modal')
export class CrowClawPairingModal extends LitElement {
  static styles = [
    baseStyles,
    utilityStyles,
    css`
      :host { display: block; }

      .pairing-list { display: flex; flex-direction: column; gap: var(--sp-3); }

      .pairing-card {
        background: var(--surface-2);
        border: 1px solid var(--border);
        padding: var(--sp-3) var(--sp-4);
        border-radius: var(--radius-md);
      }

      .pairing-row {
        display: flex;
        justify-content: space-between;
        align-items: center;
        font-size: var(--text-sm);
        margin-bottom: var(--sp-1);
      }

      .pairing-row:last-child { margin-bottom: 0; }

      .pairing-label { color: var(--text-muted); font-weight: var(--weight-medium); font-size: var(--text-xs); }
      .pairing-value { color: var(--text); font-family: var(--font-mono); font-size: var(--text-xs); }

      .pairing-actions { margin-top: var(--sp-3); display: flex; justify-content: flex-end; }

      .empty-msg,
      .loading-msg {
        color: var(--text-muted);
        font-size: var(--text-sm);
        text-align: center;
        padding: var(--sp-5) 0;
      }

      .loading-msg { font-size: var(--text-xs); padding: var(--sp-2) 0; }

      .err-msg {
        color: var(--error);
        font-size: var(--text-xs);
        margin-bottom: var(--sp-3);
      }
    `,
  ];

  @state() open = false;
  @state() private _pairings: PairingEntry[] = [];
  @state() private _loading = false;
  @state() private _approving = '';
  @state() private _error = '';

  private _pollTimer: ReturnType<typeof setInterval> | null = null;

  show() {
    this.open = true;
    this._fetchPairings();
    this._pollTimer = setInterval(() => this._fetchPairings(), 5000);
  }

  hide() {
    this.open = false;
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  private async _fetchPairings() {
    this._loading = true;
    try {
      const res = await api<{ pairings: PairingEntry[] }>('/api/gateway/pairings');
      this._pairings = res.pairings ?? [];
      this._error = '';
    } catch (err: unknown) {
      this._error = err instanceof Error ? err.message : 'Failed to fetch pairings';
    } finally {
      this._loading = false;
    }
  }

  private async _approve(code: string) {
    this._approving = code;
    try {
      await api('/api/gateway/pairing/approve', {
        method: 'POST',
        body: JSON.stringify({ code }),
      });
      await this._fetchPairings();
    } catch (err: unknown) {
      this._error = err instanceof Error ? err.message : 'Approval failed';
    } finally {
      this._approving = '';
    }
  }

  private _formatExpiry(iso: string): string {
    try {
      const d = new Date(iso);
      const now = Date.now();
      const diffMs = d.getTime() - now;
      if (diffMs <= 0) return 'Expired';
      const mins = Math.ceil(diffMs / 60_000);
      return mins <= 1 ? '<1m' : `${mins}m`;
    } catch {
      return iso;
    }
  }

  render() {
    const t = useT(getStoredLocale());
    return html`
      <crowclaw-modal
        ?open=${this.open}
        title=${t('pairing.title')}
        size="sm"
        @close=${() => this.hide()}
      >
        ${this._error ? html`<div class="err-msg" role="alert">${this._error}</div>` : nothing}

        ${this._pairings.length === 0 && !this._loading
          ? html`<div class="empty-msg">${t('pairing.none')}</div>`
          : html`
            <div class="pairing-list">
              ${this._pairings.map(p => html`
                <div class="pairing-card">
                  <div class="pairing-row">
                    <span class="pairing-label">${t('pairing.platform')}</span>
                    <span class="pairing-value">${p.platform}</span>
                  </div>
                  <div class="pairing-row">
                    <span class="pairing-label">${t('pairing.sender')}</span>
                    <span class="pairing-value">${p.senderId}</span>
                  </div>
                  <div class="pairing-row">
                    <span class="pairing-label">${t('pairing.code')}</span>
                    <span class="pairing-value">${p.code}</span>
                  </div>
                  <div class="pairing-row">
                    <span class="pairing-label">${t('pairing.expires')}</span>
                    <span class="pairing-value">${this._formatExpiry(p.expiresAt)}</span>
                  </div>
                  <div class="pairing-actions">
                    <crowclaw-button
                      variant="primary"
                      size="sm"
                      aria-label="Approve pairing for ${p.platform} ${p.senderId}"
                      ?loading=${this._approving === p.code}
                      @click=${() => this._approve(p.code)}
                    >${t('pairing.approve')}</crowclaw-button>
                  </div>
                </div>
              `)}
            </div>
          `}

        ${this._loading ? html`<div class="loading-msg" role="status">${t('pairing.loading')}</div>` : nothing}
      </crowclaw-modal>
    `;
  }
}

/* ------------------------------------------------------------------ */
/*  App Shell                                                          */
/* ------------------------------------------------------------------ */

@customElement('crowclaw-app')
export class CrowClawApp extends LitElement {
  static styles = [
    baseStyles,
    css`
      :host {
        display: block;
        height: 100%;
      }

      .app {
        display: grid;
        grid-template-columns: 220px 1fr;
        height: 100vh;
      }

      /* Collapsed via the palette's toggle-sidebar action; the element stays
         mounted so its reactive state survives. */
      .app.sidebar-collapsed { grid-template-columns: 0 1fr; }
      .app.sidebar-collapsed crowclaw-sidebar { display: none; }

      /* Skip link: off-screen until keyboard-focused. */
      .skip-to-content {
        position: absolute;
        left: -9999px;
        top: auto;
        width: 1px;
        height: 1px;
        overflow: hidden;
        z-index: var(--z-skip-link);
        background: var(--surface-1);
        color: var(--accent);
        border: 1px solid var(--accent);
        border-radius: var(--radius-sm);
        padding: var(--sp-2) var(--sp-3);
        font-size: var(--text-sm);
        font-weight: var(--weight-semibold);
        text-decoration: none;
      }
      .skip-to-content:focus {
        left: var(--sp-3);
        top: var(--sp-3);
        width: auto;
        height: auto;
        outline: var(--focus-ring);
      }

      /* Shell-owned extras slotted into the sidebar footer. */
      .sb-extras { display: flex; flex-direction: column; gap: var(--sp-1); margin-top: var(--sp-2); padding-top: var(--sp-2); border-top: 1px solid var(--border); }
      .sb-extras-row { display: flex; align-items: center; gap: var(--sp-2); }
      .sb-extras .ft-stat { font-size: var(--text-xs); color: var(--text-muted); font-family: var(--font-mono); }

      .ft-transport {
        font-size: var(--text-2xs);
        font-weight: var(--weight-semibold);
        font-family: var(--font-mono);
        color: var(--text-muted);
        background: var(--surface-1);
        border: 1px solid var(--border);
        padding: 0 var(--sp-1);
        line-height: 16px;
        border-radius: var(--radius-sm);
      }

      .ft-clickable {
        cursor: pointer;
        transition: color 0.15s;
      }

      .ft-clickable:hover { color: var(--text); }
      .ft-clickable:hover span { color: var(--text); }

      .ft-btn {
        display: flex;
        align-items: center;
        gap: var(--sp-2);
        background: none;
        border: none;
        padding: var(--sp-1) 0;
        color: var(--text-muted);
        font-size: var(--text-xs);
        font-weight: var(--weight-medium);
        font-family: var(--font-sans);
        cursor: pointer;
        transition: color var(--duration-fast) var(--ease-standard);
        width: 100%;
        text-align: left;
      }

      .ft-btn:hover { color: var(--accent); }

      .ft-btn svg { width: 14px; height: 14px; flex-shrink: 0; opacity: 0.6; }
      .ft-btn.subtle { opacity: 0.6; }
      .ft-btn.subtle:hover { opacity: 1; }
      .ft-btn:hover svg { opacity: 1; }

      .presence-panel {
        display: none;
        flex-direction: column;
        gap: var(--sp-1);
        padding: var(--sp-2) 0 0;
        border-top: 1px solid var(--border);
        margin-top: var(--sp-1);
      }

      .presence-panel.on { display: flex; }

      .session-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        font-size: var(--text-xs);
        color: var(--text-muted);
        font-family: var(--font-mono);
        padding: var(--sp-0-5) 0;
      }

      .session-id { max-width: 110px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .session-status { font-size: var(--text-2xs); text-transform: uppercase; letter-spacing: 0.4px; }

      /* Main */
      .mn { display: flex; flex-direction: column; overflow: hidden; }

      /* Header strip: status pill, demo badge, persona, model, locale, theme. */
      .app-header {
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: var(--sp-2);
        padding: var(--sp-2) var(--sp-4);
        border-bottom: 1px solid var(--border);
        background: var(--surface-1);
        flex-shrink: 0;
        min-height: 40px;
      }

      .app-header-right {
        display: flex;
        align-items: center;
        gap: var(--sp-2);
      }

      .header-select {
        height: var(--control-sm);
        border: 1px solid var(--control-border);
        background: var(--surface-1);
        color: var(--text);
        border-radius: var(--radius-sm);
        padding: 0 var(--sp-2);
        font-family: inherit;
        font-size: var(--text-xs);
        cursor: pointer;
      }
      .header-select:focus-visible {
        outline: var(--focus-ring);
        outline-offset: var(--focus-ring-offset);
      }

      .mh {
        padding: var(--sp-5) var(--sp-8) 0;
        flex-shrink: 0;
      }

      .mh h2 {
        font-size: var(--text-xl);
        font-weight: var(--weight-semibold);
        letter-spacing: var(--tracking-tight);
        color: var(--text);
      }

      .mh p { font-size: var(--text-xs); color: var(--text-muted); font-weight: var(--weight-medium); margin-top: var(--sp-0-5); }

      .mb { flex: 1; overflow-y: auto; padding: var(--sp-4) var(--sp-8) var(--sp-8); }

      .vw { display: none; width: 100%; height: 100%; }
      .vw.on { display: flex; flex-direction: column; }

      .placeholder {
        display: flex; align-items: center; justify-content: center;
        height: 100%; color: var(--text-muted); font-size: var(--text-sm);
      }

      /* Auth overlay: login dialog. */
      .auth-overlay {
        display: none;
        position: fixed;
        inset: 0;
        background: var(--backdrop);
        z-index: var(--z-modal);
        padding: var(--sp-6);
        box-sizing: border-box;
      }

      .auth-overlay.on {
        display: grid;
        place-items: center;
      }

      .auth-box {
        background: var(--surface-1);
        border: 1px solid var(--border);
        padding: var(--sp-6);
        width: 100%;
        max-width: 360px;
        box-sizing: border-box;
        border-radius: var(--radius-lg);
        box-shadow: var(--shadow-lg);
        display: flex;
        flex-direction: column;
        gap: var(--sp-4);
      }

      .auth-brand {
        display: flex;
        align-items: center;
        gap: var(--sp-3);
        margin-bottom: var(--sp-1);
      }

      .auth-brand-mark {
        width: 28px;
        height: 28px;
        border-radius: var(--radius-sm);
        background: linear-gradient(135deg, var(--accent) 0%, var(--accent-hover) 100%);
        display: grid;
        place-items: center;
        color: var(--on-accent);
        font-weight: var(--weight-bold);
        font-size: var(--text-base);
        letter-spacing: -0.02em;
      }

      .auth-box h2 {
        font-size: var(--text-lg);
        font-weight: var(--weight-semibold);
        letter-spacing: -0.01em;
        margin: 0;
        color: var(--text);
      }

      .auth-box p {
        font-size: var(--text-sm);
        color: var(--text-muted);
        margin: 0;
        line-height: 1.5;
      }

      .auth-field {
        display: flex;
        flex-direction: column;
        gap: var(--sp-2);
      }

      .auth-label {
        font-size: var(--text-xs);
        font-weight: var(--weight-medium);
        color: var(--text-muted);
        text-transform: uppercase;
        letter-spacing: 0.04em;
      }

      .auth-box input {
        width: 100%;
        height: var(--control-lg);
        padding: 0 var(--sp-3);
        border: 1px solid var(--border);
        background: var(--surface-1);
        color: var(--text);
        font-size: var(--text-sm);
        font-family: var(--font-sans);
        outline: none;
        box-sizing: border-box;
        border-radius: var(--radius-md);
        transition: border-color var(--duration-fast) var(--ease-spring),
                    background var(--duration-fast) var(--ease-spring);
      }

      .auth-box input::placeholder {
        color: var(--text-muted);
        font-family: var(--font-sans);
      }

      .auth-box input:hover:not(:focus) { background: var(--surface-2); }
      .auth-box input:focus {
        border-color: var(--accent);
        background: var(--surface-2);
      }
      .auth-box input:disabled { opacity: 0.5; cursor: not-allowed; }

      .auth-err {
        color: var(--error);
        font-size: var(--text-xs);
        min-height: 14px;
        line-height: 1.2;
      }

      /* Matches <crowclaw-button variant="primary" size="lg">. */
      .auth-box .btn {
        width: 100%;
        height: var(--control-lg);
        padding: 0 var(--sp-4);
        border: 1px solid var(--accent-strong);
        border-radius: var(--radius-sm);
        background: var(--accent-strong);
        color: var(--on-accent);
        font-family: inherit;
        font-size: var(--text-sm);
        font-weight: var(--weight-semibold);
        margin-top: var(--sp-1);
        cursor: pointer;
        transition: background var(--duration-fast) var(--ease-standard);
      }
      .auth-box .btn:hover:not(:disabled) {
        background: var(--accent-strong-hover);
        border-color: var(--accent-strong-hover);
      }
      .auth-box .btn:disabled { opacity: 0.45; cursor: not-allowed; }

      .auth-box a.btn {
        display: flex;
        align-items: center;
        justify-content: center;
        box-sizing: border-box;
        text-decoration: none;
      }

      .auth-divider {
        display: flex;
        align-items: center;
        gap: var(--sp-3);
        color: var(--text-muted);
        font-size: var(--text-xs);
      }
      .auth-divider::before,
      .auth-divider::after {
        content: '';
        flex: 1;
        height: 1px;
        background: var(--border);
      }

      /* Header identity chip + account menu */
      .identity { position: relative; }
      .identity-chip {
        display: inline-flex;
        align-items: center;
        gap: var(--sp-2);
        height: var(--control-sm);
        padding: 0 var(--sp-2) 0 var(--sp-0-5);
        border: 1px solid var(--border);
        border-radius: var(--radius-sm);
        background: var(--surface-1);
        color: var(--text);
        font: inherit;
        font-size: var(--text-xs);
        cursor: pointer;
      }
      .identity-chip:focus-visible { outline: var(--focus-ring); outline-offset: var(--focus-ring-offset); }
      .identity-avatar {
        display: grid;
        place-items: center;
        width: calc(var(--control-sm) - var(--sp-1));
        height: calc(var(--control-sm) - var(--sp-1));
        border-radius: var(--radius-xs);
        background: var(--accent-strong);
        color: var(--on-accent);
        font-size: var(--text-2xs);
        font-weight: var(--weight-bold);
        letter-spacing: var(--tracking-caps);
      }
      .identity-provider { color: var(--text-muted); }
      .identity-menu {
        position: absolute;
        right: 0;
        top: calc(100% + var(--sp-1));
        min-width: 220px;
        max-width: 320px;
        padding: var(--sp-3);
        background: var(--surface-1);
        border: 1px solid var(--border);
        border-radius: var(--radius-md);
        box-shadow: var(--shadow-md);
        z-index: var(--z-popover);
        display: flex;
        flex-direction: column;
        gap: var(--sp-1);
      }
      .identity-name {
        font-size: var(--text-sm);
        font-weight: var(--weight-semibold);
        color: var(--text);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .identity-meta {
        font-size: var(--text-xs);
        color: var(--text-muted);
        overflow-wrap: anywhere;
      }
      .identity-signout {
        margin-top: var(--sp-2);
        padding: var(--sp-1-5) var(--sp-2);
        border: 1px solid var(--border);
        border-radius: var(--radius-sm);
        background: transparent;
        color: var(--text);
        font: inherit;
        font-size: var(--text-xs);
        cursor: pointer;
        text-align: left;
      }
      .identity-signout:hover { background: var(--surface-2); }

      /* Mobile */
      .mobile-backdrop { display: none; position: fixed; inset: 0; background: var(--backdrop); z-index: calc(var(--z-drawer) - 1); }
      .mobile-backdrop.on { display: block; }

      .hamburger {
        display: none; position: fixed; top: var(--sp-3); left: var(--sp-3); z-index: calc(var(--z-drawer) + 1);
        background: var(--surface-2); border: 1px solid var(--border);
        color: var(--text); font-size: var(--text-xl); padding: var(--sp-1-5) var(--sp-2); cursor: pointer;
        border-radius: var(--radius-sm);
      }

      /* Transport / status banners */
      .banner-stack {
        position: sticky;
        top: 0;
        z-index: var(--z-sticky);
        display: flex;
        flex-direction: column;
      }

      .banner {
        padding: var(--sp-2) var(--sp-4);
        font-size: var(--text-xs);
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--sp-3);
        line-height: 1.4;
      }

      .banner.warn {
        background: var(--warn-soft);
        border-bottom: 1px solid var(--warn-border);
        color: var(--text);
      }

      .banner.info {
        background: var(--info-soft);
        border-bottom: 1px solid var(--info-border);
        color: var(--text);
      }

      .banner-msg { display: flex; align-items: center; gap: var(--sp-2); min-width: 0; }
      .banner-msg svg { flex-shrink: 0; }

      .banner-btn {
        background: transparent;
        border: 1px solid currentColor;
        color: inherit;
        padding: var(--sp-0-5) var(--sp-3);
        border-radius: var(--radius-sm);
        font-size: var(--text-xs);
        font-family: inherit;
        cursor: pointer;
        flex-shrink: 0;
      }
      .banner-btn:hover { background: var(--tint-hover); }

      @media (max-width: 768px) {
        .hamburger { display: block; }
        crowclaw-sidebar { position: fixed; left: -240px; top: 0; bottom: 0; z-index: var(--z-drawer); transition: left 0.2s ease; }
        crowclaw-sidebar.mobile-open { left: 0; }
        .app { grid-template-columns: 1fr; }
      }
    `,
  ];

  @state() private currentView: ViewName = 'chat';
  @state() private mobileOpen = false;
  /** Toggled by the palette's toggle-sidebar action. */
  @state() private sidebarCollapsed = false;
  /** Keyboard-help sheet, opened via `crowclaw:open-shortcut-help`. */
  @state() private shortcutHelpOpen = false;
  @state() private connectionStatus: 'connecting' | 'connected' | 'error' = 'connecting';
  @state() private authenticated = false;
  @state() private authError = '';
  @state() private authSubmitting = false;
  /** Last /api/auth/check result: sign-in methods for the overlay, identity for the header chip. */
  @state() private authStatus: AuthStatus | null = null;
  @state() private identityMenuOpen = false;
  @state() private sessionCount = 0;
  @state() private jobCount = 0;
  @state() private toolCount = 0;
  @state() private modelName = '';
  @state() private transportType: 'WS' | 'SSE' = 'WS';
  @state() private subscriberCount = 0;
  @state() private presenceOpen = false;
  @state() private activeSessions: ActiveSession[] = [];
  @state() private instanceVersion = '';
  @state() private instanceRuntime = '';
  @state() private themeMode: 'light' | 'dark' | 'system' = 'system';
  @state() private localeMode: Locale = 'en';
  @state() private releaseLatest: string | null = null;
  @state() private releaseOutdated = false;
  /** Latest snapshot from /api/system/status. Drives onboarding + demo badge. */
  @state() private systemStatus: SystemStatus | null = null;
  /** True when no real provider is configured — gates the onboarding view. */
  @state() private showOnboarding = false;
  /** True when the active provider is the demo "echo" — drives demo-badge. */
  @state() private demoMode = false;
  /**
   * True once the WS transport has given up and the SSE fallback is
   * carrying events. Surfaces the persistent banner with a reconnect
   * button (issue #141). Cleared on a successful WS open.
   */
  @state() private transportFallback = false;
  /**
   * Snapshot of the most recent `droppedSinceLast` count reported by the
   * heartbeat. The banner shows for ~6s after a non-zero value lands so
   * the user notices a transport issue without it being a permanent UI
   * fixture (issue #145 / web side).
   */
  @state() private droppedFrames = 0;
  private _droppedFramesTimer: ReturnType<typeof setTimeout> | null = null;

  private _wsClient: WsClient | null = null;

  /** Handle returned by registerCommandPalette(); set in firstUpdated. */
  private _commandPaletteHandle: CommandPaletteHandle | null = null;
  /** True after firstUpdated has run once — guards against double registration. */
  private _commandPaletteRegistered = false;
  private _systemThemeQuery: MediaQueryList | null = null;
  private _systemThemeHandler = () => {
    if (this.themeMode === 'system') this._applyTheme();
  };

  private _authRequiredHandler = () => {
    // A 401 means the session is gone server-side; drop the realtime channel
    // that was authorized with it and re-read which sign-in methods exist.
    this._resetSessionState();
    void this._refreshAuthStatus();
    showToast(useT(this.localeMode)('app.sessionExpired'), 'error');
  };

  private _hashChangeHandler = () => {
    const raw = location.hash.slice(1);
    // Legacy `#agent` bookmarks: rewriting the hash re-enters this handler
    // with the canonical value, so return early.
    if (raw === 'agent' || raw.startsWith('agent/')) {
      location.hash = 'settings';
      return;
    }
    // Sub-routes (`#settings/agent`) are handled by the view itself.
    const view = viewFromHash(raw);
    if (view) this.currentView = view;
  };

  private _globalKeyHandler = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      if (this.mobileOpen) this.mobileOpen = false;
      if (this.presenceOpen) this.presenceOpen = false;
      // Backstop for the help sheet's own close event.
      if (this.shortcutHelpOpen) this.shortcutHelpOpen = false;
      if (this.identityMenuOpen) this.identityMenuOpen = false;
    }
  };

  /**
   * Status-pill quick actions. Each maps to a runtime call plus a toast;
   * API errors surface in the toast instead of breaking the shell.
   */
  private _reconnectWsHandler = () => {
    this._reconnectTransport();
    showToast(useT(this.localeMode)('app.reconnectingWs'), 'info');
  };

  private _testProviderHandler = async () => {
    try {
      const res = await api<{ ok: boolean; error?: string }>('/api/providers/test', {
        method: 'POST',
        body: JSON.stringify({ slot: 'primary' }),
      });
      if (res.ok) {
        showToast(useT(this.localeMode)('app.providerPassed'), 'success');
      } else {
        showToast(useT(this.localeMode)('app.providerFailed', { error: res.error ?? 'unknown error' }), 'error');
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Provider check failed';
      showToast(msg, 'error');
    }
  };

  private _resumeSchedulerHandler = async () => {
    try {
      await api('/api/scheduler/resume', { method: 'POST' });
      showToast(useT(this.localeMode)('app.schedulerResumed'), 'success');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : useT(this.localeMode)('app.schedulerResumeFailed');
      showToast(msg, 'error');
    }
  };

  /**
   * Palette and keyboard shortcuts both dispatch `crowclaw:cmdk-action`
   * with `detail.action`. `goto-<view>` navigates to any routable view
   * (including the hidden #design guide); unknown actions are ignored.
   */
  private _cmdkActionHandler = (e: Event) => {
    const detail = (e as CustomEvent).detail;
    const action: string | undefined = detail?.action;
    if (!action) return;
    if (action.startsWith('goto-')) {
      const view = action.slice('goto-'.length);
      if (isViewName(view) && view !== 'onboarding') this._navigateTo(view);
      return;
    }
    switch (action) {
      case 'new-chat':
        window.dispatchEvent(new CustomEvent('crowclaw:new-chat'));
        break;
      case 'abort-session':
        window.dispatchEvent(new CustomEvent('crowclaw:abort-session'));
        break;
      case 'toggle-sidebar':
        this.sidebarCollapsed = !this.sidebarCollapsed;
        break;
      case 'toggle-inspector':
        window.dispatchEvent(new CustomEvent('crowclaw:toggle-inspector'));
        break;
      case 'open-settings':
        this._navigateTo('settings');
        break;
      case 'open-keyboard-help':
        window.dispatchEvent(new CustomEvent('crowclaw:open-shortcut-help'));
        break;
      case 'reconnect-ws':
        this._reconnectWsHandler();
        break;
      case 'toggle-theme':
        this._setTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
        break;
      default:
        // Session/memory/skill picks carry no shell-level effect.
        break;
    }
  };

  /** The #design guide's theme toggle routes through the persisted setting. */
  private _setThemeHandler = (e: Event) => {
    const mode = (e as CustomEvent<{ mode?: string }>).detail?.mode;
    if (mode === 'light' || mode === 'dark' || mode === 'system') this._setTheme(mode);
  };

  /** Window-level open/close events for the keyboard-help sheet. */
  private _shortcutHelpOpenHandler = () => {
    this.shortcutHelpOpen = true;
  };

  private _shortcutHelpCloseHandler = () => {
    this.shortcutHelpOpen = false;
  };

  /**
   * The wizard's skip button and its "Edit anytime in Connect" link emit
   * `crowclaw:onboarding-skip`. Tear down onboarding at once so the user
   * lands on the route the link already set (chat if none).
   */
  private _onboardingSkipHandler = () => {
    this.showOnboarding = false;
    if (this.currentView === 'onboarding') {
      const view = viewFromHash(location.hash);
      if (view && view !== 'onboarding') {
        this.currentView = view;
      } else {
        this.currentView = 'chat';
        location.hash = 'chat';
      }
    }
  };

  /**
   * Wizard completion: re-fetch status (demo badge / hasProvider reflect
   * the new key) and route to chat. Onboarding only comes back if
   * /api/system/status says so.
   */
  private _onboardingCompleteHandler = async () => {
    try {
      const status = await api<SystemStatus>('/api/system/status');
      this.systemStatus = status;
      this.showOnboarding = defaultShouldShowOnboarding(status);
      this.demoMode = (status.provider ?? '').toLowerCase() === 'echo';
    } catch {
      // Don't strand the user on the wizard; the next load reconciles.
      this.showOnboarding = false;
    }
    // The wizard saved a provider; let the header model badge refresh now.
    document.dispatchEvent(new CustomEvent('crowclaw:provider-config-changed'));
    if (!this.showOnboarding) {
      this.currentView = 'chat';
      location.hash = 'chat';
      showToast(useT(this.localeMode)('app.setupComplete'), 'success');
    }
  };

  connectedCallback() {
    super.connectedCallback();
    this._restorePreferences();
    const raw = location.hash.slice(1);
    if (raw === 'agent' || raw.startsWith('agent/')) {
      location.hash = 'settings';
      this.currentView = 'settings';
    } else {
      const view = viewFromHash(raw);
      if (view) this.currentView = view;
    }
    document.addEventListener('crowclaw:auth-required', this._authRequiredHandler);
    window.addEventListener('hashchange', this._hashChangeHandler);
    window.addEventListener('keydown', this._globalKeyHandler);
    document.addEventListener(STATUS_PILL_ACTIONS.reconnectWs, this._reconnectWsHandler);
    document.addEventListener(STATUS_PILL_ACTIONS.testProvider, this._testProviderHandler);
    document.addEventListener(STATUS_PILL_ACTIONS.resumeScheduler, this._resumeSchedulerHandler);
    document.addEventListener('crowclaw:onboarding-complete', this._onboardingCompleteHandler);
    document.addEventListener('crowclaw:onboarding-skip', this._onboardingSkipHandler);
    // The palette lives under document.body, outside this shadow root.
    window.addEventListener('crowclaw:cmdk-action', this._cmdkActionHandler);
    window.addEventListener('crowclaw:set-theme', this._setThemeHandler);
    window.addEventListener('crowclaw:open-shortcut-help', this._shortcutHelpOpenHandler);
    window.addEventListener('crowclaw:close-shortcut-help', this._shortcutHelpCloseHandler);
    this._systemThemeQuery = window.matchMedia?.('(prefers-color-scheme: dark)') ?? null;
    this._systemThemeQuery?.addEventListener('change', this._systemThemeHandler);
    this._consumeAuthError();
    this._checkAuth();
  }

  /** Shows `?auth_error=` from the SSO callback once, then strips it from the URL. */
  private _consumeAuthError() {
    const { code, cleanUrl } = takeAuthErrorFromUrl(location.href);
    if (!code) return;
    this.authError = useT(this.localeMode)(authErrorKey(code));
    if (cleanUrl !== null) history.replaceState(history.state, '', cleanUrl);
  }

  private async _refreshAuthStatus(): Promise<AuthStatus> {
    const status = await fetchAuthStatus();
    this.authStatus = status;
    return status;
  }

  /** Tears down everything that was authorized by the previous session. */
  private _resetSessionState() {
    this._wsClient?.close();
    this._wsClient = null;
    this.authenticated = false;
    this.identityMenuOpen = false;
    this.presenceOpen = false;
    this.activeSessions = [];
    this.sessionCount = 0;
    this.subscriberCount = 0;
    this.transportFallback = false;
    this.connectionStatus = 'connecting';
  }

  private _restorePreferences() {
    const storedTheme = localStorage.getItem('crowclaw:theme');
    this.themeMode = storedTheme === 'light' || storedTheme === 'dark' || storedTheme === 'system'
      ? storedTheme
      : 'system';
    this.localeMode = getStoredLocale();
    this._applyTheme();
    document.documentElement.lang = this.localeMode;
  }

  private _applyTheme() {
    const systemDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? true;
    const resolved = this.themeMode === 'system' ? (systemDark ? 'dark' : 'light') : this.themeMode;
    document.documentElement.dataset.theme = resolved;
  }

  private _setTheme(mode: 'light' | 'dark' | 'system') {
    this.themeMode = mode;
    localStorage.setItem('crowclaw:theme', mode);
    this._applyTheme();
  }

  private _setLocale(locale: Locale) {
    this.localeMode = locale;
    setStoredLocale(locale);
  }

  /**
   * Register Cmd+K exactly once. The flag flips synchronously so a repeat
   * `firstUpdated` is a no-op. keyboard.js (and the palette it mounts) is
   * loaded on demand so the shell's first render, and importing app.ts in
   * tests, doesn't pull it in; a load failure degrades to the fallback.
   */
  firstUpdated() {
    if (this._commandPaletteRegistered) return;
    this._commandPaletteRegistered = true;

    import('./lib/keyboard.js')
      .then((mod) => {
        const register = (mod as { registerCommandPalette?: RegisterCommandPaletteFn })
          .registerCommandPalette;
        if (typeof register !== 'function') {
          throw new Error('lib/keyboard.js is missing registerCommandPalette export');
        }
        // Mount on body so the palette overlays the shell's shadow DOM.
        this._commandPaletteHandle = register(document.body);
      })
      .catch((err: unknown) => {
        // eslint-disable-next-line no-console
        console.warn(
          '[crowclaw-app] registerCommandPalette unavailable, using fallback:',
          err,
        );
        this._commandPaletteHandle = fallbackRegisterCommandPalette(document.body);
      });
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this._wsClient?.close();
    this._wsClient = null;
    if (this._droppedFramesTimer) {
      clearTimeout(this._droppedFramesTimer);
      this._droppedFramesTimer = null;
    }
    document.removeEventListener('crowclaw:auth-required', this._authRequiredHandler);
    window.removeEventListener('hashchange', this._hashChangeHandler);
    window.removeEventListener('keydown', this._globalKeyHandler);
    document.removeEventListener(STATUS_PILL_ACTIONS.reconnectWs, this._reconnectWsHandler);
    document.removeEventListener(STATUS_PILL_ACTIONS.testProvider, this._testProviderHandler);
    document.removeEventListener(STATUS_PILL_ACTIONS.resumeScheduler, this._resumeSchedulerHandler);
    document.removeEventListener('crowclaw:onboarding-complete', this._onboardingCompleteHandler);
    document.removeEventListener('crowclaw:onboarding-skip', this._onboardingSkipHandler);
    window.removeEventListener('crowclaw:cmdk-action', this._cmdkActionHandler);
    window.removeEventListener('crowclaw:set-theme', this._setThemeHandler);
    window.removeEventListener('crowclaw:open-shortcut-help', this._shortcutHelpOpenHandler);
    window.removeEventListener('crowclaw:close-shortcut-help', this._shortcutHelpCloseHandler);
    this._systemThemeQuery?.removeEventListener('change', this._systemThemeHandler);
    this._systemThemeQuery = null;
    if (this._commandPaletteHandle) {
      this._commandPaletteHandle.dispose();
      this._commandPaletteHandle = null;
    }
    this._commandPaletteRegistered = false;
  }

  private async _checkAuth() {
    try {
      this._checkHealth();
      // Don't connect transport before auth — when a dashToken is configured,
      // the WS/SSE 401s, the client burns through its 3-failure budget, and
      // never reconnects after login. Connect inside _initApp() instead, after
      // we know auth is established.
      const status = await this._refreshAuthStatus();
      if (status.authenticated) {
        this.authenticated = true;
        this._initApp();
      }
    } catch {
      // Auth check failed, show overlay
    }
  }

  private async _checkHealth() {
    try {
      const health = await api<{ ok: boolean; version?: string; runtime?: string }>('/health');
      this.connectionStatus = health.ok ? 'connected' : 'error';
      if (health.version) this.instanceVersion = health.version;
      if (health.runtime) this.instanceRuntime = health.runtime;
    } catch {
      this.connectionStatus = 'error';
    }
  }

  private _connectTransport() {
    this._wsClient?.close();

    this._wsClient = connectWebSocket({
      onEvent: (event) => {
        if (event.type === 'heartbeat') {
          const data = event.data;
          if (typeof data.sessions === 'number') this.sessionCount = data.sessions;
          if (typeof data.subscribers === 'number') this.subscriberCount = data.subscribers;
          // Issue #145 (web side): the heartbeat reports frames this client
          // lost to backpressure since the previous heartbeat (the client
          // also refetches via `crowclaw:resync`). Surface the count via a
          // transient banner — auto-dismissing keeps the UI calm during a
          // single hiccup but still calls out persistent loss.
          const dropped = typeof data.droppedSinceLast === 'number' ? data.droppedSinceLast : 0;
          if (dropped > 0) {
            this.droppedFrames = dropped;
            if (this._droppedFramesTimer) clearTimeout(this._droppedFramesTimer);
            this._droppedFramesTimer = setTimeout(() => {
              this.droppedFrames = 0;
              this._droppedFramesTimer = null;
            }, 6000);
          }
          return;
        }

        // Issue #140 (web side): typed session lifecycle events. Each one
        // dispatches a DOM event the chat-view picks up to refresh its
        // session list / inject a timeline marker. Toast surfaces the
        // event globally so the user sees it even when on another view.
        if (
          event.type === 'session:steered' ||
          event.type === 'session:aborted' ||
          event.type === 'session:forked' ||
          event.type === 'session:compacted'
        ) {
          document.dispatchEvent(new CustomEvent('crowclaw:session-event', {
            detail: { type: event.type, data: event.data },
          }));
          // Events replayed after a reconnect still update the views, but
          // only fresh ones toast: a burst of stale notices is noise.
          if (isFreshEvent(event.ts)) {
            const verb = event.type.split(':')[1];
            const sid = typeof event.data.sessionId === 'string' ? event.data.sessionId.slice(0, 8) : '';
            showToast(`Session ${sid ? sid + ' ' : ''}${verb}`, 'info');
          }
        }

        // #177 (agent A4): bridge any session:*/gateway:*/job:* event into
        // the window-scoped STATUS_PILL_EVENTBUS_BRIDGE_EVENT so the pill
        // refreshes immediately instead of waiting for its 30s tick. We
        // do this AFTER the toast so the user gets both the notification
        // and the up-to-date pill colour at the same time.
        if (
          typeof event.type === 'string' &&
          (event.type.startsWith('session:') ||
            event.type.startsWith('gateway:') ||
            event.type.startsWith('job:') ||
            // v0.8.0 (#238) — self-improvement loop. Drafts tab listens to
            // `crowclaw-event` for `learning:*` to live-refresh its pending
            // drafts list without waiting for the polling tick.
            event.type.startsWith('learning:') ||
            // v0.8.1 (#246) — chat-view's memory stream subscribes to the
            // `crowclaw-event` bridge for `memory:captured` / `memory:recalled`.
            // Without this allowlist entry the bridge silently drops every
            // memory event and the panel never updates outside its polling tick.
            event.type.startsWith('memory:') ||
            // v0.8.4 (#181) — chat-view subscribes to `skill:matched` to
            // render the chip row above the next assistant message and to
            // aggregate per-skill activation counters.
            event.type.startsWith('skill:'))
        ) {
          window.dispatchEvent(new CustomEvent('crowclaw-event', {
            detail: { type: event.type, data: event.data },
          }));
          if (event.type.startsWith('session:')) return; // already handled above
        }
      },
      onOpen: () => {
        this.connectionStatus = 'connected';
        // Determine transport: if WsClient.isConnected(), it is WS; otherwise SSE fallback
        this.transportType = this._wsClient?.isConnected() ? 'WS' : 'SSE';
        // A successful WS open (manual reconnect or the background probe
        // that runs while on SSE) clears the fallback banner.
        if (this._wsClient?.isConnected()) {
          if (this.transportFallback) {
            document.dispatchEvent(new CustomEvent('crowclaw:transport-fallback', { detail: { active: false } }));
          }
          this.transportFallback = false;
        }
      },
      onClose: () => {
        this.connectionStatus = 'connecting';
      },
      onError: () => {
        this.connectionStatus = 'connecting';
      },
      onFallback: () => {
        this.transportType = 'SSE';
        this.transportFallback = true;
        // Informational: SSE carries the same events; chat keeps streaming.
        document.dispatchEvent(new CustomEvent('crowclaw:transport-fallback', { detail: { active: true } }));
      },
      onReconnect: () => {
        this.transportFallback = false;
        document.dispatchEvent(new CustomEvent('crowclaw:transport-fallback', { detail: { active: false } }));
      },
    });
  }

  private _reconnectTransport() {
    this._wsClient?.reconnect();
  }

  private async _initApp() {
    // Establish (or re-establish) the realtime transport now that we're authed.
    // Calling this after a fresh login fixes the empty-dashboard symptom where
    // WS/SSE were started before auth, exhausted their retry budget, and never
    // reconnected.
    this._connectTransport();
    try {
      const tools = await api<{ tools: unknown[] }>('/api/tools');
      this.toolCount = tools.tools?.length ?? 0;
    } catch { /* non-critical */ }
    try {
      const release = await api<{ current?: string; latest?: string | null; isOutdated?: boolean }>('/api/system/release-check');
      this.releaseLatest = release.latest ?? null;
      this.releaseOutdated = Boolean(release.isOutdated);
    } catch { /* non-critical */ }

    // `provider: 'none'` (or absent) routes to onboarding; 'echo' lights
    // the demo badge.
    try {
      const status = await api<SystemStatus>('/api/system/status');
      this.systemStatus = status;

      // Prefer the onboarding view's richer predicate; fall back to the
      // local default if that module fails to load.
      let predicate: (s: SystemStatus | null) => boolean = defaultShouldShowOnboarding;
      try {
        const mod = await import('./views/onboarding-view.js');
        const fn = (mod as { shouldShowOnboarding?: (s: SystemStatus | null) => boolean })
          .shouldShowOnboarding;
        if (typeof fn === 'function') predicate = fn;
      } catch {
        // Keep the local default.
      }

      this.showOnboarding = predicate(status);
      const provider = (status.provider ?? '').toLowerCase();
      this.demoMode = provider === 'echo';
      // No provider: land on onboarding regardless of the persisted hash.
      if (this.showOnboarding) {
        this.currentView = 'onboarding';
      }
    } catch {
      // Non-critical: leave onboarding/demoMode at defaults. The header
      // pills simply don't render until status resolves.
    }
  }

  private async _authSubmit() {
    const t = useT(this.localeMode);
    const input = this.shadowRoot?.querySelector<HTMLInputElement>('#authIn');
    const token = input?.value.trim();
    if (!token) {
      this.authError = t('auth.enterToken');
      return;
    }
    this.authError = '';
    this.authSubmitting = true;
    try {
      const ok = await verifyToken(token);
      if (ok) {
        if (input) input.value = '';
        this.authenticated = true;
        this._initApp();
        void this._refreshAuthStatus();
      } else {
        this.authError = t('auth.invalidToken');
      }
    } finally {
      this.authSubmitting = false;
    }
  }

  private _renderAuthOverlay(t: ReturnType<typeof useT>) {
    const methods = this.authStatus?.methods;
    const sso = this.authStatus?.sso;
    // Before the first status arrives (or from an older runtime) assume token auth.
    const showToken = !methods || methods.token || (!sso && !methods.tailscale && !methods.cfAccess);
    return html`
      <div class="auth-overlay ${this.authenticated ? '' : 'on'}">
        <div class="auth-box" role="dialog" aria-modal="true" aria-labelledby="authTitle">
          <div class="auth-brand">
            <div class="auth-brand-mark">C</div>
            <h2 id="authTitle">CrowClaw</h2>
          </div>
          <p>${showToken ? t('auth.tokenPrompt') : t('auth.prompt')}</p>
          ${sso
            ? html`<a class="btn btn-p" href=${sso.startUrl}>${t('auth.signInWith', { provider: sso.providerName })}</a>`
            : nothing}
          ${sso && showToken ? html`<div class="auth-divider">${t('auth.or')}</div>` : nothing}
          ${showToken
            ? html`
              <div class="auth-field">
                <label class="auth-label" for="authIn">${t('auth.tokenLabel')}</label>
                <input id="authIn" type="password" placeholder="••••••••"
                       autocomplete="current-password"
                       aria-label=${t('auth.tokenAria')}
                       ?disabled=${this.authSubmitting}
                       @input=${this._authInput}
                       @keydown=${this._authKeydown}>
              </div>
              <button class="btn ${sso ? '' : 'btn-p'}" aria-label=${t('auth.signInAria')}
                      ?disabled=${this.authSubmitting}
                      @click=${this._authSubmit}>
                ${this.authSubmitting ? t('auth.signingIn') : t('auth.signIn')}
              </button>`
            : nothing}
          ${!showToken && !sso ? html`<p>${t('auth.noMethods')}</p>` : nothing}
          <div class="auth-err" role="alert">${this.authError}</div>
        </div>
      </div>
    `;
  }

  private _renderIdentityChip(t: ReturnType<typeof useT>) {
    const identity = this.authStatus?.identity;
    if (!identity) return nothing;
    const name = identityLabel(identity);
    const role = identity.roles.includes('owner') ? 'owner' : identity.roles.includes('operator') ? 'operator' : 'viewer';
    const expiresAt = this.authStatus?.expiresAt;
    // Proxy identities (Tailscale, Cloudflare Access) and the local operator are
    // re-established on every request, so only cookie sessions can sign out.
    const canSignOut = identity.provider === 'token' || identity.provider === 'oidc';
    return html`
      <div class="identity"
           @focusout=${(e: FocusEvent) => {
             const next = e.relatedTarget as Node | null;
             if (!next || !(e.currentTarget as HTMLElement).contains(next)) this.identityMenuOpen = false;
           }}>
        <button class="identity-chip"
                aria-haspopup="menu"
                aria-expanded=${this.identityMenuOpen ? 'true' : 'false'}
                aria-label=${t('auth.menuAria', { name })}
                title=${t('auth.signedInAs', { name })}
                @click=${() => { this.identityMenuOpen = !this.identityMenuOpen; }}>
          <span class="identity-avatar" aria-hidden="true">${identityInitials(identity)}</span>
          <span class="identity-provider">${t(providerLabelKey(identity.provider))}</span>
        </button>
        ${this.identityMenuOpen
          ? html`
            <div class="identity-menu" role="menu">
              <div class="identity-name">${name}</div>
              ${identity.email && identity.email !== name ? html`<div class="identity-meta">${identity.email}</div>` : nothing}
              <div class="identity-meta">${t(providerLabelKey(identity.provider))} / ${t(roleLabelKey(role))}</div>
              ${expiresAt
                ? html`<div class="identity-meta">${t('auth.expires', { time: new Date(expiresAt).toLocaleString(this.localeMode) })}</div>`
                : nothing}
              ${canSignOut
                ? html`<button class="identity-signout" role="menuitem" @click=${this._logout}>${t('app.signOut')}</button>`
                : nothing}
            </div>`
          : nothing}
      </div>
    `;
  }

  private _authKeydown(e: KeyboardEvent) {
    // Clear any prior error as soon as the user starts typing again
    if (this.authError) this.authError = '';
    if (e.key === 'Enter') this._authSubmit();
  }

  private _authInput() {
    if (this.authError) this.authError = '';
  }

  private _openPairingModal() {
    const modal = this.shadowRoot?.querySelector<CrowClawPairingModal>('crowclaw-pairing-modal');
    modal?.show();
  }

  private async _togglePresence() {
    this.presenceOpen = !this.presenceOpen;
    if (this.presenceOpen) {
      try {
        const res = await api<{ sessions: Array<{ sessionId: string; status: string; startedAt: string }> }>('/api/sessions/active');
        this.activeSessions = (res.sessions ?? []).map((s) => ({
          id: s.sessionId,
          sessionId: s.sessionId,
          status: s.status,
          startedAt: s.startedAt,
        }));
      } catch {
        this.activeSessions = [];
      }
    }
  }

  render() {
    const t = useT(this.localeMode);
    return html`
      <!-- Auth Overlay -->
      ${this._renderAuthOverlay(t)}

      <!-- Pairing Modal -->
      <crowclaw-pairing-modal></crowclaw-pairing-modal>

      <!-- Mobile -->
      <div class="mobile-backdrop ${this.mobileOpen ? 'on' : ''}"
           @click=${() => { this.mobileOpen = false; }}></div>
      <button class="hamburger" aria-label="Toggle sidebar" @click=${() => { this.mobileOpen = !this.mobileOpen; }}>&#9776;</button>

      <a class="skip-to-content" href="#main-content">Skip to content</a>

      <!-- App Shell -->
      <div class="app ${this.sidebarCollapsed ? 'sidebar-collapsed' : ''}">
        <crowclaw-sidebar
          class="${this.mobileOpen ? 'mobile-open' : ''}"
          .currentView=${this.currentView === 'onboarding' ? 'chat' : this.currentView}
          .locale=${this.localeMode}
          .connectionStatus=${this.connectionStatus}
          .sessionCount=${this.sessionCount}
          .jobCount=${this.jobCount}
          .toolCount=${this.toolCount}
          .modelName=${this.modelName}
          @view-change=${(e: CustomEvent<ViewName>) => this._navigateTo(e.detail)}
        >
          <!-- Footer extras need shell state and APIs (presence, pairing,
               auth), so they are slotted in rather than owned by the sidebar. -->
          <div slot="footer-extras" class="sb-extras">
            <div class="sb-extras-row">
              <span class="ft-transport">${this.transportType}</span>
              <span class="ft-stat">${t('app.clientCount', { count: this.subscriberCount, plural: this.subscriberCount !== 1 ? 's' : '' })}</span>
            </div>

            <div class="sb-extras-row ft-clickable"
                 role="button"
                 tabindex="0"
                 aria-label=${t('app.toggleClients')}
                 @click=${this._togglePresence}
                 @keydown=${(e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') this._togglePresence(); }}>
              <span class="ft-stat">${this.presenceOpen ? t('app.hideSessions') : t('app.showSessions')}</span>
            </div>

            <div class="presence-panel ${this.presenceOpen ? 'on' : ''}">
              ${this.activeSessions.length === 0
                ? html`<div class="session-row"><span class="ft-stat">${t('app.noActiveSessions')}</span></div>`
                : this.activeSessions.map(s => html`
                  <div class="session-row">
                    <span class="session-id" title="${s.id}">${s.id}</span>
                    <span class="session-status">${s.status ?? 'active'}</span>
                  </div>
                `)}
            </div>

            ${this.instanceVersion || this.instanceRuntime
              ? html`
                <div class="sb-extras-row">
                  <span class="ft-stat">
                    ${this.instanceVersion ? `v${this.instanceVersion}` : ''}${this.instanceVersion && this.instanceRuntime ? ' / ' : ''}${this.instanceRuntime || ''}
                  </span>
                </div>`
              : nothing}

            ${this.authenticated
              ? html`
                <button class="ft-btn" aria-label=${t('app.pairDeviceAria')} @click=${this._openPairingModal}>
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <rect x="5" y="2" width="14" height="20" rx="2" ry="2"/>
                    <line x1="12" y1="18" x2="12.01" y2="18"/>
                  </svg>
                  ${t('app.pairDevice')}
                </button>
                <button class="ft-btn subtle" aria-label=${t('app.signOutAria')} @click=${this._logout}>
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>
                    <polyline points="16 17 21 12 16 7"/>
                    <line x1="21" y1="12" x2="9" y2="12"/>
                  </svg>
                  ${t('app.signOut')}
                </button>`
              : nothing}
          </div>
        </crowclaw-sidebar>

        <main class="mn" id="main-content" tabindex="-1">
          ${this.authenticated
            ? html`

                <header class="app-header" role="banner">
                  <div class="app-header-right">
                    <crowclaw-status-pill></crowclaw-status-pill>
                    <crowclaw-demo-badge .active=${this.demoMode}></crowclaw-demo-badge>
                    <crowclaw-persona-pill
                      @persona-switched=${(e: CustomEvent<{ name: string }>) => this._onPersonaSwitched(e)}
                    ></crowclaw-persona-pill>
                    <crowclaw-active-model-badge
                      .connectHref=${'#connect'}
                      @navigate-providers=${(e: CustomEvent<{ href: string }>) => this._onActiveModelClick(e)}
                    ></crowclaw-active-model-badge>

                    <select
                      class="header-select"
                      aria-label=${t('app.language')}
                      .value=${this.localeMode}
                      @change=${(e: Event) => this._setLocale((e.target as HTMLSelectElement).value as Locale)}
                    >
                      <option value="en">EN</option>
                      <option value="ko">KO</option>
                    </select>
                    <select
                      class="header-select"
                      aria-label=${t('app.theme')}
                      .value=${this.themeMode}
                      @change=${(e: Event) => this._setTheme((e.target as HTMLSelectElement).value as 'light' | 'dark' | 'system')}
                    >
                      <option value="system">${t('app.theme.system')}</option>
                      <option value="dark">${t('app.theme.dark')}</option>
                      <option value="light">${t('app.theme.light')}</option>
                    </select>

                    ${this._renderIdentityChip(t)}
                  </div>
                </header>

                <div class="banner-stack">
                  ${this.releaseOutdated && this.releaseLatest ? html`
                    <div class="banner warn" role="status" aria-live="polite">
                      <span class="banner-msg">${t('app.releaseAvailable', { latest: this.releaseLatest, current: this.instanceVersion || 'unknown' })}</span>
                      <a class="banner-btn" href="https://github.com/subinium/CrowClaw/releases" target="_blank" rel="noreferrer">${t('app.changelog')}</a>
                    </div>
                  ` : nothing}
                  ${this.transportFallback ? html`
                    <div class="banner warn" role="status" aria-live="polite">
                      <span class="banner-msg">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none"
                             stroke="currentColor" stroke-width="2" stroke-linecap="round"
                             stroke-linejoin="round" aria-hidden="true">
                          <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/>
                          <line x1="12" y1="9" x2="12" y2="13"/>
                          <line x1="12" y1="17" x2="12.01" y2="17"/>
                        </svg>
                        ${t('app.streamingUnavailable')}
                      </span>
                      <button class="banner-btn" @click=${this._reconnectTransport}
                              aria-label=${t('app.reconnectWsAria')}>${t('app.reconnectWs')}</button>
                    </div>
                  ` : nothing}
                  ${this.droppedFrames > 0 ? html`
                    <div class="banner info" role="status" aria-live="polite">
                      <span class="banner-msg">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none"
                             stroke="currentColor" stroke-width="2" stroke-linecap="round"
                             stroke-linejoin="round" aria-hidden="true">
                          <circle cx="12" cy="12" r="10"/>
                          <line x1="12" y1="8" x2="12" y2="12"/>
                          <line x1="12" y1="16" x2="12.01" y2="16"/>
                        </svg>
                        ${t('app.eventsDropped', { count: this.droppedFrames, plural: this.droppedFrames !== 1 ? 's' : '' })}
                      </span>
                    </div>
                  ` : nothing}
                </div>

                ${this.showOnboarding
                  ? html`
                      <div class="vw on">
                        <crowclaw-onboarding></crowclaw-onboarding>
                      </div>
                    `
                  : SHELL_VIEWS.map((v) => {
                      const active = this.currentView === v.name;
                      if (v.lazy && !active) return nothing;
                      return html`<div class="vw ${active ? 'on' : ''}">${v.render()}</div>`;
                    })}
              `
            : nothing}
        </main>
      </div>

      <!-- Mounted only while open; Esc is also handled globally. -->
      ${this.shortcutHelpOpen
        ? html`<crowclaw-shortcut-help
            @close=${this._shortcutHelpCloseHandler}
            @crowclaw:close-shortcut-help=${this._shortcutHelpCloseHandler}
          ></crowclaw-shortcut-help>`
        : nothing}
    `;
  }

  private async _logout() {
    // Close realtime channels first so nothing keeps streaming under the
    // revoked session, then let the server revoke it and clear the cookies.
    this._resetSessionState();
    await logout();
    await this._refreshAuthStatus();
    // The tokenless local operator (or a proxy identity) is still signed in.
    if (this.authStatus?.authenticated) {
      this.authenticated = true;
      this._initApp();
    }
    showToast(useT(this.localeMode)('auth.signedOut'), 'info');
  }

  private _navigateTo(view: ViewName) {
    this.currentView = view;
    this.mobileOpen = false;
    location.hash = view;
  }

  /**
   * The persona pill bubbles a `persona-switched` CustomEvent
   * after a successful `/api/persona/switch`. The shell reflects the new
   * value in the sidebar's modelName proxy (which is repurposed here as a
   * coarse "active persona" tag for the sidebar footer) and re-fetches
   * `/api/system/status` so any provider/persona-derived state stays
   * consistent. We swallow refresh errors so a transient network blip
   * doesn't undo a successful switch in the UI.
   */
  private async _onPersonaSwitched(e: CustomEvent<{ name: string }>): Promise<void> {
    const name = e.detail?.name;
    if (typeof name === 'string' && name) {
      this.modelName = name;
    }
    try {
      const status = await api<SystemStatus>('/api/system/status');
      this.systemStatus = status;
      this.demoMode = (status.provider ?? '').toLowerCase() === 'echo';
    } catch {
      // Non-fatal: pill / settings already reflect the switch via the
      // event broadcast, and the next status tick will reconcile.
    }
  }

  /**
   * Active-model badge click. The badge already mutates
   * `location.hash` via its anchor, but routing through `_navigateTo`
   * keeps the in-memory currentView in sync immediately (avoids a race
   * with the hashchange listener) and closes the mobile sidebar like
   * every other internal nav.
   */
  private _onActiveModelClick(e: CustomEvent<{ href: string }>): void {
    void e;
    this._navigateTo('connect');
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'crowclaw-app': CrowClawApp;
    'crowclaw-pairing-modal': CrowClawPairingModal;
  }
}
