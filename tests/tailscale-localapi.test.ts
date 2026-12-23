import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  DEFAULT_TAILSCALE_SOCKET_PATH,
  TAILSCALE_LOCALAPI_HOST,
  createTailscaleClient,
  findServeEndpointsForPort,
  parseServeProxyTarget,
  parseTailscaleServeConfig,
  parseTailscaleStatus,
  parseTailscaleWhois,
  resolveTailscaleSocketPath,
  type TailscaleExecFile,
} from '@crowclaw/runtime-node/tailscale';
import * as runtimeNode from '@crowclaw/runtime-node';

// --- Fixtures (shapes match tailscaled 1.9x LocalAPI / `tailscale ... --json`) ---

const STATUS_FIXTURE = {
  Version: '1.96.4-tabc',
  TUN: true,
  BackendState: 'Running',
  HaveNodeKey: true,
  AuthURL: '',
  TailscaleIPs: ['100.64.10.11', 'fd7a:115c:a1e0::a'],
  Self: {
    ID: 'n123',
    HostName: 'crowbox',
    DNSName: 'crowbox.tail1234.ts.net.',
    OS: 'linux',
    TailscaleIPs: ['100.64.10.11', 'fd7a:115c:a1e0::a'],
    Tags: ['tag:crowclaw'],
    Online: true,
  },
  Health: [],
  MagicDNSSuffix: 'tail1234.ts.net',
  CurrentTailnet: { Name: 'example.com', MagicDNSSuffix: 'tail1234.ts.net', MagicDNSEnabled: true },
  CertDomains: ['crowbox.tail1234.ts.net'],
  Peer: null,
  User: null,
};

const WHOIS_USER_FIXTURE = {
  Node: {
    ID: 42,
    StableID: 'nStable42',
    Name: 'alice-laptop.tail1234.ts.net.',
    Addresses: ['100.64.20.5/32', 'fd7a:115c:a1e0::5/128'],
    ComputedName: 'alice-laptop',
  },
  UserProfile: { ID: 7, LoginName: 'alice@example.com', DisplayName: 'Alice Example' },
  CapMap: { 'example.com/cap/crowclaw': [{ role: 'admin' }] },
};

const WHOIS_TAGGED_FIXTURE = {
  Node: { ID: 43, StableID: 'nStable43', Name: 'ci-runner.tail1234.ts.net.', Tags: ['tag:ci'] },
  UserProfile: { ID: 1, LoginName: 'tagged-devices', DisplayName: 'Tagged Devices' },
  CapMap: {},
};

const SERVE_FIXTURE = {
  TCP: {
    '443': { HTTPS: true },
    '8443': { HTTPS: true },
    '2222': { TCPForward: '127.0.0.1:22' },
  },
  Web: {
    'crowbox.tail1234.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3117' } } },
    'crowbox.tail1234.ts.net:8443': { Handlers: { '/docs': { Path: '/srv/docs' }, '/': { Text: 'hello' } } },
  },
  AllowFunnel: { 'crowbox.tail1234.ts.net:8443': true },
  Services: {
    'svc:crowclaw': {
      TCP: { '443': { HTTPS: true } },
      Web: { 'crowclaw.tail1234.ts.net:443': { Handlers: { '/': { Proxy: 'http://localhost:3117' } } } },
    },
  },
};

