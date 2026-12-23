import { LitElement, html, css, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { baseStyles } from '../lib/shared-styles.js';

export interface StepEntry {
  tool: string;
  status: 'running' | 'done' | 'error';
  elapsed?: number;
  result?: string;
}

@customElement('crowclaw-step-feed')
export class CrowClawStepFeed extends LitElement {
  static styles = [baseStyles, css`
    :host {
      display: block;
      font-family: var(--font-sans);
    }

    .feed {
      display: flex;
      flex-direction: column;
      gap: var(--sp-1);
    }

    /* --- Step row --- */
    .step {
      background: var(--surface-1);
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      transition: background var(--duration-fast) var(--ease-spring);
    }

    .step:hover {
      background: var(--surface-2);
    }

    .step-header {
      display: flex;
      align-items: center;
      gap: var(--sp-2);
      padding: var(--sp-2) var(--sp-3);
      cursor: pointer;
      user-select: none;
    }

    /* --- Status indicators --- */
    .indicator {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      flex-shrink: 0;
    }

    .indicator.running {
      background: var(--accent);
      animation: pulse 1.4s ease-in-out infinite;
    }

    .indicator.done {
      background: var(--success);
    }

    .indicator.error {
      background: var(--error);
    }

    @keyframes pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.4; transform: scale(0.75); }
    }

    /* --- Tool name --- */
    .tool-name {
      font-size: var(--text-sm);
      font-family: var(--font-mono);
      color: var(--text);
      font-weight: var(--weight-medium);
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    /* --- Status label --- */
    .status-label {
      font-size: var(--text-xs);
      font-weight: var(--weight-medium);
      text-transform: uppercase;
      letter-spacing: 0.4px;
    }

    .status-label.running { color: var(--accent); }
    .status-label.done { color: var(--success); }
    .status-label.error { color: var(--error); }

    /* --- Elapsed time --- */
    .elapsed {
      font-size: var(--text-xs);
      font-family: var(--font-mono);
      color: var(--text-muted);
      flex-shrink: 0;
    }

    /* --- Expand chevron --- */
    .chevron {
      width: 14px;
      height: 14px;
      color: var(--text-muted);
      transition: transform var(--duration-fast) var(--ease-spring);
      flex-shrink: 0;
    }

    .chevron.open {
      transform: rotate(90deg);
    }

    /* --- Result panel --- */
    .result {
      display: none;
      padding: 0 var(--sp-3) var(--sp-3);
    }

    .result.open {
      display: block;
    }

    .result-content {
      background: var(--surface-1);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: var(--sp-2) var(--sp-3);
      font-size: var(--text-xs);
      font-family: var(--font-mono);
      color: var(--text-muted);
      line-height: 1.5;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 200px;
      overflow-y: auto;
    }

    /* --- Running row highlight --- */
    .step.running {
      border-color: var(--accent-border);
    }
  `];

  @property({ type: Array }) steps: StepEntry[] = [];

  @state() private _expandedSet: Set<number> = new Set();

  render() {
    return html`
      <div class="feed">
        ${this.steps.map((step, i) => this._renderStep(step, i))}
      </div>
    `;
  }

  private _renderStep(step: StepEntry, index: number) {
    const expanded = this._expandedSet.has(index);
    const hasResult = step.result != null && step.result !== '';

    return html`
      <div class="step ${step.status === 'running' ? 'running' : ''}">
        <div class="step-header" @click=${() => this._toggleExpand(index, hasResult)}>
          <div class="indicator ${step.status}"></div>
          <span class="tool-name">${step.tool}</span>
          <span class="status-label ${step.status}">${step.status}</span>
          ${step.elapsed != null
            ? html`<span class="elapsed">${step.elapsed}ms</span>`
            : nothing}
          ${hasResult
            ? html`
                <svg class="chevron ${expanded ? 'open' : ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <polyline points="9 18 15 12 9 6"></polyline>
                </svg>
              `
            : nothing}
        </div>
        ${hasResult
          ? html`
              <div class="result ${expanded ? 'open' : ''}">
                <div class="result-content">${step.result}</div>
              </div>
            `
          : nothing}
      </div>
    `;
  }

  private _toggleExpand(index: number, hasResult: boolean) {
    if (!hasResult) return;
    const next = new Set(this._expandedSet);
    if (next.has(index)) {
      next.delete(index);
    } else {
      next.add(index);
    }
    this._expandedSet = next;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'crowclaw-step-feed': CrowClawStepFeed;
  }
}
