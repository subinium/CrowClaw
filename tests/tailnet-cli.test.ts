import { afterEach, describe, expect, it } from 'vitest';
import {
  buildTailscaleServeArgs,
  buildTailscaleUnserveArgs,
  funnelAuthGuard,
  parseCliArgs,
  renderCliHelp,
  renderTailnetHelp,
  resolveTailnetBindHost,
  resolveTailnetBindHostAsync,
  runDoctor,
  runTailnetCommand,
  runTailnetDoctorChecks,
  type CliRuntimeLike,
  type TailnetClientLike,
  type TailnetRunner,
} from '@crowclaw/cli';
import { parseTailscaleServeConfig, type TailscaleStatus } from '@crowclaw/runtime-node/tailscale';
import { evaluateGatewayEndpointPolicy, probeDiscord } from '@crowclaw/gateway';

// --- Fakes ---

function runningStatus(overrides: Partial<TailscaleStatus> = {}): TailscaleStatus {
  return {
    backendState: 'Running',
    self: { dnsName: 'crowbox.tail1234.ts.net', hostName: 'crowbox', tailscaleIPs: ['100.64.10.11', 'fd7a:115c:a1e0::a'] },
    magicDnsSuffix: 'tail1234.ts.net',
    magicDnsEnabled: true,
    tailnetName: 'example.com',
    certDomains: ['crowbox.tail1234.ts.net'],
    ...overrides,
  };
}

const SERVE_TO_3117 = parseTailscaleServeConfig({
  TCP: { '443': { HTTPS: true } },
  Web: { 'crowbox.tail1234.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3117' } } } },
});

const FUNNEL_TO_3117 = parseTailscaleServeConfig({
  TCP: { '443': { HTTPS: true } },
  Web: { 'crowbox.tail1234.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3117' } } } },
  AllowFunnel: { 'crowbox.tail1234.ts.net:443': true },
});

function fakeClient(options: {
  status?: TailscaleStatus | null | Array<TailscaleStatus | null>;
  serve?: ReturnType<typeof parseTailscaleServeConfig> | null;
  whois?: Record<string, unknown>;
  error?: string;
} = {}): TailnetClientLike & { statusCalls: number } {
  const queue = Array.isArray(options.status) ? [...options.status] : null;
  const client = {
    socketPath: '/var/run/tailscale/tailscaled.sock',
    statusCalls: 0,
    async status() {
      client.statusCalls += 1;
      if (queue) return queue.length > 1 ? queue.shift()! : queue[0] ?? null;
      return options.status === undefined ? runningStatus() : options.status as TailscaleStatus | null;
    },
    async serveConfig() {
      return options.serve === undefined ? parseTailscaleServeConfig(null) : options.serve;
    },
    async whois(addr: string) {
      return (options.whois?.[addr] as never) ?? null;
    },
    lastProbe() {
      return options.error ? { error: options.error } : {};
    },
  };
  return client;
}

function recordingRunner(result: { status: number | null; stdout?: string; stderr?: string } = { status: 0 }) {
  const calls: Array<{ file: string; args: string[] }> = [];
  const run: TailnetRunner = async (file, args) => {
    calls.push({ file, args });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };
  return { calls, run };
}

const tailnetEnv = { CROWCLAW_BIND_TAILNET_ONLY: '1' };

// --- Bind-host resolution ---

