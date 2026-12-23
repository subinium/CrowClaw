import { LitElement, html, css, nothing, svg, type SVGTemplateResult } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import { baseStyles } from '../lib/shared-styles.js';
import { useT, type Locale, type TranslationKey } from '../lib/i18n.js';

const ICONS = {
  chat: svg`<path d="M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8v.5z" />`,
  connect: svg`<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" /><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />`,
  automate: svg`<polygon points="5 3 19 12 5 21 5 3" />`,
  harness: svg`<rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" />`,
  settings: svg`<circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />`,
} satisfies Record<string, SVGTemplateResult>;

export interface NavItem {
  /** Hash route, also the `view-change` event detail. */
  view: string;
  labelKey: TranslationKey;
  icon: SVGTemplateResult;
  /** Which counter property feeds the badge, if any. */
  badge?: 'sessionCount' | 'jobCount';
}

/**
 * Primary navigation, in order. Adding a surface is one entry here plus one
 * in SHELL_VIEWS (app.ts). Hidden routes such as #design are not listed.
 */
export const NAV_ITEMS: readonly NavItem[] = [
  { view: 'chat', labelKey: 'nav.chat', icon: ICONS.chat, badge: 'sessionCount' },
  { view: 'connect', labelKey: 'nav.connect', icon: ICONS.connect },
  { view: 'automate', labelKey: 'nav.automate', icon: ICONS.automate, badge: 'jobCount' },
  { view: 'harness', labelKey: 'nav.harness', icon: ICONS.harness },
  { view: 'settings', labelKey: 'nav.settings', icon: ICONS.settings },
];

@customElement('crowclaw-sidebar')
export class CrowClawSidebar extends LitElement {
  static styles = [baseStyles, css`
    :host {
      display: flex;
      flex-direction: column;
      width: 220px;
      background: var(--surface-1);
      border-right: 1px solid var(--border);
      flex-shrink: 0;
      height: 100%;
      font-family: var(--font-sans);
      user-select: none;
    }

    /* ---- Logo ---- */
    .logo {
      display: flex;
      align-items: center;
      gap: var(--sp-2);
      padding: var(--sp-4);
      font-weight: var(--weight-bold);
      font-size: var(--text-lg);
      letter-spacing: -0.02em;
      color: var(--text);
    }

    .logo svg {
      width: 28px;
      height: 28px;
      flex-shrink: 0;
    }
    .logo-bg { fill: var(--accent); }
    .logo-fg { fill: var(--on-accent); }

    /* ---- Navigation ---- */
    .nav {
      flex: 1;
      padding: 0 var(--sp-2);
      display: flex;
      flex-direction: column;
      gap: var(--sp-0-5);
    }

    .nav-item {
      display: flex;
      align-items: center;
      gap: var(--sp-2);
      padding: var(--sp-2) var(--sp-3);
      font-size: var(--text-sm);
      color: var(--text-muted);
      text-decoration: none;
      cursor: pointer;
      transition:
        color var(--duration-fast) var(--ease-standard),
        background var(--duration-fast) var(--ease-standard);
      border-radius: var(--radius-sm);
      border-left: 3px solid transparent;
      position: relative;
    }

    .nav-item:hover {
      color: var(--text);
      background: var(--tint-hover);
    }

    .nav-item:focus-visible {
      outline: var(--focus-ring);
      outline-offset: calc(var(--focus-ring-offset) * -1);
    }

    .nav-item.active {
      color: var(--text);
      background: var(--accent-soft);
      border-left-color: var(--accent);
    }

    .nav-item.active:hover {
      background: var(--accent-soft);
    }

    .nav-item svg {
      width: 16px;
      height: 16px;
      flex-shrink: 0;
      fill: none;
      stroke: currentColor;
      stroke-width: 2;
    }

    .nav-label {
      flex: 1;
    }

    /* ---- Badge ---- */
    .badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 18px;
      height: 18px;
      padding: 0 var(--sp-1-5);
      border-radius: var(--radius-pill);
      font-size: var(--text-2xs);
      font-weight: var(--weight-semibold);
      font-family: var(--font-mono);
      background: var(--surface-2);
      color: var(--text-muted);
      line-height: 1;
    }

    .nav-item.active .badge {
      background: var(--accent-border);
      color: var(--accent-hover);
    }

    /* ---- Footer ---- */
    .footer {
      padding: var(--sp-3) var(--sp-4);
      border-top: 1px solid var(--border);
      font-size: var(--text-xs);
      color: var(--text-muted);
      display: flex;
      flex-direction: column;
      gap: var(--sp-1);
    }

    .footer-row {
      display: flex;
      align-items: center;
      gap: var(--sp-1-5);
    }

    .led {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--text-muted);
      flex-shrink: 0;
    }

    .led.ok {
      background: var(--success);
    }

    .led.er {
      background: var(--error);
    }

    .footer-meta {
      font-family: var(--font-mono);
      color: var(--text-muted);
      font-size: var(--text-2xs);
      letter-spacing: 0.2px;
    }
  `];

