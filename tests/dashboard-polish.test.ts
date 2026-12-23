import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { DASHBOARD_HTML } from '../packages/web/src/index.js';

const STYLES_CSS = readFileSync(path.resolve(__dirname, '../packages/web/ui/src/styles.css'), 'utf-8');

describe('Dashboard UX Polish', () => {
  describe('CSS Variables', () => {
    // v0.10.0: the compat aliases (--bg-primary, --text-primary, --warning,
    // --radius, ...) were migrated and deleted; assert the canonical set in
    // source so the check does not depend on a rebuilt bundle.
    it('defines the canonical design tokens', () => {
      for (const token of [
        '--bg', '--surface-1', '--surface-2', '--border', '--text', '--text-muted',
        '--accent', '--accent-hover', '--success', '--warn', '--error', '--info',
        '--font-mono', '--font-sans', '--radius-sm', '--focus-ring',
      ]) {
        expect(STYLES_CSS).toContain(`${token}:`);
      }
    });

    it('no longer ships the removed compat aliases', () => {
      for (const alias of ['--bg-primary', '--bg-secondary', '--bg-card', '--text-primary', '--text-secondary', '--warning:']) {
        expect(STYLES_CSS).not.toContain(alias);
      }
    });

    it('uses var() references for CSS custom properties', () => {
      // Lit components reference CSS custom properties via var()
      expect(DASHBOARD_HTML).toContain('var(--accent)');
      expect(DASHBOARD_HTML).toContain('var(--error)');
      expect(DASHBOARD_HTML).toContain('var(--success)');
    });

    it('does not ship legacy glass reset tokens in the generated dashboard', () => {
      expect(DASHBOARD_HTML).not.toContain('--glass-bg');
      expect(DASHBOARD_HTML).not.toContain('--glass-border');
    });

    it('does not define legacy glass reset tokens in the global stylesheet', () => {
      const rootStyle = DASHBOARD_HTML.match(/:root\{[^}]+\}/)?.[0] ?? '';
      expect(rootStyle).not.toContain('--glass-bg');
      expect(rootStyle).not.toContain('--glass-border');
    });

    it('keeps owned dashboard sources off legacy glass tokens', async () => {
      const { readFile } = await import('node:fs/promises');
      const ownedSources = await Promise.all([
        readFile('packages/web/ui/src/styles.css', 'utf8'),
        readFile('packages/web/ui/src/app.ts', 'utf8'),
        readFile('packages/web/ui/src/views/chat-view.ts', 'utf8'),
        readFile('packages/web/ui/src/views/connect-view.ts', 'utf8'),
        readFile('packages/web/ui/src/components/toast.ts', 'utf8'),
      ]);

      for (const src of ownedSources) {
        expect(src).not.toContain('glass-bg');
        expect(src).not.toContain('glass-border');
      }
    });
  });

  describe('Markdown Performance', () => {
    it('does not eagerly load highlight.js from the dashboard shell', () => {
      expect(DASHBOARD_HTML).not.toContain('cdnjs.cloudflare.com/ajax/libs/highlight.js');
    });
  });

  describe('Chat Rendering Performance', () => {
    it('renders chat history through a bounded incremental message window', async () => {
      const { readFile } = await import('node:fs/promises');
      const chatView = await readFile('packages/web/ui/src/views/chat-view.ts', 'utf8');

      expect(chatView).toContain('INITIAL_MESSAGE_RENDER_LIMIT');
      expect(chatView).toContain('MESSAGE_RENDER_INCREMENT');
      expect(chatView).toContain('_visibleMessages');
      expect(chatView).toContain('Show earlier messages');
      expect(chatView).not.toContain('this.messages.map((m, i) => this._renderMessage(m, i))');
    });
  });

  describe('Session Management', () => {
    it('contains session list UI with CSS classes', () => {
      expect(DASHBOARD_HTML).toContain('sess-list');
      expect(DASHBOARD_HTML).toContain('sess-item');
    });

    it('contains session item UI with title, meta, and actions', () => {
      expect(DASHBOARD_HTML).toContain('sess-item');
      expect(DASHBOARD_HTML).toContain('sess-title');
      expect(DASHBOARD_HTML).toContain('sess-meta');
      expect(DASHBOARD_HTML).toContain('sess-actions');
    });

    it('references sessions API endpoint', () => {
      expect(DASHBOARD_HTML).toContain('/api/sessions/');
    });

    it('has context usage elements', () => {
      expect(DASHBOARD_HTML).toContain('sess-ctx');
      expect(DASHBOARD_HTML).toContain('contextPct');
    });
  });

  describe('Memory Browser', () => {
    it('contains Memory Browser label', () => {
      expect(DASHBOARD_HTML).toContain('Memory Browser');
    });

    it('uses loadMemories function', () => {
      expect(DASHBOARD_HTML).toContain('loadMemories');
    });
  });

  describe('Job Creation', () => {
    it('contains schedule type options', () => {
      expect(DASHBOARD_HTML).toContain('interval');
      expect(DASHBOARD_HTML).toContain('cron');
    });

    it('has Model Override option', () => {
      expect(DASHBOARD_HTML).toContain('Model Override');
    });

    it('has Create Job action', () => {
      expect(DASHBOARD_HTML).toContain('Create Job');
      expect(DASHBOARD_HTML).toContain('/api/scheduler/jobs');
    });

    it('has Cancel button', () => {
      expect(DASHBOARD_HTML).toContain('Cancel');
    });
  });

  describe('Authentication', () => {
    it('sends token to auth verify endpoint', () => {
      expect(DASHBOARD_HTML).toContain('/api/auth/verify');
    });

    it('checks auth status via API', () => {
      expect(DASHBOARD_HTML).toContain('/api/auth/check');
    });

    it('uses cookie-backed dashboard authorization', () => {
      expect(DASHBOARD_HTML).toContain('credentials:`same-origin`');
      expect(DASHBOARD_HTML).toContain('/api/auth/logout');
      expect(DASHBOARD_HTML).not.toContain('Bearer');
    });
  });

  describe('Responsive Design', () => {
    it('has media queries for responsive breakpoints', () => {
      expect(DASHBOARD_HTML).toContain('@media');
      expect(DASHBOARD_HTML).toContain('768px');
    });

    it('supports position: fixed for layout', () => {
      expect(DASHBOARD_HTML).toContain('position: fixed');
    });

    it('supports display: none for hidden elements', () => {
      expect(DASHBOARD_HTML).toContain('display: none');
    });

    it('grid stacks to single column on mobile', () => {
      expect(DASHBOARD_HTML).toContain('grid-template-columns: 1fr');
    });

    it('supports bottom positioning', () => {
      expect(DASHBOARD_HTML).toContain('bottom: 0');
    });

    it('tables scroll horizontally on mobile', () => {
      expect(DASHBOARD_HTML).toContain('overflow-x: auto');
    });
  });

  describe('Animations', () => {
    it('has keyframe animations', () => {
      expect(DASHBOARD_HTML).toContain('@keyframes');
    });

    it('has scale transform for modal animations', () => {
      expect(DASHBOARD_HTML).toContain('transform: scale');
    });

    it('uses hardware-accelerated properties', () => {
      expect(DASHBOARD_HTML).toContain('transform');
      expect(DASHBOARD_HTML).toContain('opacity');
    });
  });

  describe('Lit Web Components', () => {
    it('uses LitElement as base class', () => {
      expect(DASHBOARD_HTML).toContain('LitElement');
    });

    it('defines custom elements', () => {
      expect(DASHBOARD_HTML).toContain('customElements.define');
    });

    it('contains crowclaw custom elements', () => {
      expect(DASHBOARD_HTML).toContain('crowclaw-app');
      expect(DASHBOARD_HTML).toContain('crowclaw-chat-view');
      expect(DASHBOARD_HTML).toContain('crowclaw-sidebar');
      expect(DASHBOARD_HTML).toContain('crowclaw-toast');
    });
  });
});