describe('resolveTailnetBindHost (sync, fail closed)', () => {
  it('keeps the legacy success shape', () => {
    const plan = resolveTailnetBindHost({
      env: { CROWCLAW_BIND_TAILNET_ONLY: '1' },
      fallbackHost: '127.0.0.1',
      spawnSync: () => ({ status: 0, stdout: '100.64.10.11\n' }),
    });
    expect(plan).toEqual({ hostname: '100.64.10.11', source: 'tailscale' });
  });

  it('is a no-op when tailnet bind is disabled', () => {
    expect(resolveTailnetBindHost({ env: {} })).toEqual({ source: 'disabled' });
    expect(resolveTailnetBindHost({ env: {}, fallbackHost: '0.0.0.0' })).toEqual({ source: 'disabled', hostname: '0.0.0.0' });
  });

  it('binds loopback (never all interfaces) when tailscale fails', () => {
    const plan = resolveTailnetBindHost({
      env: { ...tailnetEnv, CROWCLAW_TAILNET_WAIT_MS: '0' },
      fallbackHost: '0.0.0.0',
      spawnSync: () => ({ status: 1, stderr: 'Tailscale is stopped.\n' }),
    });
    expect(plan.hostname).toBe('127.0.0.1');
    expect(plan.source).toBe('fallback');
    expect(plan.fatal).toBeUndefined();
    expect(plan.warning).toContain('tailscale ip -4 failed: Tailscale is stopped.');
    expect(plan.warning).toContain('binding to 127.0.0.1 only (fail closed)');
  });

  it('honors a loopback fallback host on failure', () => {
    const plan = resolveTailnetBindHost({
      env: { ...tailnetEnv, CROWCLAW_TAILNET_WAIT_MS: '0' },
      fallbackHost: '::1',
      spawnSync: () => ({ status: 1, stderr: 'down' }),
    });
    expect(plan.hostname).toBe('::1');
  });

  it('marks the plan fatal under CROWCLAW_TAILNET_STRICT=1 while keeping a loopback host', () => {
    const plan = resolveTailnetBindHost({
      env: { ...tailnetEnv, CROWCLAW_TAILNET_STRICT: '1', CROWCLAW_TAILNET_WAIT_MS: '0' },
      spawnSync: () => ({ status: null, error: { message: 'spawnSync tailscale ENOENT', code: 'ENOENT' } }),
    });
    expect(plan).toMatchObject({ hostname: '127.0.0.1', source: 'fallback', fatal: true });
    expect(plan.warning).toContain('refusing to start because CROWCLAW_TAILNET_STRICT=1');
  });

  it('retries within CROWCLAW_TAILNET_WAIT_MS until tailscaled comes up', () => {
    let clock = 0;
    let calls = 0;
    const sleeps: number[] = [];
    const plan = resolveTailnetBindHost({
      env: { ...tailnetEnv, CROWCLAW_TAILNET_WAIT_MS: '1000' },
      now: () => clock,
      sleepSync: (ms) => { sleeps.push(ms); clock += ms; },
      spawnSync: () => {
        calls += 1;
        return calls < 3 ? { status: 1, stderr: 'no current Tailscale IPs; state: Starting' } : { status: 0, stdout: '100.64.10.11\n' };
      },
    });
    expect(plan).toEqual({ hostname: '100.64.10.11', source: 'tailscale' });
    expect(calls).toBe(3);
    expect(sleeps).toEqual([250, 250]);
  });

  it('gives up after the wait budget and reports the attempts', () => {
    let clock = 0;
    let calls = 0;
    const plan = resolveTailnetBindHost({
      env: { ...tailnetEnv, CROWCLAW_TAILNET_WAIT_MS: '600' },
      now: () => clock,
      sleepSync: (ms) => { clock += ms; },
      spawnSync: () => { calls += 1; return { status: 1, stderr: 'state: Starting' }; },
    });
    expect(plan.hostname).toBe('127.0.0.1');
    expect(calls).toBe(4);
    expect(plan.warning).toContain('after 4 attempts in 600ms');
  });

  it('does not wait for a missing tailscale binary', () => {
    let calls = 0;
    resolveTailnetBindHost({
      env: { ...tailnetEnv, CROWCLAW_TAILNET_WAIT_MS: '5000' },
      sleepSync: () => { throw new Error('must not sleep'); },
      spawnSync: () => { calls += 1; return { status: null, error: { message: 'ENOENT', code: 'ENOENT' } }; },
    });
    expect(calls).toBe(1);
  });

  it('uses IPv4 only by default and opts into IPv6 with CROWCLAW_TAILNET_IPV6', () => {
    const both = () => ({ status: 0, stdout: '100.64.10.11\nfd7a:115c:a1e0::a\n' });
    const seen: string[][] = [];
    const spy = (cmd: string, args: string[]) => { seen.push([cmd, ...args]); return both(); };

    expect(resolveTailnetBindHost({ env: tailnetEnv, spawnSync: spy })).toEqual({ hostname: '100.64.10.11', source: 'tailscale' });
    expect(resolveTailnetBindHost({ env: { ...tailnetEnv, CROWCLAW_TAILNET_IPV6: '1' }, spawnSync: spy })).toEqual({
      hostname: '100.64.10.11',
      source: 'tailscale',
      addresses: ['100.64.10.11', 'fd7a:115c:a1e0::a'],
    });
    expect(resolveTailnetBindHost({ env: { ...tailnetEnv, CROWCLAW_TAILNET_IPV6: 'prefer' }, spawnSync: spy }).hostname).toBe('fd7a:115c:a1e0::a');
    expect(seen).toEqual([['tailscale', 'ip', '-4'], ['tailscale', 'ip'], ['tailscale', 'ip']]);
  });

  it('rejects a wildcard CROWCLAW_TAILNET_HOST and warns on non-tailnet literals', () => {
    const wildcard = resolveTailnetBindHost({ env: { ...tailnetEnv, CROWCLAW_TAILNET_HOST: '0.0.0.0' } });
    expect(wildcard.hostname).toBe('127.0.0.1');
    expect(wildcard.warning).toContain('wildcard');

    const lan = resolveTailnetBindHost({ env: { ...tailnetEnv, CROWCLAW_TAILNET_HOST: '192.168.1.5' } });
    expect(lan).toMatchObject({ hostname: '192.168.1.5', source: 'tailscale' });
    expect(lan.warning).toContain('outside the Tailscale ranges');

    expect(resolveTailnetBindHost({ env: { ...tailnetEnv, CROWCLAW_TAILNET_IP: '100.64.1.2' } })).toEqual({ hostname: '100.64.1.2', source: 'tailscale' });
  });
});

