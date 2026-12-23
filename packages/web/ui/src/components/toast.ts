import { LitElement, html, css } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { baseStyles } from '../lib/shared-styles.js';

export type ToastType = 'success' | 'error' | 'info';

interface ToastItem {
  id: number;
  message: string;
  type: ToastType;
  dismissing: boolean;
}

let nextId = 0;

/** Singleton reference so showToast() can reach the container */
let containerInstance: CrowClawToast | null = null;

@customElement('crowclaw-toast')
export class CrowClawToast extends LitElement {
  static styles = [baseStyles, css`
    :host {
      position: fixed;
      top: var(--sp-5);
      right: var(--sp-5);
      z-index: var(--z-toast);
      display: flex;
      flex-direction: column;
      gap: var(--sp-2);
      pointer-events: none;
    }

    .toast {
      display: flex;
      align-items: center;
      gap: var(--sp-3);
      min-width: 260px;
      max-width: 380px;
      padding: var(--sp-3) var(--sp-4);
      background: var(--surface-1);
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      box-shadow: var(--shadow-lg);
      font-size: var(--text-sm);
      font-family: var(--font-sans);
      color: var(--text);
      pointer-events: auto;
      transform: translateX(0);
      opacity: 1;
      animation: slideIn var(--duration-slow) var(--ease-spring) both;
    }

    .toast.dismissing {
      animation: fadeOut var(--duration-normal) ease-out forwards;
    }

    .indicator {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      flex-shrink: 0;
    }

    .toast.success .indicator {
      background: var(--success);
      box-shadow: 0 0 6px var(--success-border);
    }
    .toast.success {
      border-color: var(--success-border);
    }

    .toast.error .indicator {
      background: var(--error);
      box-shadow: 0 0 6px var(--error-border);
    }
    .toast.error {
      border-color: var(--error-border);
    }

    .toast.info .indicator {
      background: var(--info);
      box-shadow: 0 0 6px var(--info-border);
    }
    .toast.info {
      border-color: var(--info-border);
    }

    .message {
      flex: 1;
      line-height: 1.4;
    }

    .dismiss-btn {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 20px;
      height: 20px;
      border: none;
      background: transparent;
      color: var(--text-muted);
      font-size: var(--text-base);
      cursor: pointer;
      border-radius: var(--radius-sm);
      flex-shrink: 0;
      transition: color var(--duration-fast) ease;
      line-height: 1;
    }

    .dismiss-btn:hover {
      color: var(--text);
    }

    @keyframes slideIn {
      from {
        transform: translateX(100%);
        opacity: 0;
      }
      to {
        transform: translateX(0);
        opacity: 1;
      }
    }

    @keyframes fadeOut {
      from {
        transform: translateX(0);
        opacity: 1;
      }
      to {
        transform: translateX(40px);
        opacity: 0;
      }
    }
  `];

  @state()
  private _toasts: ToastItem[] = [];

  connectedCallback() {
    super.connectedCallback();
    this.setAttribute('role', 'region');
    this.setAttribute('aria-label', 'Notifications');
    containerInstance = this;
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    if (containerInstance === this) {
      containerInstance = null;
    }
  }

  render() {
    return html`
      ${this._toasts.map(
        (t) => html`
          <div
            class="toast ${t.type} ${t.dismissing ? 'dismissing' : ''}"
            role=${t.type === 'error' ? 'alert' : 'status'}
            aria-live=${t.type === 'error' ? 'assertive' : 'polite'}
            aria-atomic="true"
          >
            <span class="indicator" aria-hidden="true"></span>
            <span class="message">${t.message}</span>
            <button
              class="dismiss-btn"
              @click=${() => this._dismiss(t.id)}
              aria-label="Dismiss"
            >&#215;</button>
          </div>
        `,
      )}
    `;
  }

  /**
   * Add a toast to the stack. Called by showToast() or directly.
   */
  add(message: string, type: ToastType = 'info') {
    const id = nextId++;
    this._toasts = [...this._toasts, { id, message, type, dismissing: false }];

    // Auto-dismiss after 3 seconds
    setTimeout(() => this._dismiss(id), 3000);
  }

  private _dismiss(id: number) {
    // Mark as dismissing to trigger fade-out animation
    this._toasts = this._toasts.map((t) =>
      t.id === id ? { ...t, dismissing: true } : t,
    );

    // Remove from DOM after animation completes
    setTimeout(() => {
      this._toasts = this._toasts.filter((t) => t.id !== id);
    }, 200);
  }
}

/**
 * Show a toast notification.
 * Requires a <crowclaw-toast> element to exist in the DOM.
 * If none exists, one is created and appended to document.body.
 */
export const showToast = (
  message: string,
  type: ToastType = 'info',
): void => {
  if (!containerInstance) {
    const el = document.createElement('crowclaw-toast');
    document.body.appendChild(el);
    // connectedCallback will set containerInstance synchronously
  }
  containerInstance!.add(message, type);
};

declare global {
  interface HTMLElementTagNameMap {
    'crowclaw-toast': CrowClawToast;
  }
}
