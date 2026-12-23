import { afterEach, describe, expect, it } from 'vitest';
import type { ProviderRequest, ProviderResponse } from '@crowclaw/core';
import { createNodeRuntime } from '../packages/runtime-node/src/index.js';

class OkProvider {
  async generate(_request: ProviderRequest): Promise<ProviderResponse> {
    return { assistantMessage: 'ok' };
  }
}

const saved = { ...process.env };
afterEach(() => {
  for (const key of ['CROWCLAW_DASHBOARD_TOKEN', 'CROWCLAW_API_RATE_LIMIT', 'CROWCLAW_API_RATE_LIMIT_AUTHENTICATED']) {
    if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
});

function runtime() {
  return createNodeRuntime({ hostname: '127.0.0.1', provider: new OkProvider() as never, configStorePath: null, auditLogPath: null });
}

const get = (path: string, headers: Record<string, string> = {}) =>
  new Request(`http://127.0.0.1${path}`, { headers: { 'x-forwarded-for': '203.0.113.9', ...headers } });

describe('general /api rate limit', () => {
  it('gives an authenticated operator its own, larger budget than anonymous callers', async () => {
    process.env.CROWCLAW_DASHBOARD_TOKEN = 'rl-token';
    process.env.CROWCLAW_API_RATE_LIMIT = '3';
    process.env.CROWCLAW_API_RATE_LIMIT_AUTHENTICATED = '5';
    const rt = runtime();
    const auth = { authorization: 'Bearer rl-token' };

    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) statuses.push((await rt.fetch(get('/api/tools', auth))).status);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);

    const limited = await rt.fetch(get('/api/tools', auth));
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ code: 'RATE_LIMITED', limit: 5 });
  });
});