describe('resolveTailnetBindHostAsync (LocalAPI first)', () => {
  it('uses Self.TailscaleIPs from the LocalAPI status', async () => {
    const plan = await resolveTailnetBindHostAsync({ env: tailnetEnv, client: fakeClient() });
    expect(plan).toEqual({ hostname: '100.64.10.11', source: 'tailscale' });
  });

  it('waits for the backend to reach Running', async () => {
    let clock = 0;
    const client = fakeClient({ status: [runningStatus({ backendState: 'Starting' }), null, runningStatus()] });
    const plan = await resolveTailnetBindHostAsync({
      env: { ...tailnetEnv, CROWCLAW_TAILNET_WAIT_MS: '2000' },
      client,
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
    });
    expect(plan.hostname).toBe('100.64.10.11');
    expect(client.statusCalls).toBe(3);
  });

  it('fails closed (and fatal when strict) when tailscaled stays logged out', async () => {
    let clock = 0;
    const plan = await resolveTailnetBindHostAsync({
      env: { ...tailnetEnv, CROWCLAW_TAILNET_STRICT: 'true', CROWCLAW_TAILNET_WAIT_MS: '500' },
      client: fakeClient({ status: runningStatus({ backendState: 'NeedsLogin' }) }),
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
    });
    expect(plan).toMatchObject({ hostname: '127.0.0.1', source: 'fallback', fatal: true });
    expect(plan.warning).toContain('NeedsLogin');
  });

  it('falls back to the CLI resolver when no client is available', async () => {
    const plan = await resolveTailnetBindHostAsync({
      env: tailnetEnv,
      client: null,
      spawnSync: () => ({ status: 0, stdout: '100.64.9.9\n' }),
    });
    expect(plan.hostname).toBe('100.64.9.9');
  });
});

