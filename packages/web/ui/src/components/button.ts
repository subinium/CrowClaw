/**
 * `<crowclaw-button>`: the only button primitive. See docs/design-system.md.
 *
 * Variants: primary | secondary | ghost | danger
 * Sizes:    sm | md | lg
 *
 * Slots:
 *   - default: button label (single-line, ellipsis on overflow)
 *   - icon:    leading icon (typically `<crowclaw-icon>`)
 *
 * `loading=true` disables the click and shows a tiny spinner SVG; the icon
 * slot is hidden while loading so the spinner takes its place.
 *
 * Heights come from --control-sm/md/lg so buttons line up with inputs. The
 * `:focus-visible` ring is the shared --focus-ring. Filled variants use the
 * -strong color tokens, which keep white labels above 4.5:1.
 */

import { LitElement, html, css } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import { ifDefined } from 'lit/directives/if-defined.js';
import { baseStyles } from '../lib/shared-styles.js';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'lg';

@customElement('crowclaw-button')
export class CrowClawButton extends LitElement {
  /* host.focus() (e.g. from a dialog's initial-focus logic) lands on the
     inner <button>. */
  static shadowRootOptions = { ...LitElement.shadowRootOptions, delegatesFocus: true };

  static styles = [baseStyles, css`
    :host {
      display: inline-flex;
      font-family: var(--font-sans);
    }

    :host([disabled]),
    :host([loading]) {
      cursor: not-allowed;
    }

    button {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: var(--sp-2);
      width: 100%;
      border: 1px solid transparent;
      border-radius: var(--radius-sm);
      font-family: inherit;
      font-weight: var(--weight-medium);
      cursor: pointer;
      user-select: none;
      white-space: nowrap;
      transition:
        background var(--duration-fast) var(--ease-spring),
        border-color var(--duration-fast) var(--ease-spring),
        color var(--duration-fast) var(--ease-spring);
    }

    button:focus { outline: none; }
    button:focus-visible {
      outline: var(--focus-ring);
      outline-offset: var(--focus-ring-offset);
    }

    /* Sizes share the control-height scale with inputs and selects. */
    button.sm {
      height: var(--control-sm);
      padding: 0 var(--sp-2);
      font-size: var(--text-xs);
    }
    button.md {
      height: var(--control-md);
      padding: 0 var(--sp-3);
      font-size: var(--text-sm);
    }
    button.lg {
      height: var(--control-lg);
      padding: 0 var(--sp-4);
      font-size: var(--text-base);
    }

    /* Variants */
    button.primary {
      background: var(--accent-strong);
      border-color: var(--accent-strong);
      color: var(--on-accent);
    }
    button.primary:hover:not(:disabled) {
      background: var(--accent-strong-hover);
      border-color: var(--accent-strong-hover);
    }

    button.secondary {
      background: var(--surface-2);
      border-color: var(--border-strong);
      color: var(--text);
    }
    button.secondary:hover:not(:disabled) {
      background: var(--border);
      border-color: var(--control-border);
    }

    button.ghost {
      background: transparent;
      border-color: transparent;
      color: var(--text-muted);
    }
    button.ghost:hover:not(:disabled) {
      background: var(--tint-hover);
      color: var(--text);
    }

    button.danger {
      background: var(--error-strong);
      border-color: var(--error-strong);
      color: var(--on-error);
    }
    button.danger:hover:not(:disabled) {
      background: var(--error-strong-hover);
      border-color: var(--error-strong-hover);
    }

    /* Toggle buttons (aria-pressed) read as selected with the accent tint. */
    button.secondary[aria-pressed='true'],
    button.ghost[aria-pressed='true'] {
      background: var(--accent-soft);
      border-color: var(--accent-border);
      color: var(--accent);
    }

    button:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    /* Single-line label with ellipsis */
    .label {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    /* Icons placed in the default slot sit on the text's center line too. */
    ::slotted(crowclaw-icon) {
      vertical-align: middle;
    }

    /* Icon slot wrapper — hidden while loading */
    .icon-slot {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    button.is-loading .icon-slot {
      display: none;
    }

    /* Spinner */
    .spinner {
      display: inline-flex;
      width: 14px;
      height: 14px;
      flex-shrink: 0;
      animation: cc-btn-spin 0.8s linear infinite;
    }
    button.sm .spinner { width: 12px; height: 12px; }
    button.lg .spinner { width: 16px; height: 16px; }

    @keyframes cc-btn-spin {
      to { transform: rotate(360deg); }
    }

    @media (prefers-reduced-motion: reduce) {
      .spinner { animation-duration: 2s; }
      button { transition: none; }
    }
  `];

  @property({ type: String, reflect: true })
  variant: ButtonVariant = 'primary';

  @property({ type: String, reflect: true })
  size: ButtonSize = 'md';

  @property({ type: Boolean, reflect: true })
  loading = false;

  @property({ type: Boolean, reflect: true })
  disabled = false;

  @property({ type: String })
  type: 'button' | 'submit' | 'reset' = 'button';

  @property({ type: String, attribute: 'aria-label' })
  ariaLabelOverride: string | null = null;

  /** Toggle-button state, forwarded to the inner <button>. */
  @property({ type: String, attribute: 'aria-pressed' })
  ariaPressedOverride: 'true' | 'false' | null = null;

  render() {
    const isDisabled = this.disabled || this.loading;
    const cls = `${this.variant} ${this.size}${this.loading ? ' is-loading' : ''}`;
    return html`
      <button
        class=${cls}
        type=${this.type}
        ?disabled=${isDisabled}
        aria-busy=${this.loading ? 'true' : 'false'}
        aria-label=${ifDefined(this.ariaLabelOverride ?? undefined)}
        aria-pressed=${ifDefined(this.ariaPressedOverride ?? undefined)}
        @click=${this._onClick}
      >
        ${this.loading
          ? html`
              <span class="spinner" aria-hidden="true">
                <svg viewBox="0 0 16 16" fill="none" width="100%" height="100%">
                  <circle
                    cx="8"
                    cy="8"
                    r="6"
                    stroke="currentColor"
                    stroke-width="1.5"
                    stroke-linecap="round"
                    stroke-dasharray="28"
                    stroke-dashoffset="20"
                    opacity="0.85"
                  ></circle>
                </svg>
              </span>
            `
          : null}
        <span class="icon-slot"><slot name="icon"></slot></span>
        <span class="label"><slot></slot></span>
      </button>
    `;
  }

  private _onClick = (e: MouseEvent) => {
    if (this.disabled || this.loading) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
  };
}

declare global {
  interface HTMLElementTagNameMap {
    'crowclaw-button': CrowClawButton;
  }
}
