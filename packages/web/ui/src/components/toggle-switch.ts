import { LitElement, html, css } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import { ifDefined } from 'lit/directives/if-defined.js';
import { baseStyles } from '../lib/shared-styles.js';

@customElement('crowclaw-toggle')
export class CrowClawToggle extends LitElement {
  static styles = [baseStyles, css`
    :host {
      display: inline-flex;
      align-items: center;
      gap: var(--sp-2);
    }

    :host([disabled]) {
      opacity: 0.4;
      pointer-events: none;
    }

    .track {
      position: relative;
      width: 36px;
      height: 20px;
      border-radius: var(--radius-pill);
      background: var(--control-border);
      cursor: pointer;
      transition: background var(--duration-normal) var(--ease-spring);
      flex-shrink: 0;
    }

    .track[aria-checked='true'] {
      background: var(--accent-strong);
    }

    .thumb {
      position: absolute;
      top: 2px;
      left: 2px;
      width: 16px;
      height: 16px;
      border-radius: 50%;
      background: var(--on-accent);
      transition: transform var(--duration-normal) var(--ease-spring);
      box-shadow: var(--shadow-sm);
    }

    .track[aria-checked='true'] .thumb {
      transform: translateX(16px);
    }

    .label {
      font-size: var(--text-sm);
      color: var(--text);
      font-family: var(--font-sans);
      user-select: none;
      cursor: pointer;
    }
  `];

  @property({ type: Boolean, reflect: true }) checked = false;
  @property({ type: Boolean, reflect: true }) disabled = false;
  @property({ type: String }) label = '';
  /** Accessible name when no visible `label` is rendered (e.g. in a table row). */
  @property({ type: String, attribute: 'aria-label' }) accessibleLabel: string | null = null;

  render() {
    return html`
      <div
        class="track"
        role="switch"
        aria-label=${ifDefined(this.label || this.accessibleLabel || undefined)}
        aria-checked=${this.checked}
        aria-disabled=${this.disabled}
        tabindex=${this.disabled ? -1 : 0}
        @click=${this._toggle}
        @keydown=${this._onKeydown}
      >
        <div class="thumb"></div>
      </div>
      ${this.label
        ? html`<span class="label" @click=${this._toggle}>${this.label}</span>`
        : ''}
    `;
  }

  private _toggle() {
    if (this.disabled) return;
    this.checked = !this.checked;
    this.dispatchEvent(
      new CustomEvent('change', {
        detail: this.checked,
        bubbles: true,
        composed: true,
      }),
    );
  }

  private _onKeydown(e: KeyboardEvent) {
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      this._toggle();
    }
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'crowclaw-toggle': CrowClawToggle;
  }
}