// --- `crowclaw tailnet` ---

describe('crowclaw tailnet command', () => {
  it('parses the subcommand and lists it in help', () => {
    expect(parseCliArgs(['tailnet'])).toMatchObject({ command: 'tailnet', tailnetSubcommand: 'status', tailnetArgs: [] });
    expect(parseCliArgs(['tailnet', 'serve', '--port', '8787', '--funnel'])).toMatchObject({
      command: 'tailnet',
      tailnetSubcommand: 'serve',
      tailnetArgs: ['--port', '8787', '--funnel'],
    });
    expect(renderCliHelp()).toContain('tailnet serve');
    expect(renderTailnetHelp()).toContain('whois <ip[:port]>');
  });

  it('builds modern tailscale serve/funnel argv', () => {
    expect(buildTailscaleServeArgs({ port: 3117 })).toEqual(['serve', '--bg', '--https=443', 'http://127.0.0.1:3117']);
    expect(buildTailscaleServeArgs({ port: 8787, https: 8443, funnel: true })).toEqual(['funnel', '--bg', '--https=8443', 'http://127.0.0.1:8787']);
    expect(buildTailscaleUnserveArgs()).toEqual(['serve', '--https=443', 'off']);
    expect(buildTailscaleUnserveArgs({ https: 8443 })).toEqual(['serve', '--https=8443', 'off']);
  });

  it('dry-run prints the command and URL without spawning', async () => {
    const { calls, run } = recordingRunner();
    const result = await runTailnetCommand('serve', ['--port', '3117', '--dry-run'], { env: {}, client: fakeClient(), run });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('Would run: tailscale serve --bg --https=443 http://127.0.0.1:3117');
    expect(result.output).toContain('https://crowbox.tail1234.ts.net/ (tailnet only)');
    expect(calls).toEqual([]);
  });

  it('runs tailscale serve and prints next steps', async () => {
    const { calls, run } = recordingRunner();
    const logs: string[] = [];
    const result = await runTailnetCommand('serve', ['--port=8787', '--https', '8443'], {
      env: { CROWCLAW_TAILSCALE_BIN: '/usr/local/bin/tailscale' },
      client: fakeClient(),
      run,
      log: (line) => logs.push(line),
    });
    expect(result.exitCode).toBe(0);
    expect(calls).toEqual([{ file: '/usr/local/bin/tailscale', args: ['serve', '--bg', '--https=8443', 'http://127.0.0.1:8787'] }]);
    expect(logs).toContain('Running: /usr/local/bin/tailscale serve --bg --https=8443 http://127.0.0.1:8787');
    expect(result.output).toContain('https://crowbox.tail1234.ts.net:8443/');
    expect(result.output).toContain('CROWCLAW_AUTH_TAILSCALE=1');
    expect(result.output).toContain('CROWCLAW_TRUSTED_PROXIES=127.0.0.1,::1');
  });

  it('defaults --port to $PORT, then 3117', async () => {
    const a = await runTailnetCommand('serve', ['--dry-run'], { env: { PORT: '8787' }, client: null });
    expect(a.output).toContain('http://127.0.0.1:8787');
    const b = await runTailnetCommand('serve', ['--dry-run'], { env: {}, client: null });
    expect(b.output).toContain('http://127.0.0.1:3117');
    expect(b.output).toContain('https://<machine>.<tailnet>.ts.net/');
  });

  it('refuses --funnel without app auth and explains why', async () => {
    const { calls, run } = recordingRunner();
    const result = await runTailnetCommand('serve', ['--funnel'], { env: {}, client: fakeClient(), run });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('Refusing to enable Funnel');
    expect(result.output).toContain('public internet');
    expect(result.output).toContain('no Tailscale identity');
    expect(calls).toEqual([]);
    const dry = await runTailnetCommand('serve', ['--funnel', '--dry-run'], { env: {}, client: null });
    expect(dry.exitCode).toBe(1);
  });

  it('allows --funnel with a dashboard token or OIDC, on Funnel ports only', async () => {
    expect(funnelAuthGuard({ CROWCLAW_DASHBOARD_TOKEN: 'x' })).toBe('CROWCLAW_DASHBOARD_TOKEN');
    expect(funnelAuthGuard({ CROWCLAW_OIDC_ISSUER: 'https://idp.example.com' })).toBe('CROWCLAW_OIDC_ISSUER');
    expect(funnelAuthGuard({ CROWCLAW_DASHBOARD_TOKEN: '  ' })).toBeNull();

    const { calls, run } = recordingRunner();
    const ok = await runTailnetCommand('serve', ['--funnel'], { env: { CROWCLAW_DASHBOARD_TOKEN: 'secret' }, client: fakeClient(), run });
    expect(ok.exitCode).toBe(0);
    expect(calls[0]?.args).toEqual(['funnel', '--bg', '--https=443', 'http://127.0.0.1:3117']);
    expect(ok.output).toContain('PUBLIC');

    const badPort = await runTailnetCommand('serve', ['--funnel', '--https', '9443'], { env: { CROWCLAW_DASHBOARD_TOKEN: 'secret' }, client: null, run });
    expect(badPort.exitCode).toBe(1);
    expect(badPort.output).toContain('443, 8443 and 10000');
  });

  it('refuses to serve when tailscaled is not running and surfaces tailscale failures', async () => {
    const { calls, run } = recordingRunner();
    const down = await runTailnetCommand('serve', [], { env: {}, client: fakeClient({ status: runningStatus({ backendState: 'Stopped' }) }), run });
    expect(down.exitCode).toBe(1);
    expect(down.output).toContain('tailscaled is Stopped');
    expect(calls).toEqual([]);

    const failing = recordingRunner({ status: 1, stderr: 'error: serve config denied\n' });
    const failed = await runTailnetCommand('serve', [], { env: {}, client: fakeClient(), run: failing.run });
    expect(failed.exitCode).toBe(1);
    expect(failed.output).toContain('serve config denied');
  });

  it('warns about incoherent settings and missing HTTPS certs', async () => {
    const result = await runTailnetCommand('serve', ['--dry-run'], {
      env: { CROWCLAW_BIND_TAILNET_ONLY: '1' },
      client: fakeClient({ status: runningStatus({ certDomains: undefined }) }),
    });
    expect(result.output).toContain('CROWCLAW_BIND_TAILNET_ONLY=1 is set');
    expect(result.output).toContain('HTTPS certificates are not enabled');
  });

  it('rejects bad flags and ports', async () => {
    expect((await runTailnetCommand('serve', ['--port', 'abc'], { env: {}, client: null })).exitCode).toBe(1);
    expect((await runTailnetCommand('serve', ['--port', '70000'], { env: {}, client: null })).output).toContain('between 1 and 65535');
    expect((await runTailnetCommand('serve', ['--bogus'], { env: {}, client: null })).output).toContain('unknown option --bogus');
    expect((await runTailnetCommand('nope', [], { env: {}, client: null })).exitCode).toBe(1);
    expect((await runTailnetCommand('help', [], { env: {}, client: null })).exitCode).toBe(0);
    const serveHelp = await runTailnetCommand('serve', ['--help'], { env: {}, client: null });
    expect(serveHelp).toMatchObject({ exitCode: 0 });
    expect(serveHelp.output).toContain('Usage: crowclaw tailnet');
  });

  it('unserve removes the handler and flags a lingering funnel', async () => {
    const { calls, run } = recordingRunner();
    const dry = await runTailnetCommand('unserve', ['--dry-run'], { env: {}, client: null, run });
    expect(dry.output).toBe('Would run: tailscale serve --https=443 off');
    expect(calls).toEqual([]);

    const result = await runTailnetCommand('unserve', ['--https', '443'], { env: {}, client: fakeClient({ serve: FUNNEL_TO_3117 }), run });
    expect(result.exitCode).toBe(0);
    expect(calls).toEqual([{ file: 'tailscale', args: ['serve', '--https=443', 'off'] }]);
    expect(result.output).toContain('tailscale funnel --https=443 off');
  });

  it('status shows tailnet, MagicDNS name, IPs and CrowClaw exposure', async () => {
    const result = await runTailnetCommand('status', [], { env: {}, client: fakeClient({ serve: SERVE_TO_3117 }) });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('example.com');
    expect(result.output).toContain('crowbox.tail1234.ts.net');
    expect(result.output).toContain('100.64.10.11, fd7a:115c:a1e0::a');
    expect(result.output).toContain('Funnel:          off');
    expect(result.output).toContain('CrowClaw :3117 is exposed (tailnet only, via tailscale serve) at https://crowbox.tail1234.ts.net/');

    const other = await runTailnetCommand('status', ['--port', '8787'], { env: {}, client: fakeClient({ serve: SERVE_TO_3117 }) });
    expect(other.output).toContain('CrowClaw :8787 is not exposed');

    const json = await runTailnetCommand('status', ['--json'], { env: {}, client: fakeClient({ serve: FUNNEL_TO_3117 }) });
    expect(JSON.parse(json.output).crowclaw).toEqual({ port: 3117, exposed: true, funnel: true, url: 'https://crowbox.tail1234.ts.net' });
  });

  it('status explains an unreachable tailscaled', async () => {
    const result = await runTailnetCommand('status', [], { env: {}, client: fakeClient({ status: null, error: 'LocalAPI /var/run/tailscale/tailscaled.sock: ENOENT' }) });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('Tailscale is not reachable');
    expect(result.output).toContain('ENOENT');
  });

  it('whois prints the identity behind a tailnet address', async () => {
    const client = fakeClient({
      whois: {
        '100.64.20.5:51234': {
          login: 'alice@example.com', displayName: 'Alice Example', nodeName: 'alice-laptop.tail1234.ts.net',
          tags: [], tagged: false, capMap: { 'example.com/cap/crowclaw': [] },
        },
      },
    });
    const result = await runTailnetCommand('whois', ['100.64.20.5:51234'], { env: {}, client });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('alice@example.com');
    expect(result.output).toContain('example.com/cap/crowclaw');

    const missing = await runTailnetCommand('whois', ['100.64.20.6'], { env: {}, client });
    expect(missing.exitCode).toBe(1);
    expect(missing.output).toContain('No Tailscale identity for 100.64.20.6');

    expect((await runTailnetCommand('whois', [], { env: {}, client })).output).toContain('usage: crowclaw tailnet whois');
    expect((await runTailnetCommand('whois', ['example.com'], { env: {}, client })).exitCode).toBe(1);
  });
});

