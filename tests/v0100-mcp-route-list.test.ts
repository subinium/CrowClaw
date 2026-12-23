import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { isDangerousRoute } from '../packages/runtime-node/src/route-handlers.js';

// v0.10.0: /api/mcp/connect and /api/mcp/disconnect were listed as protected
// routes without any handler (McpClient exposes no connect/disconnect and no
// UI or doc calls them), so the list advertised endpoints that 404 once auth
// passed. They were removed rather than implemented.
describe('MCP protected route list', () => {
  it('no longer lists the unimplemented connect/disconnect endpoints', () => {
    expect(isDangerousRoute('/api/mcp/connect')).toBe(false);
    expect(isDangerousRoute('/api/mcp/disconnect')).toBe(false);
  });

  it('still protects the implemented MCP server CRUD route', () => {
    expect(isDangerousRoute('/api/mcp/servers')).toBe(true);
    expect(isDangerousRoute('/api/mcp/servers/install')).toBe(true);
  });

  it('keeps the generated route parity doc free of the removed endpoints', () => {
    const doc = readFileSync(new URL('../docs/cloudflare-route-parity.md', import.meta.url), 'utf-8');
    expect(doc).not.toContain('`/api/mcp/connect`');
    expect(doc).not.toContain('`/api/mcp/disconnect`');
  });
});
