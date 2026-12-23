import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  authErrorKey,
  fetchAuthStatus,
  identityInitials,
  identityLabel,
  logout,
  normalizeAuthStatus,
  takeAuthErrorFromUrl,
} from '../packages/web/ui/src/lib/api.js';
import { translations } from '../packages/web/ui/src/i18n/translations.js';

beforeEach(() => {
  vi.stubGlobal('location', { origin: 'http://test.local', protocol: 'http:', host: 'test.local' });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('auth status client', () => {
  it('normalizes the v0.10 /api/auth/check shape', () => {
    const status = normalizeAuthStatus({
      authenticated: true,
      identity: { subject: 's', provider: 'oidc', roles: ['operator'], email: 'a@example.com' },
      methods: { token: true, oidc: true, tailscale: false, cfAccess: false },
      sso: { providerName: 'Acme SSO', startUrl: '/api/auth/sso/start' },
      expiresAt: '2027-01-01T00:00:00.000Z',
    });
    expect(status).toMatchObject({ authenticated: true, sso: { providerName: 'Acme SSO' }, expiresAt: '2027-01-01T00:00:00.000Z' });
    expect(status.identity?.provider).toBe('oidc');
  });

  it('tolerates older runtimes ({ authenticated } or the Worker { ok })', () => {
    expect(normalizeAuthStatus({ authenticated: false })).toEqual({
      authenticated: false,
      methods: { token: true, oidc: false, tailscale: false, cfAccess: false },
    });
    expect(normalizeAuthStatus({ ok: true }).authenticated).toBe(true);
    expect(normalizeAuthStatus(null).authenticated).toBe(false);
  });

  it('never follows an off-origin SSO start URL', () => {
    const status = normalizeAuthStatus({
      authenticated: false,
      methods: { token: false, oidc: true, tailscale: false, cfAccess: false },
      sso: { providerName: 'X', startUrl: '//evil.example/login' },
    });
    expect(status.sso?.startUrl).toBe('/api/auth/sso/start');
  });

  it('fetchAuthStatus reads /api/auth/check and degrades to signed-out on errors', async () => {
    const fetchMock = vi.fn(async () => Response.json({ authenticated: true, methods: { token: true, oidc: false, tailscale: false, cfAccess: false } }));
    vi.stubGlobal('fetch', fetchMock);
    expect((await fetchAuthStatus()).authenticated).toBe(true);
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toBe('http://test.local/api/auth/check');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    expect(await fetchAuthStatus()).toMatchObject({ authenticated: false });
  });

  it('logout awaits the server-side revocation', async () => {
    let resolved = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe('http://test.local/api/auth/logout');
      expect(init.method).toBe('POST');
      await new Promise((r) => setTimeout(r, 5));
      resolved = true;
      return Response.json({ ok: true });
    }));
    await logout();
    expect(resolved).toBe(true);
  });
});

describe('auth_error query handling', () => {
  it('extracts the code and cleans the URL', () => {
    expect(takeAuthErrorFromUrl('http://x/?auth_error=not_allowed#chat')).toEqual({ code: 'not_allowed', cleanUrl: '/#chat' });
    expect(takeAuthErrorFromUrl('http://x/dashboard?a=1&auth_error=state_mismatch')).toEqual({ code: 'state_mismatch', cleanUrl: '/dashboard?a=1' });
    expect(takeAuthErrorFromUrl('http://x/?a=1')).toEqual({ code: null, cleanUrl: null });
  });

  it('does not reflect arbitrary text', () => {
    expect(takeAuthErrorFromUrl('http://x/?auth_error=%3Cscript%3E').code).toBe('unknown');
    expect(authErrorKey('unknown')).toBe('auth.error.generic');
    expect(authErrorKey('not_allowed')).toBe('auth.error.notAllowed');
  });
});

describe('identity chip helpers', () => {
  it('derives a label and initials', () => {
    expect(identityLabel({ subject: 's', provider: 'oidc', roles: ['owner'], displayName: 'Ada Lovelace' })).toBe('Ada Lovelace');
    expect(identityInitials({ subject: 's', provider: 'oidc', roles: ['owner'], displayName: 'Ada Lovelace' })).toBe('AL');
    expect(identityInitials({ subject: 's', provider: 'tailscale', roles: ['operator'], email: 'grace.hopper@example.com' })).toBe('GH');
    expect(identityInitials({ subject: 'local', provider: 'local', roles: ['owner'] })).toBe('LO');
  });
});

describe('auth translations and shell wiring', () => {
  it('every auth key exists in en and ko', () => {
    const enKeys = Object.keys(translations.en).filter((k) => k.startsWith('auth.'));
    const koKeys = Object.keys(translations.ko).filter((k) => k.startsWith('auth.'));
    expect(enKeys.length).toBeGreaterThan(20);
    expect(koKeys.sort()).toEqual(enKeys.sort());
  });

  it('logout and 401 tear down realtime transport', () => {
    const source = readFileSync(path.resolve(__dirname, '../packages/web/ui/src/app.ts'), 'utf-8');
    const reset = source.slice(source.indexOf('private _resetSessionState()'), source.indexOf('private _resetSessionState()') + 400);
    expect(reset).toContain('this._wsClient?.close()');
    const logoutBody = source.slice(source.indexOf('private async _logout()'), source.indexOf('private async _logout()') + 400);
    expect(logoutBody).toContain('this._resetSessionState()');
    expect(logoutBody).toContain('await logout()');
    const authRequired = source.slice(source.indexOf('private _authRequiredHandler'), source.indexOf('private _authRequiredHandler') + 400);
    expect(authRequired).toContain('this._resetSessionState()');
  });
});
