/**
 * `<crowclaw-modal>`: the dialog primitive. Every overlay dialog in the
 * dashboard should render through this so focus, Escape and the backdrop
 * behave the same everywhere.
 *
 * - `open`: show/hide. Parents may also mount it with `?open=${true}`.
 * - `title`: heading text, wired to `aria-labelledby`.
 * - `size`: sm (400px) | md (560px) | lg (720px).
 * - slots: default (body), `footer` (actions, right-aligned).
 * - emits `close` (bubbles, composed) on Escape, backdrop click or the
 *   close button; the parent decides whether to actually close.
 *
 * On open, focus moves into the dialog and is kept there; on close it
 * returns to the element that had it before.
 */
import { LitElement, html, css } from 'lit';
import { customElement, property, query, state } from 'lit/decorators.js';
import { baseStyles } from '../lib/shared-styles.js';

export type ModalSize = 'sm' | 'md' | 'lg';

let modalSeq = 0;

/** Active element, descending through open shadow roots. */
function deepActiveElement(): HTMLElement | null {
  let el = document.activeElement as HTMLElement | null;
  while (el?.shadowRoot?.activeElement) {
    el = el.shadowRoot.activeElement as HTMLElement;
  }
  return el;
}

@customElement('crowclaw-modal')
export class CrowClawModal extends LitElement {
  static styles = [baseStyles, css`
    :host {
      display: contents;
    }

    .overlay {
      position: fixed;
      inset: 0;
      z-index: var(--z-modal);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: var(--sp-4);
      background: var(--backdrop);
      opacity: 0;
      pointer-events: none;
      transition: opacity var(--duration-normal) var(--ease-spring);
    }

    .overlay.open {
      opacity: 1;
      pointer-events: auto;
    }

    .box {
      width: 100%;
      max-width: 560px;
      background: var(--surface-1);
      border: 1px solid var(--border);
      border-radius: var(--radius-lg);
      box-shadow: var(--shadow-lg);
      display: flex;
      flex-direction: column;
      max-height: 85vh;
      transform: translateY(var(--sp-3));
      opacity: 0;
      transition:
        transform var(--duration-slow) var(--ease-spring),
        opacity var(--duration-normal) var(--ease-spring);
    }
    .box.sm { max-width: 400px; }
    .box.lg { max-width: 720px; }

    .overlay.open .box {
      transform: translateY(0);
      opacity: 1;
    }

    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--sp-3);
      padding: var(--sp-4) var(--sp-5);
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
    }

    .header-title {
      margin: 0;
      font-size: var(--text-lg);
      font-weight: var(--weight-semibold);
      color: var(--text);
      line-height: var(--leading-tight);
    }

    .close-btn {
      display: flex;
      align-items: center;
      justify-content: center;
      width: var(--control-md);
      height: var(--control-md);
      flex-shrink: 0;
      border: none;
      background: transparent;
      color: var(--text-muted);
      font-size: var(--text-lg);
      line-height: var(--leading-none);
      cursor: pointer;
      border-radius: var(--radius-sm);
      transition:
        color var(--duration-fast) var(--ease-standard),
        background var(--duration-fast) var(--ease-standard);
    }

    .close-btn:hover {
      color: var(--text);
      background: var(--tint-hover);
    }

    .body {
      flex: 1;
      overflow-y: auto;
      padding: var(--sp-5);
    }

    .footer {
      display: flex;
      justify-content: flex-end;
      gap: var(--sp-2);
      border-top: 1px solid var(--border);
      padding: var(--sp-3) var(--sp-5);
      flex-shrink: 0;
    }

    .footer[hidden] {
      display: none;
    }
  `];

  @property({ type: Boolean, reflect: true })
  open = false;

  @property({ type: String })
  title = '';

  @property({ type: String })
  size: ModalSize = 'md';

  @state() private _hasFooter = false;

  @query('.close-btn') private _closeBtn!: HTMLButtonElement | null;

  private readonly _titleId = `cc-modal-title-${++modalSeq}`;
  private _returnFocus: HTMLElement | null = null;

  render() {
    return html`
      <div
        class="overlay ${this.open ? 'open' : ''}"
        @click=${this._emitClose}
      >
        <div
          class="box ${this.size}"
          role="dialog"
          aria-modal="true"
          aria-labelledby=${this._titleId}
          @click=${(e: Event) => e.stopPropagation()}
        >
          <div class="header">
            <h2 class="header-title" id=${this._titleId}>${this.title}</h2>
            <button
              type="button"
              class="close-btn"
              @click=${this._emitClose}
              aria-label="Close"
            >&#215;</button>
          </div>
          <div class="body">
            <slot></slot>
          </div>
          <div class="footer" ?hidden=${!this._hasFooter}>
            <slot name="footer" @slotchange=${this._onFooterSlotChange}></slot>
          </div>
        </div>
      </div>
    `;
  }

  protected updated(changed: Map<string, unknown>): void {
    if (!changed.has('open')) return;
    if (this.open) {
      this._returnFocus = deepActiveElement();
      document.addEventListener('keydown', this._onKeydown, true);
      document.addEventListener('focusin', this._onFocusIn);
      // Let slotted content render before choosing a focus target.
      requestAnimationFrame(() => this._focusFirst());
    } else if (changed.get('open') === true) {
      this._teardown();
    }
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    if (this.open) this._teardown();
  }

  private _teardown() {
    document.removeEventListener('keydown', this._onKeydown, true);
    document.removeEventListener('focusin', this._onFocusIn);
    const target = this._returnFocus;
    this._returnFocus = null;
    if (target?.isConnected) target.focus();
  }

  private _focusFirst() {
    if (!this.open) return;
    const selector =
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), ' +
      'textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), crowclaw-button:not([disabled])';
    const first = this.querySelector<HTMLElement>(selector);
    (first ?? this._closeBtn)?.focus();
  }

  private _onKeydown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || !this.open) return;
    e.stopPropagation();
    this._emitClose();
  };

  /** Keep focus inside while open: anything outside snaps back. */
  private _onFocusIn = (e: FocusEvent) => {
    if (!this.open) return;
    if (!e.composedPath().includes(this)) this._focusFirst();
  };

  private _onFooterSlotChange(e: Event) {
    const slot = e.target as HTMLSlotElement;
    this._hasFooter = slot.assignedNodes({ flatten: true }).length > 0;
  }

  private _emitClose() {
    this.dispatchEvent(
      new CustomEvent('close', { bubbles: true, composed: true }),
    );
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'crowclaw-modal': CrowClawModal;
  }
}