describe('Server Auth Middleware', () => {
  it('runtime-node has auth verify endpoint', async () => {
    const { createNodeRuntime } = await import('../packages/runtime-node/src/index.js');
    const runtime = createNodeRuntime();

    const response = await runtime.fetch(new Request('http://localhost/api/auth/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: '' }),
    }));

    const body = await response.json() as { ok?: boolean; bypass?: boolean };
    // Without CROWCLAW_DASHBOARD_TOKEN env var, should bypass auth
    expect(body.ok === true || body.bypass === true).toBe(true);
  });

  it('runtime-node blocks unauthorized /api/* requests when token is set', async () => {
    const originalEnv = process.env.CROWCLAW_DASHBOARD_TOKEN;
    process.env.CROWCLAW_DASHBOARD_TOKEN = 'test-secret-token';

    try {
      const { createNodeRuntime } = await import('../packages/runtime-node/src/index.js');
      const runtime = createNodeRuntime();

      const response = await runtime.fetch(new Request('http://localhost/api/system/status', {
        headers: { 'content-type': 'application/json' },
      }));

      expect(response.status).toBe(401);
    } finally {
      if (originalEnv === undefined) {
        delete process.env.CROWCLAW_DASHBOARD_TOKEN;
      } else {
        process.env.CROWCLAW_DASHBOARD_TOKEN = originalEnv;
      }
    }
  });

  it('runtime-node has session rename endpoint', async () => {
    const { createNodeRuntime } = await import('../packages/runtime-node/src/index.js');
    const runtime = createNodeRuntime();

    const response = await runtime.fetch(new Request('http://localhost/api/sessions/test-123/rename', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'My Session' }),
    }));

    const body = await response.json() as { ok: boolean; name: string };
    expect(body.ok).toBe(true);
    expect(body.name).toBe('My Session');
  });

  it('runtime-node has session delete endpoint', async () => {
    const { createNodeRuntime } = await import('../packages/runtime-node/src/index.js');
    const runtime = createNodeRuntime();

    const response = await runtime.fetch(new Request('http://localhost/api/sessions/test-123', {
      method: 'DELETE',
    }));

    const body = await response.json() as { ok: boolean; sessionId: string };
    expect(body.ok).toBe(true);
    expect(body.sessionId).toBe('test-123');
  });

  it('runtime-node has memory delete endpoint', async () => {
    const { createNodeRuntime } = await import('../packages/runtime-node/src/index.js');
    const runtime = createNodeRuntime();

    const response = await runtime.fetch(new Request('http://localhost/api/memories/mem-456', {
      method: 'DELETE',
    }));

    const body = await response.json() as { ok: boolean; memoryId: string };
    expect(body.ok).toBe(true);
    expect(body.memoryId).toBe('mem-456');
  });
});