// --- doctor ---

describe('doctor Tailscale checks', () => {
  const notInstalled = async () => false;

  it('treats a missing Tailscale as optional when nothing tailnet-related is configured', async () => {
    const result = await runTailnetDoctorChecks({ env: {}, client: fakeClient({ status: null }), cliInstalled: notInstalled });
    expect(result.checks).toEqual([{ name: 'Tailscale', status: 'ok', detail: 'not installed (optional)' }]);
    expect(result.issues).toEqual([]);
  });

  it('flags CROWCLAW_BIND_TAILNET_ONLY=1 with Tailscale down', async () => {
    const missing = await runTailnetDoctorChecks({ env: tailnetEnv, client: fakeClient({ status: null }), cliInstalled: notInstalled });
    expect(missing.checks[0]).toMatchObject({ name: 'Tailscale', status: 'error' });
    expect(missing.issues.join('\n')).toContain('serve will bind 127.0.0.1 only');

    const loggedOut = await runTailnetDoctorChecks({ env: tailnetEnv, client: fakeClient({ status: runningStatus({ backendState: 'NeedsLogin' }) }) });
    expect(loggedOut.checks[0]?.detail).toContain('NeedsLogin');
    expect(loggedOut.issues.join('\n')).toContain('tailscaled is NeedsLogin');
  });

  it('reports a running daemon whose socket refuses us as installed', async () => {
    const result = await runTailnetDoctorChecks({
      env: {},
      client: fakeClient({ status: null, error: 'LocalAPI /var/run/tailscale/tailscaled.sock: ECONNREFUSED' }),
      cliInstalled: notInstalled,
    });
    expect(result.checks[0]).toMatchObject({ status: 'warn' });
    expect(result.checks[0]?.detail).toContain('tailscaled not reachable');
  });

  it('reports MagicDNS/HTTPS, serve exposure and funnel state', async () => {
    const result = await runTailnetDoctorChecks({ env: { CROWCLAW_AUTH_TAILSCALE: '1' }, client: fakeClient({ serve: SERVE_TO_3117 }), port: 3117 });
    const byName = Object.fromEntries(result.checks.map((c) => [c.name.trim(), c]));
    expect(byName['Tailscale']?.detail).toContain('Running as crowbox.tail1234.ts.net');
    expect(byName['MagicDNS/HTTPS']).toMatchObject({ status: 'ok' });
    expect(byName['Tailscale serve']?.detail).toContain('https://crowbox.tail1234.ts.net / -> http://127.0.0.1:3117');
    expect(byName['Tailscale funnel']).toMatchObject({ status: 'ok', detail: 'off' });
    expect(result.issues).toEqual([]);
  });

  it('errors when Funnel exposes CrowClaw without app auth', async () => {
    const result = await runTailnetDoctorChecks({ env: {}, client: fakeClient({ serve: FUNNEL_TO_3117 }), port: 3117 });
    expect(result.checks.find((c) => c.name.includes('funnel'))).toMatchObject({ status: 'error' });
    expect(result.issues.join('\n')).toContain('Funnel exposes CrowClaw to the internet');
    expect(result.issues.join('\n')).toContain('no auth is configured');

    const withToken = await runTailnetDoctorChecks({ env: { CROWCLAW_DASHBOARD_TOKEN: 't' }, client: fakeClient({ serve: FUNNEL_TO_3117 }), port: 3117 });
    expect(withToken.checks.find((c) => c.name.includes('funnel'))).toMatchObject({ status: 'warn' });
    expect(withToken.issues).toEqual([]);
  });

  it('flags CROWCLAW_AUTH_TAILSCALE=1 on a non-loopback bind', async () => {
    const viaHost = await runTailnetDoctorChecks({ env: { CROWCLAW_AUTH_TAILSCALE: '1', HOST: '0.0.0.0' }, client: fakeClient({ serve: SERVE_TO_3117 }) });
    expect(viaHost.checks.find((c) => c.name === 'Tailnet auth')).toMatchObject({ status: 'error' });
    expect(viaHost.issues.join('\n')).toContain('identity headers cannot be trusted');

    const viaTailnetBind = await runTailnetDoctorChecks({ env: { CROWCLAW_AUTH_TAILSCALE: '1', CROWCLAW_BIND_TAILNET_ONLY: '1' }, client: fakeClient({ serve: SERVE_TO_3117 }) });
    expect(viaTailnetBind.issues.join('\n')).toContain('CROWCLAW_BIND_TAILNET_ONLY=1');
    expect(viaTailnetBind.issues.join('\n')).toContain('unset it so serve can connect');

    const loopback = await runTailnetDoctorChecks({ env: { CROWCLAW_AUTH_TAILSCALE: '1', HOST: '127.0.0.1' }, client: fakeClient({ serve: SERVE_TO_3117 }) });
    expect(loopback.issues).toEqual([]);
  });

  it('warns when identity auth is on but serve does not reach CrowClaw', async () => {
    const result = await runTailnetDoctorChecks({
      env: { CROWCLAW_AUTH_TAILSCALE: '1' },
      client: fakeClient({ serve: parseTailscaleServeConfig(null), status: runningStatus({ certDomains: undefined }) }),
    });
    expect(result.checks.find((c) => c.name.includes('serve'))).toMatchObject({ status: 'warn', detail: 'not configured' });
    expect(result.checks.find((c) => c.name.includes('MagicDNS'))).toMatchObject({ status: 'warn' });
    expect(result.issues.join('\n')).toContain('does not proxy to 127.0.0.1:3117');
  });

  it('is wired into runDoctor and can be skipped', async () => {
    const runtime: CliRuntimeLike = { fetch: async () => { throw new Error('offline'); } };
    const withTailnet = await runDoctor(runtime, { tailnet: { env: {}, client: fakeClient({ serve: SERVE_TO_3117 }), port: 3117 } });
    expect(withTailnet.checks.find((c) => c.name === 'Tailscale')?.status).toBe('ok');
    expect(withTailnet.issues.join('\n')).toContain('no auth is configured');

    const skipped = await runDoctor(runtime, { tailnet: false });
    expect(skipped.checks.some((c) => c.name.includes('Tailscale'))).toBe(false);
  });
});

