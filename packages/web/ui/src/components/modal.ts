import { LitElement, html, css } from 'lit';
import { customElement, property } from 'lit/decorators.js';

export type ModalSize = 'sm' | 'md' | 'lg';

const sizeMap: Record<ModalSize, string> = {
  sm: '400px',
  md: '560px',
  lg: '720px',
};

@customElement('crowclaw-modal')
export class CrowClawModal extends LitElement {
  static styles = css`
    :host {
      display: contents;
    }

    /* v0.8.4 #245: dropped the legacy glass blur per the visual-reset
       (no glass surfaces). The bg-overlay token now carries the contrast
       on its own. */
    .overlay {
      position: fixed;
      inset: 0;
      z-index: var(--z-modal);
      display: flex;
      align-items: center;
      justify-content: center;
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
      width: 90%;
      background: var(--surface-1);
      border: 1px solid var(--border);
      border-radius: var(--radius-lg);
      box-shadow: var(--shadow-lg);
      display: flex;
      flex-direction: column;
      max-height: 85vh;
      transform: translateY(12px);
      opacity: 0;
      transition:
        transform var(--duration-slow) var(--ease-spring),
        opacity var(--duration-normal) var(--ease-spring);
    }

    .overlay.open .box {
      transform: translateY(0);
      opacity: 1;
    }

    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: var(--sp-5) var(--sp-6);
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
    }

    .header-title {
      font-size: var(--text-lg);
      font-weight: var(--weight-semibold);
      color: var(--text);
      line-height: 1.2;
    }

    .close-btn {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 28px;
      height: 28px;
      border: none;
      background: transparent;
      color: var(--text-muted);
      font-size: var(--text-lg);
      cursor: pointer;
      border-radius: var(--radius-sm);
      transition: all var(--duration-fast) var(--ease-spring);
      line-height: 1;
    }

    .close-btn:hover {
      color: var(--text);
      background: var(--surface-1);
    }

    .body {
      flex: 1;
      overflow-y: auto;
      padding: var(--sp-6);
    }

    .footer {
      border-top: 1px solid var(--border);
      padding: var(--sp-4) var(--sp-6);
      flex-shrink: 0;
    }

    .footer:empty {
      display: none;
    }

    /* Scrollbar inside modal body */
    .body::-webkit-scrollbar {
      width: 5px;
    }
    .body::-webkit-scrollbar-track {
      background: transparent;
    }
    .body::-webkit-scrollbar-thumb {
      background: var(--tint-strong);
      border-radius: var(--radius-sm);
    }
    .body::-webkit-scrollbar-thumb:hover {
      background: var(--tint-strong);
    }
  `;

  @property({ type: Boolean, reflect: true })
  open = false;

  @property({ type: String })
  title = '';

  @property({ type: String })
  size: ModalSize = 'md';

  render() {
    const maxWidth = sizeMap[this.size] ?? sizeMap.md;

    return html`
      <div
        class="overlay ${this.open ? 'open' : ''}"
        @click=${this._onBackdropClick}
      >
        <div
          class="box"
          style="max-width: ${maxWidth}"
          @click=${(e: Event) => e.stopPropagation()}
        >
          <div class="header">
            <span class="header-title">${this.title}</span>
            <button
              class="close-btn"
              @click=${this._emitClose}
              aria-label="Close"
            >&#215;</button>
          </div>
          <div class="body">
            <slot></slot>
          </div>
          <div class="footer">
            <slot name="footer"></slot>
          </div>
        </div>
      </div>
    `;
  }

  private _onBackdropClick() {
    this._emitClose();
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