describe('Tailscale parsers', () => {
  it('parses LocalAPI status into the compact shape', () => {
    expect(parseTailscaleStatus(STATUS_FIXTURE)).toEqual({
      backendState: 'Running',
      self: {
        dnsName: 'crowbox.tail1234.ts.net',
        hostName: 'crowbox',
        tailscaleIPs: ['100.64.10.11', 'fd7a:115c:a1e0::a'],
        tags: ['tag:crowclaw'],
        online: true,
      },
      magicDnsSuffix: 'tail1234.ts.net',
      magicDnsEnabled: true,
      tailnetName: 'example.com',
      certDomains: ['crowbox.tail1234.ts.net'],
      version: '1.96.4-tabc',
    });
  });

  it('handles logged-out status and garbage input', () => {
    const parsed = parseTailscaleStatus({ BackendState: 'NeedsLogin', AuthURL: 'https://login.tailscale.com/a/xyz', Self: {}, CertDomains: null });
    expect(parsed).toEqual({ backendState: 'NeedsLogin', self: { tailscaleIPs: [] }, authUrl: 'https://login.tailscale.com/a/xyz' });
    expect(parseTailscaleStatus(null)).toBeNull();
    expect(parseTailscaleStatus({ Self: {} })).toBeNull();
    expect(parseTailscaleStatus('Running')).toBeNull();
  });

  it('parses whois for a user-owned node', () => {
    expect(parseTailscaleWhois(WHOIS_USER_FIXTURE)).toEqual({
      login: 'alice@example.com',
      displayName: 'Alice Example',
      nodeName: 'alice-laptop.tail1234.ts.net',
      tags: [],
      tagged: false,
      nodeId: 'nStable42',
      addresses: ['100.64.20.5/32', 'fd7a:115c:a1e0::5/128'],
      capMap: { 'example.com/cap/crowclaw': [{ role: 'admin' }] },
    });
  });

  it('parses whois for a tagged node', () => {
    const who = parseTailscaleWhois(WHOIS_TAGGED_FIXTURE);
    expect(who?.tagged).toBe(true);
    expect(who?.tags).toEqual(['tag:ci']);
    expect(who?.login).toBe('tagged-devices');
    expect(who?.capMap).toBeUndefined();
    expect(parseTailscaleWhois({})).toBeNull();
  });

  it('summarizes serve config: web handlers, funnel, TCP forwards and services', () => {
    const summary = parseTailscaleServeConfig(SERVE_FIXTURE);
    expect(summary.empty).toBe(false);
    expect(summary.funnelEnabled).toBe(true);
    const byKey = Object.fromEntries(summary.endpoints.map((e) => [`${e.service ?? ''}${e.host}:${e.port}`, e]));
    expect(byKey['crowbox.tail1234.ts.net:443']).toMatchObject({
      scheme: 'https',
      url: 'https://crowbox.tail1234.ts.net',
      funnel: false,
      handlers: [{ mount: '/', kind: 'proxy', target: 'http://127.0.0.1:3117' }],
    });
    expect(byKey['crowbox.tail1234.ts.net:8443']).toMatchObject({
      url: 'https://crowbox.tail1234.ts.net:8443',
      funnel: true,
      handlers: [{ mount: '/', kind: 'text', target: 'hello' }, { mount: '/docs', kind: 'path', target: '/srv/docs' }],
    });
    expect(byKey[':2222']).toMatchObject({ scheme: 'tcp', tcpForward: '127.0.0.1:22', url: '' });
    expect(byKey['svc:crowclawcrowclaw.tail1234.ts.net:443']).toMatchObject({ service: 'svc:crowclaw' });
  });

  it('treats null / empty serve config as empty and includes foreground sessions', () => {
    expect(parseTailscaleServeConfig(null)).toEqual({ endpoints: [], funnelEnabled: false, empty: true });
    expect(parseTailscaleServeConfig({})).toEqual({ endpoints: [], funnelEnabled: false, empty: true });
    const fg = parseTailscaleServeConfig({
      Foreground: {
        'sess-1': {
          TCP: { '443': { HTTPS: true } },
          Web: { 'crowbox.tail1234.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3117' } } } },
          AllowFunnel: { 'crowbox.tail1234.ts.net:443': true },
        },
      },
    });
    expect(fg.endpoints).toHaveLength(1);
    expect(fg.endpoints[0]).toMatchObject({ foreground: true, funnel: true });
  });

  it('parses proxy targets and matches endpoints by local port', () => {
    expect(parseServeProxyTarget('http://127.0.0.1:3117')).toEqual({ host: '127.0.0.1', port: 3117, local: true });
    expect(parseServeProxyTarget('localhost:8787')).toEqual({ host: 'localhost', port: 8787, local: true });
    expect(parseServeProxyTarget('3117')).toEqual({ host: '127.0.0.1', port: 3117, local: true });
    expect(parseServeProxyTarget('https+insecure://[::1]:8443/x')).toEqual({ host: '::1', port: 8443, local: true });
    expect(parseServeProxyTarget('http://10.0.0.5:3117')).toEqual({ host: '10.0.0.5', port: 3117, local: false });
    expect(parseServeProxyTarget('unix:/tmp/app.sock')).toBeNull();

    const summary = parseTailscaleServeConfig(SERVE_FIXTURE);
    const matches = findServeEndpointsForPort(summary, 3117);
    expect(matches.map((e) => e.url)).toEqual(['https://crowbox.tail1234.ts.net', 'https://crowclaw.tail1234.ts.net']);
    expect(findServeEndpointsForPort(summary, 22).map((e) => e.port)).toEqual([2222]);
    expect(findServeEndpointsForPort(summary, 9999)).toEqual([]);
  });

  it('resolves the LocalAPI socket path per platform and env', () => {
    expect(resolveTailscaleSocketPath({ env: {}, platform: 'linux' })).toBe(DEFAULT_TAILSCALE_SOCKET_PATH);
    expect(resolveTailscaleSocketPath({ env: {}, platform: 'darwin' })).toBe('/var/run/tailscaled.socket');
    expect(resolveTailscaleSocketPath({ env: { CROWCLAW_TAILSCALE_SOCKET: '/tmp/ts.sock' }, platform: 'linux' })).toBe('/tmp/ts.sock');
  });

  it('is re-exported from the runtime-node index', () => {
    expect(typeof runtimeNode.createTailscaleClient).toBe('function');
    expect(typeof runtimeNode.parseTailscaleServeConfig).toBe('function');
  });
});