// --- gateway SSRF + tailnet allowlist ---

describe('gateway SSRF check honors CROWCLAW_TAILNET_ALLOWLIST', () => {
  const original = process.env.CROWCLAW_TAILNET_ALLOWLIST;
  afterEach(() => {
    if (original === undefined) delete process.env.CROWCLAW_TAILNET_ALLOWLIST;
    else process.env.CROWCLAW_TAILNET_ALLOWLIST = original;
  });

  const tailnetEndpoint = { url: 'http://100.64.10.20:8080/hook', method: 'POST' };

  it('blocks CGNAT (Tailscale) targets by default', async () => {
    delete process.env.CROWCLAW_TAILNET_ALLOWLIST;
    expect(evaluateGatewayEndpointPolicy(tailnetEndpoint, { policyTier: 'open' }).reason).toBe('unsafe-url');
    expect(evaluateGatewayEndpointPolicy({ url: 'http://[fd7a:115c:a1e0::5]/hook', method: 'POST' }, { policyTier: 'open' }).reason).toBe('unsafe-url');
    const probe = await probeDiscord('http://100.64.10.20/api/webhooks/1/x');
    expect(probe.ok).toBe(false);
    expect(probe.error).toContain('URL blocked');
  });

  it('allows allowlisted tailnet targets while RFC1918 and metadata stay blocked', () => {
    process.env.CROWCLAW_TAILNET_ALLOWLIST = '100.64.0.0/10,fd7a:115c:a1e0::/48';
    expect(evaluateGatewayEndpointPolicy(tailnetEndpoint, { policyTier: 'open' })).toMatchObject({ allowed: true, reason: 'allowed' });
    expect(evaluateGatewayEndpointPolicy({ url: 'http://[fd7a:115c:a1e0::5]/hook', method: 'POST' }, { policyTier: 'open' }).allowed).toBe(true);
    expect(evaluateGatewayEndpointPolicy({ url: 'http://10.0.0.5/hook', method: 'POST' }, { policyTier: 'open' }).reason).toBe('unsafe-url');
    expect(evaluateGatewayEndpointPolicy({ url: 'http://169.254.169.254/latest', method: 'GET' }, { policyTier: 'open' }).reason).toBe('unsafe-url');
    expect(evaluateGatewayEndpointPolicy({ url: 'http://127.0.0.1/hook', method: 'POST' }, { policyTier: 'open' }).reason).toBe('unsafe-url');
  });
});