  /** Active route; may be a hidden one (e.g. design) that matches no item. */
  @property({ type: String, reflect: true, attribute: 'current-view' })
  currentView = 'chat';

  @property({ type: String })
  locale: Locale = 'en';

  @property({ type: String, reflect: true, attribute: 'connection-status' })
  connectionStatus: 'connecting' | 'connected' | 'error' = 'connecting';

  @property({ type: Number, attribute: 'session-count' })
  sessionCount = 0;

  @property({ type: Number, attribute: 'job-count' })
  jobCount = 0;

  @property({ type: Number, attribute: 'tool-count' })
  toolCount = 0;

  @property({ type: String, attribute: 'model-name' })
  modelName = '';

  render() {
    return html`
      <div class="logo">
        ${this._logoIcon}
        <span>CrowClaw</span>
      </div>

      <nav class="nav" aria-label="Primary">
        ${NAV_ITEMS.map((item) => this._renderNavItem(item))}
      </nav>

      <div class="footer">
        <div class="footer-row">
          <div class="led ${this._ledClass}"></div>
          <span>${this._statusLabel(useT(this.locale))}</span>
        </div>
        ${this.toolCount > 0 || this.modelName
          ? html`
              <div class="footer-meta">
                ${this.toolCount > 0 ? html`${this.toolCount} tools` : nothing}${this.toolCount > 0 && this.modelName ? html` / ` : nothing}${this.modelName ? html`${this.modelName}` : nothing}
              </div>
            `
          : nothing}
        <!-- Shell-owned extras (transport, presence, pairing, sign-out). -->
        <slot name="footer-extras"></slot>
      </div>
    `;
  }

  private _renderNavItem(item: NavItem) {
    const isActive = this.currentView === item.view;
    const badge = item.badge ? this[item.badge] : 0;
    return html`
      <a
        class="nav-item ${isActive ? 'active' : ''}"
        href="#${item.view}"
        aria-current=${isActive ? 'page' : 'false'}
        @click=${(e: MouseEvent) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
          e.preventDefault();
          this._onNav(item.view);
        }}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">${item.icon}</svg>
        <span class="nav-label">${useT(this.locale)(item.labelKey)}</span>
        ${badge > 0 ? html`<span class="badge">${badge}</span>` : nothing}
      </a>
    `;
  }

  private _onNav(view: string) {
    this.currentView = view;
    this.dispatchEvent(
      new CustomEvent('view-change', {
        detail: view,
        bubbles: true,
        composed: true,
      }),
    );
  }

  private get _ledClass(): string {
    switch (this.connectionStatus) {
      case 'connected':
        return 'ok';
      case 'error':
        return 'er';
      default:
        return '';
    }
  }

  private _statusLabel(t: ReturnType<typeof useT>): string {
    switch (this.connectionStatus) {
      case 'connected':
        return t('nav.status.connected');
      case 'error':
        return t('nav.status.error');
      default:
        return t('nav.status.connecting');
    }
  }

  private get _logoIcon() {
    return html`<svg viewBox="0 0 28 28" fill="none">
      <rect class="logo-bg" width="28" height="28" rx="6" />
      <path
        d="M8 10.5C8 9.67 8.67 9 9.5 9h9c.83 0 1.5.67 1.5 1.5v5c0 .83-.67 1.5-1.5 1.5H16l-3 2.5V17H9.5C8.67 17 8 16.33 8 15.5v-5z"
        class="logo-fg"
      />
    </svg>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'crowclaw-sidebar': CrowClawSidebar;
  }
}