// --- LocalAPI client against a fake tailscaled unix socket ---

describe('Tailscale LocalAPI client (fake unix socket)', () => {
  let dir: string;
  let socketPath: string;
  let server: Server | null = null;
  const seen: Array<{ url: string; host?: string }> = [];

  async function startFake(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<void> {
    server = createServer((req, res) => {
      seen.push({ url: req.url ?? '', host: req.headers.host });
      handler(req, res);
    });
    await new Promise<void>((resolve) => server!.listen(socketPath, resolve));
  }

  const noCli: TailscaleExecFile = async () => {
    throw new Error('CLI must not be called');
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'crowclaw-ts-'));
    socketPath = join(dir, 'tailscaled.sock');
    seen.length = 0;
  });

  afterEach(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    await rm(dir, { recursive: true, force: true });
  });

  it('reads status, whois and serve-config over the socket with the LocalAPI Host header', async () => {
    await startFake((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      res.setHeader('content-type', 'application/json');
      if (url.pathname === '/localapi/v0/status') return res.end(JSON.stringify(STATUS_FIXTURE));
      if (url.pathname === '/localapi/v0/whois' && url.searchParams.get('addr') === '100.64.20.5:51234') {
        return res.end(JSON.stringify(WHOIS_USER_FIXTURE));
      }
      if (url.pathname === '/localapi/v0/serve-config') return res.end(JSON.stringify(SERVE_FIXTURE));
      res.statusCode = 404;
      res.end('no match for IP:port');
    });
    const client = createTailscaleClient({ socketPath, env: {}, execFile: noCli });

    const status = await client.status();
    expect(status?.self.dnsName).toBe('crowbox.tail1234.ts.net');
    expect(client.lastProbe()).toEqual({ source: 'localapi' });

    const who = await client.whois('100.64.20.5:51234');
    expect(who?.login).toBe('alice@example.com');

    const serve = await client.serveConfig();
    expect(serve?.funnelEnabled).toBe(true);

    expect(seen.map((s) => s.url)).toEqual([
      '/localapi/v0/status?peers=false',
      '/localapi/v0/whois?addr=100.64.20.5%3A51234',
      '/localapi/v0/serve-config',
    ]);
    expect(seen.every((s) => s.host === TAILSCALE_LOCALAPI_HOST)).toBe(true);
  });

  it('returns null for an unknown whois address without falling back to the CLI', async () => {
    await startFake((_req, res) => {
      res.statusCode = 404;
      res.end('no match for IP:port');
    });
    const client = createTailscaleClient({ socketPath, env: {}, execFile: noCli });
    await expect(client.whois('100.100.100.1')).resolves.toBeNull();
    expect(client.lastProbe().error).toBe('not found');
  });

  it('treats a null serve-config body as an empty summary', async () => {
    await startFake((_req, res) => res.end('null'));
    const client = createTailscaleClient({ socketPath, env: {}, execFile: noCli });
    await expect(client.serveConfig()).resolves.toEqual({ endpoints: [], funnelEnabled: false, empty: true });
  });

  it('returns null (never throws) when the socket is missing and the CLI fallback is off', async () => {
    const client = createTailscaleClient({ socketPath: join(dir, 'missing.sock'), env: {}, cliFallback: false });
    await expect(client.status()).resolves.toBeNull();
    await expect(client.whois('100.64.0.1')).resolves.toBeNull();
    await expect(client.serveConfig()).resolves.toBeNull();
    expect(client.lastProbe().error).toMatch(/ENOENT/);
  });

  it('times out a wedged tailscaled', async () => {
    await startFake(() => { /* never respond */ });
    const client = createTailscaleClient({ socketPath, env: {}, timeoutMs: 100, cliFallback: false });
    const started = Date.now();
    await expect(client.status()).resolves.toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(client.lastProbe().error).toMatch(/timeout/);
  });

  it('falls back to the CLI JSON output when the socket is unavailable (macOS GUI app)', async () => {
    const calls: string[][] = [];
    const execFile: TailscaleExecFile = async (file, args) => {
      calls.push([file, ...args]);
      if (args[0] === 'status') return { status: 0, stdout: JSON.stringify(STATUS_FIXTURE), stderr: '' };
      if (args[0] === 'whois') return { status: 0, stdout: JSON.stringify(WHOIS_TAGGED_FIXTURE), stderr: '' };
      return { status: 0, stdout: '{}', stderr: '' };
    };
    const client = createTailscaleClient({
      socketPath: join(dir, 'missing.sock'),
      env: { CROWCLAW_TAILSCALE_BIN: '/Applications/Tailscale.app/Contents/MacOS/Tailscale' },
      execFile,
    });
    expect((await client.status())?.backendState).toBe('Running');
    expect(client.lastProbe()).toEqual({ source: 'cli' });
    expect((await client.whois('100.64.0.9'))?.tags).toEqual(['tag:ci']);
    expect((await client.serveConfig())?.empty).toBe(true);
    expect(calls).toEqual([
      ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', 'status', '--json', '--peers=false'],
      ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', 'whois', '--json', '100.64.0.9'],
      ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', 'serve', 'status', '--json'],
    ]);
  });

  it('reports both failures when LocalAPI and CLI are unavailable', async () => {
    const execFile: TailscaleExecFile = async () => ({ status: null, stdout: '', stderr: '', error: 'spawn tailscale ENOENT' });
    const client = createTailscaleClient({ socketPath: join(dir, 'missing.sock'), env: {}, execFile });
    await expect(client.status()).resolves.toBeNull();
    expect(client.lastProbe().error).toMatch(/LocalAPI .*ENOENT.*; tailscale status --json --peers=false: spawn tailscale ENOENT/);
  });

  it('falls back to the CLI on a LocalAPI permission error', async () => {
    await startFake((_req, res) => {
      res.statusCode = 403;
      res.end('access denied');
    });
    const execFile: TailscaleExecFile = async () => ({ status: 0, stdout: JSON.stringify(STATUS_FIXTURE), stderr: '' });
    const client = createTailscaleClient({ socketPath, env: {}, execFile });
    expect((await client.status())?.backendState).toBe('Running');
    expect(client.lastProbe().source).toBe('cli');
  });
});
