/**
 * Tailscale / tailnet integration for the CLI.
 *
 * - `resolveTailnetBindHost` / `resolveTailnetBindHostAsync`: bind-address
 *   resolution for `CROWCLAW_BIND_TAILNET_ONLY=1`. Fails CLOSED: when the
 *   tailnet address cannot be resolved the plan binds loopback, never all
 *   interfaces.
 * - `crowclaw tailnet status|serve|unserve|whois`: operator helpers around
 *   `tailscale serve` / `tailscale funnel` and the LocalAPI.
 * - `runTailnetDoctorChecks`: the Tailscale section of `crowclaw doctor`.
 *
 * The LocalAPI client lives in `@crowclaw/runtime-node/tailscale` and is
 * imported lazily so plain CLI startup never loads it. All process spawning
 * and LocalAPI access is injectable for tests.
 */

import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from 'node:child_process';
import type {
  TailscaleServeEndpoint,
  TailscaleServeSummary,
  TailscaleStatus,
  TailscaleWhois,
} from '@crowclaw/runtime-node/tailscale';

type Env = Record<string, string | undefined>;
type TailscaleModule = typeof import('@crowclaw/runtime-node/tailscale');

const DEFAULT_SERVE_PORT = 3117;
const DEFAULT_HTTPS_PORT = 443;
const DEFAULT_WAIT_MS = 2000;
const MAX_WAIT_MS = 120_000;
const POLL_INTERVAL_MS = 250;
/** Funnel only listens on these public ports. */
const FUNNEL_PORTS = new Set([443, 8443, 10000]);

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

function isTruthy(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test(value?.trim() ?? '');
}

function isIPv4(value: string): boolean {
  const parts = value.split('.');
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

function isIPv6(value: string): boolean {
  return value.includes(':') && /^[0-9a-f:.]+$/i.test(value);
}

/** 100.64.0.0/10 (CGNAT, Tailscale IPv4) or fd7a:115c:a1e0::/48 (Tailscale ULA). */
export function isTailnetAddress(value: string): boolean {
  const v = value.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (isIPv4(v)) {
    const [a, b] = v.split('.').map(Number) as [number, number];
    return a === 100 && b >= 64 && b <= 127;
  }
  return /^fd7a:115c:a1e0:/.test(v);
}

export function isLoopbackHost(value: string | undefined): boolean {
  if (!value) return false;
  const v = value.trim().replace(/^\[|\]$/g, '').toLowerCase();
  return v === 'localhost' || v === '::1' || /^127\.\d+\.\d+\.\d+$/.test(v);
}

function isWildcardHost(value: string): boolean {
  const v = value.trim().replace(/^\[|\]$/g, '');
  return v === '0.0.0.0' || v === '::' || v === '*' || v === '';
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  // Bind resolution runs once before listen(); blocking here is intentional.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function sleepAsync(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function firstLine(value: string | undefined): string {
  return (value ?? '').trim().split('\n')[0] ?? '';
}

async function loadTailscaleModule(): Promise<TailscaleModule | null> {
  try {
    return await import('@crowclaw/runtime-node/tailscale');
  } catch {
    return null;
  }
}

/** Minimal client surface; `createTailscaleClient()` satisfies it, tests pass fakes. */
export interface TailnetClientLike {
  socketPath?: string;
  status(): Promise<TailscaleStatus | null>;
  whois?(addr: string): Promise<TailscaleWhois | null>;
  serveConfig?(): Promise<TailscaleServeSummary | null>;
  lastProbe?(): { source?: string; error?: string };
}

async function defaultClient(env: Env): Promise<TailnetClientLike | null> {
  const mod = await loadTailscaleModule();
  return mod ? mod.createTailscaleClient({ env }) : null;
}

// ---------------------------------------------------------------------------
// Bind-host resolution (CROWCLAW_BIND_TAILNET_ONLY)
// ---------------------------------------------------------------------------

export interface TailnetBindPlan {
  hostname?: string;
  source: 'disabled' | 'tailscale' | 'fallback';
  warning?: string;
  /**
   * Set when CROWCLAW_TAILNET_STRICT=1 and the tailnet address could not be
   * resolved. Callers must refuse to start. `hostname` is still loopback so a
   * caller that ignores this field stays fail-closed.
   */
  fatal?: boolean;
  /**
   * Every eligible tailnet address, present only when more than one is
   * eligible (CROWCLAW_TAILNET_IPV6). `hostname` is the first entry.
   */
  addresses?: string[];
}

export type TailnetSpawnSync = (
  command: string,
  args: string[],
  options: { encoding: 'utf-8'; timeout?: number },
) => {
  stdout?: string | { toString(encoding: string): string };
  stderr?: string | { toString(encoding: string): string };
  status?: number | null;
  error?: { message?: string; code?: string };
};

export interface TailnetBindOptions {
  env?: Env;
  /** Host the caller would bind otherwise. Only honored on failure when it is loopback. */
  fallbackHost?: string;
  spawnSync?: TailnetSpawnSync;
  /** Test seams for the bounded wait. */
  now?: () => number;
  sleepSync?: (ms: number) => void;
}

export interface TailnetBindAsyncOptions extends Omit<TailnetBindOptions, 'sleepSync'> {
  /** LocalAPI client; `null` forces the CLI path. Default: lazily created. */
  client?: TailnetClientLike | null;
  sleep?: (ms: number) => Promise<void>;
}

type Ipv6Mode = 'off' | 'allow' | 'prefer';

function ipv6Mode(env: Env): Ipv6Mode {
  const raw = env.CROWCLAW_TAILNET_IPV6?.trim().toLowerCase();
  if (raw === 'prefer') return 'prefer';
  return isTruthy(raw) ? 'allow' : 'off';
}

function waitBudgetMs(env: Env): number {
  const raw = env.CROWCLAW_TAILNET_WAIT_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_WAIT_MS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_WAIT_MS;
  return Math.min(parsed, MAX_WAIT_MS);
}

/** Order eligible addresses: IPv4 first unless CROWCLAW_TAILNET_IPV6=prefer; IPv6 only when opted in. */
export function selectTailnetAddresses(candidates: string[], mode: Ipv6Mode): string[] {
  const v4: string[] = [];
  const v6: string[] = [];
  for (const raw of candidates) {
    const ip = raw.trim();
    if (isIPv4(ip)) v4.push(ip);
    else if (isIPv6(ip)) v6.push(ip);
  }
  if (mode === 'off') return v4;
  return mode === 'prefer' ? [...v6, ...v4] : [...v4, ...v6];
}

function disabledPlan(fallbackHost: string | undefined): TailnetBindPlan {
  return { source: 'disabled', ...(fallbackHost ? { hostname: fallbackHost } : {}) };
}

function successPlan(addresses: string[], warning?: string): TailnetBindPlan {
  return {
    hostname: addresses[0]!,
    source: 'tailscale',
    ...(addresses.length > 1 ? { addresses } : {}),
    ...(warning ? { warning } : {}),
  };
}

function failClosedPlan(reason: string, env: Env, fallbackHost: string | undefined): TailnetBindPlan {
  const strict = isTruthy(env.CROWCLAW_TAILNET_STRICT);
  const hostname = fallbackHost && isLoopbackHost(fallbackHost) ? fallbackHost : '127.0.0.1';
  const outcome = strict
    ? `refusing to start because CROWCLAW_TAILNET_STRICT=1 (bind plan stays ${hostname})`
    : `binding to ${hostname} only (fail closed)`;
  return {
    hostname,
    source: 'fallback',
    warning: `CROWCLAW_BIND_TAILNET_ONLY=1 but ${reason}; ${outcome}`,
    ...(strict ? { fatal: true } : {}),
  };
}

function explicitPlan(env: Env, fallbackHost: string | undefined): TailnetBindPlan | null {
  const explicit = (env.CROWCLAW_TAILNET_HOST ?? env.CROWCLAW_TAILNET_IP)?.trim();
  if (!explicit) return null;
  if (isWildcardHost(explicit)) {
    return failClosedPlan(`CROWCLAW_TAILNET_HOST=${explicit} is a wildcard address`, env, fallbackHost);
  }
  const literal = explicit.replace(/^\[|\]$/g, '');
  if ((isIPv4(literal) || isIPv6(literal)) && !isTailnetAddress(literal)) {
    return {
      hostname: literal,
      source: 'tailscale',
      warning: `CROWCLAW_TAILNET_HOST=${literal} is outside the Tailscale ranges (100.64.0.0/10, fd7a:115c:a1e0::/48)`,
    };
  }
  return { hostname: literal, source: 'tailscale' };
}

function spawnOutput(value: string | { toString(encoding: string): string } | undefined): string {
  if (value === undefined) return '';
  return typeof value === 'string' ? value : value.toString('utf-8');
}

/**
 * Synchronous resolver (CLI only: `tailscale ip -4`, or `tailscale ip` with
 * IPv6 opted in). Kept for compatibility; prefer the async variant, which
 * asks the LocalAPI first.
 *
 * Env: CROWCLAW_BIND_TAILNET_ONLY, CROWCLAW_TAILNET_HOST|IP,
 * CROWCLAW_TAILNET_IPV6 (1|prefer), CROWCLAW_TAILNET_WAIT_MS (default 2000),
 * CROWCLAW_TAILNET_STRICT, CROWCLAW_TAILSCALE_BIN.
 */
export function resolveTailnetBindHost(options: TailnetBindOptions = {}): TailnetBindPlan {
  const env = options.env ?? process.env;
  if (!isTruthy(env.CROWCLAW_BIND_TAILNET_ONLY)) return disabledPlan(options.fallbackHost);
  const explicit = explicitPlan(env, options.fallbackHost);
  if (explicit) return explicit;

  const spawn = options.spawnSync ?? (nodeSpawnSync as unknown as TailnetSpawnSync);
  const now = options.now ?? Date.now;
  const sleep = options.sleepSync ?? sleepSync;
  const mode = ipv6Mode(env);
  const bin = env.CROWCLAW_TAILSCALE_BIN?.trim() || 'tailscale';
  const args = mode === 'off' ? ['ip', '-4'] : ['ip'];
  const waitMs = waitBudgetMs(env);
  const deadline = now() + waitMs;
  let detail = 'unknown error';
  let attempts = 0;

  for (;;) {
    attempts += 1;
    let permanent = false;
    try {
      const result = spawn(bin, args, { encoding: 'utf-8', timeout: 3000 });
      const stdout = spawnOutput(result.stdout);
      const eligible = result.status === 0 ? selectTailnetAddresses(stdout.split(/\s+/), mode) : [];
      if (eligible.length > 0) return successPlan(eligible);
      if (result.status === 0) {
        detail = mode === 'off' ? 'no IPv4 tailnet address (set CROWCLAW_TAILNET_IPV6=1 to allow IPv6)' : 'no tailnet address';
        // tailscale answered with addresses, just none we may use: waiting will not change that.
        permanent = stdout.trim().length > 0;
      } else {
        detail = result.error?.message || firstLine(spawnOutput(result.stderr)) || `exit ${result.status ?? 'unknown'}`;
        // A missing binary will not appear while we wait.
        permanent = result.error?.code === 'ENOENT';
      }
    } catch (err: unknown) {
      detail = err instanceof Error ? err.message : String(err);
      permanent = true;
    }
    const remaining = deadline - now();
    if (permanent || remaining <= 0) break;
    sleep(Math.min(POLL_INTERVAL_MS, remaining));
  }

  const waited = attempts > 1 ? ` after ${attempts} attempts in ${waitMs}ms` : '';
  return failClosedPlan(`tailscale ${args.join(' ')} failed${waited}: ${detail}`, env, options.fallbackHost);
}

/**
 * Async resolver: LocalAPI `Self.TailscaleIPs` (CLI `status --json` fallback
 * inside the client), retried up to CROWCLAW_TAILNET_WAIT_MS while tailscaled
 * starts. Falls back to the sync CLI path when the client cannot load.
 */
export async function resolveTailnetBindHostAsync(options: TailnetBindAsyncOptions = {}): Promise<TailnetBindPlan> {
  const env = options.env ?? process.env;
  if (!isTruthy(env.CROWCLAW_BIND_TAILNET_ONLY)) return disabledPlan(options.fallbackHost);
  const explicit = explicitPlan(env, options.fallbackHost);
  if (explicit) return explicit;

  const client = options.client === undefined ? await defaultClient(env) : options.client;
  if (!client) return resolveTailnetBindHost(options);

  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? sleepAsync;
  const mode = ipv6Mode(env);
  const waitMs = waitBudgetMs(env);
  const deadline = now() + waitMs;
  let detail = 'unknown error';
  let attempts = 0;

  for (;;) {
    attempts += 1;
    let permanent = false;
    const status = await client.status().catch(() => null);
    if (status && status.backendState === 'Running') {
      const eligible = selectTailnetAddresses(status.self.tailscaleIPs, mode);
      if (eligible.length > 0) return successPlan(eligible);
      detail = mode === 'off' ? 'no IPv4 tailnet address (set CROWCLAW_TAILNET_IPV6=1 to allow IPv6)' : 'no tailnet address';
      permanent = true;
    } else if (status) {
      detail = `tailscale backend state is ${status.backendState}`;
    } else {
      detail = client.lastProbe?.().error ?? 'tailscale status unavailable';
    }
    const remaining = deadline - now();
    if (permanent || remaining <= 0) break;
    await sleep(Math.min(POLL_INTERVAL_MS, remaining));
  }

  const waited = attempts > 1 ? ` after ${attempts} attempts in ${waitMs}ms` : '';
  return failClosedPlan(`the tailnet address could not be resolved${waited}: ${detail}`, env, options.fallbackHost);
}

// ---------------------------------------------------------------------------
// `crowclaw tailnet ...`
// ---------------------------------------------------------------------------

export interface TailnetRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

export type TailnetRunner = (
  file: string,
  args: string[],
  options: { timeoutMs: number; echo?: boolean },
) => Promise<TailnetRunResult>;

/** Spawns without a shell; `echo` mirrors tailscale's output live so enable-HTTPS links are visible. */
export const defaultTailnetRunner: TailnetRunner = (file, args, options) =>
  new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    const done = (result: TailnetRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child: ReturnType<typeof nodeSpawn>;
    try {
      child = nodeSpawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err: unknown) {
      resolve({ status: null, stdout: '', stderr: '', error: err instanceof Error ? err.message : String(err) });
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      done({ status: null, stdout, stderr, error: `timed out after ${options.timeoutMs}ms` });
    }, options.timeoutMs);
    child.stdout?.setEncoding('utf-8');
    child.stderr?.setEncoding('utf-8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
      if (options.echo) process.stdout.write(chunk);
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
      if (options.echo) process.stderr.write(chunk);
    });
    child.on('error', (err) => done({ status: null, stdout, stderr, error: err.message }));
    child.on('close', (code, signal) => done({ status: code, stdout, stderr, ...(signal ? { error: `terminated by ${signal}` } : {}) }));
  });

export interface TailnetCommandDeps {
  env?: Env;
  /** LocalAPI client; `null` disables LocalAPI lookups. Default: lazily created. */
  client?: TailnetClientLike | null;
  run?: TailnetRunner;
  /** Progress lines written before long-running steps. */
  log?: (line: string) => void;
}

export interface TailnetCommandResult {
  exitCode: number;
  output: string;
}

interface ParsedFlags {
  values: Record<string, string>;
  bools: Set<string>;
  positionals: string[];
  error?: string;
}

function parseFlags(args: string[], valueFlags: string[], boolFlags: string[]): ParsedFlags {
  const values: Record<string, string> = {};
  const bools = new Set<string>();
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const name = (eq >= 0 ? arg.slice(2, eq) : arg.slice(2)).toLowerCase();
    if (valueFlags.includes(name)) {
      const value = eq >= 0 ? arg.slice(eq + 1) : args[i + 1];
      if (value === undefined || value === '') return { values, bools, positionals, error: `--${name} requires a value` };
      values[name] = value;
      if (eq < 0) i += 1;
    } else if (boolFlags.includes(name) && eq < 0) {
      bools.add(name);
    } else {
      return { values, bools, positionals, error: `unknown option ${arg}` };
    }
  }
  return { values, bools, positionals };
}

function parsePort(raw: string | undefined, fallback: number, label: string): { port: number } | { error: string } {
  if (raw === undefined) return { port: fallback };
  if (!/^\d+$/.test(raw)) return { error: `${label} must be a port number (got "${raw}")` };
  const port = Number(raw);
  if (port < 1 || port > 65535) return { error: `${label} must be between 1 and 65535 (got ${port})` };
  return { port };
}

function defaultLocalPort(env: Env): number {
  const fromEnv = Number.parseInt(env.PORT ?? '', 10);
  return Number.isInteger(fromEnv) && fromEnv > 0 && fromEnv <= 65535 ? fromEnv : DEFAULT_SERVE_PORT;
}

function machineUrl(dnsName: string | undefined, httpsPort: number): string | undefined {
  if (!dnsName) return undefined;
  return `https://${dnsName}${httpsPort === DEFAULT_HTTPS_PORT ? '' : `:${httpsPort}`}`;
}

/** argv for `tailscale serve|funnel --bg --https=<https> http://127.0.0.1:<port>`. */
export function buildTailscaleServeArgs(options: { port: number; https?: number; funnel?: boolean }): string[] {
  return [
    options.funnel ? 'funnel' : 'serve',
    '--bg',
    `--https=${options.https ?? DEFAULT_HTTPS_PORT}`,
    `http://127.0.0.1:${options.port}`,
  ];
}

/** argv for `tailscale serve --https=<https> off`. */
export function buildTailscaleUnserveArgs(options: { https?: number } = {}): string[] {
  return ['serve', `--https=${options.https ?? DEFAULT_HTTPS_PORT}`, 'off'];
}

/** Funnel needs app-level auth: name the configured mechanism, or null when none is set. */
export function funnelAuthGuard(env: Env): string | null {
  if (env.CROWCLAW_DASHBOARD_TOKEN?.trim()) return 'CROWCLAW_DASHBOARD_TOKEN';
  if (env.CROWCLAW_OIDC_ISSUER?.trim()) return 'CROWCLAW_OIDC_ISSUER';
  return null;
}

const FUNNEL_REFUSAL = [
  'Refusing to enable Funnel: neither CROWCLAW_DASHBOARD_TOKEN nor CROWCLAW_OIDC_ISSUER is set.',
  '',
  'Why: Funnel publishes CrowClaw on the public internet. tailscaled forwards every',
  'Funnel request to CrowClaw from 127.0.0.1, so the runtime would treat anonymous',
  'internet visitors as local callers. Funnel requests also carry no Tailscale identity',
  'headers, so CROWCLAW_AUTH_TAILSCALE=1 cannot authenticate them.',
  '',
  'Set CROWCLAW_DASHBOARD_TOKEN (or configure OIDC, see docs/auth-sso.md) for both this',
  'shell and the running server, then retry. For tailnet-only access, drop --funnel.',
].join('\n');

export function renderTailnetHelp(): string {
  return [
    'Usage: crowclaw tailnet <command> [options]',
    '',
    'Commands:',
    '  status              Tailnet, MagicDNS name, IPs, serve/funnel state, CrowClaw exposure',
    '  serve               Expose CrowClaw over tailnet HTTPS with `tailscale serve --bg`',
    '  unserve             Remove the `tailscale serve` handler for an HTTPS port',
    '  whois <ip[:port]>   Show the Tailscale user and node behind a tailnet address',
    '  help                Show this help',
    '',
    'Options:',
    '  --port N            Local CrowClaw port (default: $PORT or 3117)',
    '  --https N           Tailnet HTTPS port for serve/unserve (default: 443)',
    '  --funnel            serve: publish on the public internet via Funnel',
    '                      (requires CROWCLAW_DASHBOARD_TOKEN or CROWCLAW_OIDC_ISSUER;',
    '                      Funnel ports: 443, 8443, 10000)',
    '  --dry-run           serve/unserve: print the tailscale command without running it',
    '  --json              status/whois: machine-readable output',
    '',
    'Environment:',
    '  CROWCLAW_TAILSCALE_SOCKET  tailscaled LocalAPI socket (default /var/run/tailscale/tailscaled.sock)',
    '  CROWCLAW_TAILSCALE_BIN     tailscale CLI used as fallback (default: tailscale on PATH)',
    '',
    'See docs/deployment-tailscale.md.',
  ].join('\n');
}

function row(label: string, value: string): string {
  return `  ${label.padEnd(16)} ${value}`;
}

function describeEndpoint(endpoint: TailscaleServeEndpoint): string {
  const where = endpoint.url || `tcp :${endpoint.port}`;
  const targets = endpoint.tcpForward
    ? [`-> ${endpoint.tcpForward}`]
    : endpoint.handlers.map((h) => `${h.mount} -> ${h.kind === 'proxy' ? h.target : `${h.kind} ${h.target}`.trim()}`);
  const flags = [
    endpoint.funnel ? 'FUNNEL' : '',
    endpoint.service ? endpoint.service : '',
    endpoint.foreground ? 'foreground' : '',
  ].filter(Boolean);
  return `${where} ${targets.join(', ')}${flags.length ? ` [${flags.join(', ')}]` : ''}`.trim();
}

interface Exposure {
  exposed: boolean;
  funnel: boolean;
  url?: string;
  endpoints: TailscaleServeEndpoint[];
}

function endpointTargetsPort(mod: TailscaleModule, endpoint: TailscaleServeEndpoint, port: number): boolean {
  return mod.findServeEndpointsForPort({ endpoints: [endpoint], funnelEnabled: endpoint.funnel, empty: false }, port).length > 0;
}

function exposureFor(mod: TailscaleModule, summary: TailscaleServeSummary | null, port: number): Exposure {
  if (!summary) return { exposed: false, funnel: false, endpoints: [] };
  const endpoints = mod.findServeEndpointsForPort(summary, port);
  const preferred = endpoints.find((e) => e.url && !e.service && !e.foreground) ?? endpoints.find((e) => e.url);
  return {
    exposed: endpoints.length > 0,
    funnel: endpoints.some((e) => e.funnel),
    ...(preferred?.url ? { url: preferred.url } : {}),
    endpoints,
  };
}

function unreachableMessage(client: TailnetClientLike): string {
  const detail = client.lastProbe?.().error;
  return `Tailscale is not reachable${client.socketPath ? ` (LocalAPI ${client.socketPath}, CLI fallback)` : ''}${detail ? `: ${detail}` : ''}.\n`
    + 'Is Tailscale installed and running? Set CROWCLAW_TAILSCALE_SOCKET or CROWCLAW_TAILSCALE_BIN if it lives elsewhere.';
}

async function tailnetStatus(args: string[], deps: Required<Pick<TailnetCommandDeps, 'env'>> & TailnetCommandDeps, mod: TailscaleModule): Promise<TailnetCommandResult> {
  const flags = parseFlags(args, ['port'], ['json']);
  if (flags.error) return { exitCode: 1, output: `error: ${flags.error}\n\n${renderTailnetHelp()}` };
  const portResult = parsePort(flags.values.port, defaultLocalPort(deps.env), '--port');
  if ('error' in portResult) return { exitCode: 1, output: `error: ${portResult.error}` };
  const port = portResult.port;
  const client = deps.client;
  if (!client) return { exitCode: 1, output: 'Tailscale LocalAPI client unavailable.' };

  const status = await client.status();
  if (!status) return { exitCode: 1, output: unreachableMessage(client) };
  const serve = status.backendState === 'Running' && client.serveConfig ? await client.serveConfig() : null;
  const serveError = serve === null && status.backendState === 'Running' ? client.lastProbe?.().error : undefined;
  const exposure = exposureFor(mod, serve, port);

  if (flags.bools.has('json')) {
    return {
      exitCode: 0,
      output: JSON.stringify({
        status,
        serve,
        crowclaw: { port, exposed: exposure.exposed, funnel: exposure.funnel, url: exposure.url ?? null },
      }, null, 2),
    };
  }

  const lines: string[] = ['Tailscale'];
  lines.push(row('Backend:', status.backendState + (status.authUrl ? ` (log in: ${status.authUrl})` : '')));
  if (status.tailnetName) lines.push(row('Tailnet:', status.tailnetName));
  if (status.magicDnsSuffix || status.magicDnsEnabled !== undefined) {
    lines.push(row('MagicDNS:', `${status.magicDnsEnabled === false ? 'off' : 'on'}${status.magicDnsSuffix ? ` (${status.magicDnsSuffix})` : ''}`));
  }
  lines.push(row('Machine:', status.self.dnsName ?? status.self.hostName ?? '(unknown)'));
  lines.push(row('Tailscale IPs:', status.self.tailscaleIPs.join(', ') || '(none)'));
  if (status.self.tags?.length) lines.push(row('Tags:', status.self.tags.join(', ')));
  lines.push(row('HTTPS certs:', status.certDomains?.length ? `available (${status.certDomains.join(', ')})` : 'not enabled (admin console > DNS > HTTPS Certificates)'));

  if (status.backendState !== 'Running') {
    lines.push('');
    lines.push('tailscaled is not connected; run `tailscale up` (or log in through the app) first.');
    return { exitCode: 1, output: lines.join('\n') };
  }

  if (!serve) {
    lines.push(row('Serve:', `unknown${serveError ? ` (${serveError})` : ''}`));
  } else if (serve.empty) {
    lines.push(row('Serve:', 'not configured'));
  } else {
    serve.endpoints.forEach((endpoint, index) => {
      lines.push(row(index === 0 ? 'Serve:' : '', describeEndpoint(endpoint)));
    });
  }
  lines.push(row('Funnel:', serve?.funnelEnabled ? `ON for ${serve.endpoints.filter((e) => e.funnel).map((e) => e.url || `:${e.port}`).join(', ')} (public internet)` : serve ? 'off' : 'unknown'));

  lines.push('');
  if (exposure.exposed) {
    const scope = exposure.funnel ? 'PUBLIC internet via Funnel' : 'tailnet only, via tailscale serve';
    lines.push(`CrowClaw :${port} is exposed (${scope})${exposure.url ? ` at ${exposure.url}/` : ''}`);
  } else if (serve) {
    lines.push(`CrowClaw :${port} is not exposed by tailscale serve. Run: crowclaw tailnet serve --port ${port}`);
  }
  return { exitCode: 0, output: lines.join('\n') };
}

async function tailnetServe(args: string[], deps: Required<Pick<TailnetCommandDeps, 'env' | 'run' | 'log'>> & TailnetCommandDeps, mod: TailscaleModule): Promise<TailnetCommandResult> {
  const flags = parseFlags(args, ['port', 'https'], ['funnel', 'dry-run']);
  if (flags.error) return { exitCode: 1, output: `error: ${flags.error}\n\n${renderTailnetHelp()}` };
  const portResult = parsePort(flags.values.port, defaultLocalPort(deps.env), '--port');
  if ('error' in portResult) return { exitCode: 1, output: `error: ${portResult.error}` };
  const httpsResult = parsePort(flags.values.https, DEFAULT_HTTPS_PORT, '--https');
  if ('error' in httpsResult) return { exitCode: 1, output: `error: ${httpsResult.error}` };
  const port = portResult.port;
  const https = httpsResult.port;
  const funnel = flags.bools.has('funnel');
  const dryRun = flags.bools.has('dry-run');
  const env = deps.env;

  if (funnel && !FUNNEL_PORTS.has(https)) {
    return { exitCode: 1, output: `error: Funnel only supports HTTPS ports 443, 8443 and 10000 (got --https ${https}).` };
  }
  if (funnel && !funnelAuthGuard(env)) {
    return { exitCode: 1, output: FUNNEL_REFUSAL };
  }

  const bin = env.CROWCLAW_TAILSCALE_BIN?.trim() || 'tailscale';
  const tsArgs = buildTailscaleServeArgs({ port, https, funnel });
  const commandLine = `${bin} ${tsArgs.join(' ')}`;
  const warnings: string[] = [];
  if (isTruthy(env.CROWCLAW_BIND_TAILNET_ONLY)) {
    warnings.push('CROWCLAW_BIND_TAILNET_ONLY=1 is set: CrowClaw would listen on its tailnet IP, but tailscale serve proxies to 127.0.0.1. Unset it so CrowClaw binds loopback.');
  }

  const status = deps.client ? await deps.client.status() : null;
  if (status && status.backendState !== 'Running') {
    const message = `tailscaled is ${status.backendState}; run \`tailscale up\` first.`;
    if (!dryRun) return { exitCode: 1, output: `error: ${message}` };
    warnings.push(message);
  }
  if (status?.backendState === 'Running' && !status.certDomains?.length) {
    warnings.push('HTTPS certificates are not enabled for this tailnet; tailscale will print a link to enable them (admin console > DNS > HTTPS Certificates).');
  }
  if (status?.backendState === 'Running' && deps.client?.serveConfig) {
    const current = await deps.client.serveConfig();
    const clash = current?.endpoints.find((e) => e.port === https && !e.service && !e.foreground && !endpointTargetsPort(mod, e, port));
    if (clash) warnings.push(`HTTPS port ${https} already serves ${describeEndpoint(clash)}; tailscale may refuse or replace it.`);
  }

  const url = machineUrl(status?.self.dnsName, https) ?? `https://<machine>.<tailnet>.ts.net${https === DEFAULT_HTTPS_PORT ? '' : `:${https}`}`;
  const header = warnings.map((w) => `warning: ${w}`);

  if (dryRun) {
    return {
      exitCode: 0,
      output: [...header, `Would run: ${commandLine}`, `CrowClaw would be reachable at ${url}/ (${funnel ? 'PUBLIC internet via Funnel' : 'tailnet only'}).`].join('\n'),
    };
  }

  for (const line of header) deps.log(line);
  deps.log(`Running: ${commandLine}`);
  // Long timeout: tailscale may wait for the operator to enable HTTPS/Funnel via a printed link.
  const result = await deps.run(bin, tsArgs, { timeoutMs: 300_000, echo: true });
  if (result.status !== 0) {
    const detail = firstLine(result.stderr) || result.error || `exit ${result.status ?? 'unknown'}`;
    return { exitCode: 1, output: `error: ${commandLine} failed: ${detail}` };
  }

  const lines = [
    funnel
      ? `CrowClaw is now PUBLIC on the internet at ${url}/ (Funnel). Keep ${funnelAuthGuard(env)} set on the server.`
      : `CrowClaw is now reachable on your tailnet at ${url}/`,
    '',
    'Next steps:',
    `  1. Keep CrowClaw on loopback port ${port}: crowclaw serve --port ${port} (no CROWCLAW_BIND_TAILNET_ONLY),`,
    '     or HOST=127.0.0.1 for scripts/docker-serve.mjs (Docker, launchd).',
    '  2. Trust Tailscale identity headers from serve: set CROWCLAW_AUTH_TAILSCALE=1 (docs/auth-sso.md).',
    '  3. Per-client rate limits: enable trustProxy and set CROWCLAW_TRUSTED_PROXIES=127.0.0.1,::1.',
    '  4. Verify: crowclaw tailnet status   (remove later: crowclaw tailnet unserve' + (https === DEFAULT_HTTPS_PORT ? ')' : ` --https ${https})`),
  ];
  return { exitCode: 0, output: lines.join('\n') };
}

async function tailnetUnserve(args: string[], deps: Required<Pick<TailnetCommandDeps, 'env' | 'run' | 'log'>> & TailnetCommandDeps): Promise<TailnetCommandResult> {
  const flags = parseFlags(args, ['https'], ['dry-run']);
  if (flags.error) return { exitCode: 1, output: `error: ${flags.error}\n\n${renderTailnetHelp()}` };
  const httpsResult = parsePort(flags.values.https, DEFAULT_HTTPS_PORT, '--https');
  if ('error' in httpsResult) return { exitCode: 1, output: `error: ${httpsResult.error}` };
  const https = httpsResult.port;
  const bin = deps.env.CROWCLAW_TAILSCALE_BIN?.trim() || 'tailscale';
  const tsArgs = buildTailscaleUnserveArgs({ https });
  const commandLine = `${bin} ${tsArgs.join(' ')}`;
  if (flags.bools.has('dry-run')) return { exitCode: 0, output: `Would run: ${commandLine}` };

  deps.log(`Running: ${commandLine}`);
  const result = await deps.run(bin, tsArgs, { timeoutMs: 30_000, echo: true });
  if (result.status !== 0) {
    const detail = firstLine(result.stderr) || result.error || `exit ${result.status ?? 'unknown'}`;
    return { exitCode: 1, output: `error: ${commandLine} failed: ${detail}` };
  }
  const lines = [`Removed the tailscale serve handler for HTTPS port ${https}.`];
  const after = deps.client?.serveConfig ? await deps.client.serveConfig() : null;
  const stillFunnel = after?.endpoints.find((e) => e.port === https && e.funnel);
  if (stillFunnel) {
    lines.push(`warning: Funnel is still enabled for ${stillFunnel.url || `:${https}`}; run: ${bin} funnel --https=${https} off`);
  }
  return { exitCode: 0, output: lines.join('\n') };
}

async function tailnetWhois(args: string[], deps: TailnetCommandDeps): Promise<TailnetCommandResult> {
  const flags = parseFlags(args, [], ['json']);
  if (flags.error) return { exitCode: 1, output: `error: ${flags.error}` };
  const addr = flags.positionals[0];
  if (!addr || flags.positionals.length > 1 || !/^[0-9a-f:.[\]]{2,64}$/i.test(addr)) {
    return { exitCode: 1, output: 'usage: crowclaw tailnet whois <ip[:port]> [--json]' };
  }
  const client = deps.client;
  if (!client?.whois) return { exitCode: 1, output: 'Tailscale LocalAPI client unavailable.' };
  const who = await client.whois(addr);
  if (!who) {
    const detail = client.lastProbe?.().error;
    const reason = detail === 'not found' ? 'not a tailnet peer' : detail ?? 'tailscaled unreachable';
    return { exitCode: 1, output: `No Tailscale identity for ${addr} (${reason}).` };
  }
  if (flags.bools.has('json')) return { exitCode: 0, output: JSON.stringify(who, null, 2) };
  const lines = [
    row('Login:', who.login || '(unknown)'),
    row('Name:', who.displayName || '(unknown)'),
    row('Node:', who.nodeName || '(unknown)'),
    row('Tags:', who.tags.length ? who.tags.join(', ') : '(none)'),
  ];
  if (who.addresses?.length) lines.push(row('Addresses:', who.addresses.join(', ')));
  if (who.capMap) lines.push(row('Capabilities:', Object.keys(who.capMap).join(', ')));
  return { exitCode: 0, output: lines.join('\n') };
}

/** Entry point for `crowclaw tailnet <subcommand> [...args]`. Never throws. */
export async function runTailnetCommand(
  subcommand: string | undefined,
  args: string[] = [],
  deps: TailnetCommandDeps = {},
): Promise<TailnetCommandResult> {
  const sub = (subcommand ?? 'status').toLowerCase();
  const wantsHelp = (value: string) => value === 'help' || value === '--help' || value === '-h';
  if (wantsHelp(sub) || args.some((a) => a === '--help' || a === '-h')) return { exitCode: 0, output: renderTailnetHelp() };
  if (!['status', 'serve', 'unserve', 'whois'].includes(sub)) {
    return { exitCode: 1, output: `Unknown tailnet command: ${subcommand}\n\n${renderTailnetHelp()}` };
  }
  try {
    const env = deps.env ?? process.env;
    const mod = await loadTailscaleModule();
    if (!mod) return { exitCode: 1, output: 'Tailscale support unavailable: @crowclaw/runtime-node is not built.' };
    const client = deps.client === undefined ? mod.createTailscaleClient({ env }) : deps.client;
    const resolved = { ...deps, env, client, run: deps.run ?? defaultTailnetRunner, log: deps.log ?? (() => {}) };
    switch (sub) {
      case 'status': return await tailnetStatus(args, resolved, mod);
      case 'serve': return await tailnetServe(args, resolved, mod);
      case 'unserve': return await tailnetUnserve(args, resolved);
      default: return await tailnetWhois(args, resolved);
    }
  } catch (err: unknown) {
    return { exitCode: 1, output: `error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

// ---------------------------------------------------------------------------
// Doctor
// ---------------------------------------------------------------------------

/** Structurally identical to `DoctorCheckResult` in index.ts (kept local to avoid an import cycle). */
export interface TailnetDoctorCheck {
  name: string;
  status: 'ok' | 'warn' | 'error';
  detail: string;
}

export interface TailnetDoctorOptions {
  env?: Env;
  client?: TailnetClientLike | null;
  /** Local CrowClaw port to look for in serve config. Default: $PORT or 3117. */
  port?: number;
  /** Host CrowClaw binds. Default: CROWCLAW_HOST, then HOST. */
  bindHost?: string;
  /** Is the tailscale CLI installed? Default: `tailscale version` succeeds. */
  cliInstalled?: () => Promise<boolean>;
}

export interface TailnetDoctorResult {
  checks: TailnetDoctorCheck[];
  issues: string[];
}

/**
 * Tailscale section of `crowclaw doctor`. Tailscale is optional: without any
 * tailnet setting, a missing install is reported as ok. Incoherent settings
 * (tailnet bind with tailscaled down, identity-header trust on a non-loopback
 * bind, Funnel without app auth) become issues.
 */
export async function runTailnetDoctorChecks(options: TailnetDoctorOptions = {}): Promise<TailnetDoctorResult> {
  const env = options.env ?? process.env;
  const checks: TailnetDoctorCheck[] = [];
  const issues: string[] = [];
  const port = options.port ?? defaultLocalPort(env);
  const bindTailnet = isTruthy(env.CROWCLAW_BIND_TAILNET_ONLY);
  const authTailscale = isTruthy(env.CROWCLAW_AUTH_TAILSCALE);
  const configured = bindTailnet || authTailscale;
  const bindHost = options.bindHost ?? env.CROWCLAW_HOST ?? env.HOST;
  const appAuth = funnelAuthGuard(env);
  const mod = await loadTailscaleModule();
  const client = options.client === undefined ? (mod ? mod.createTailscaleClient({ env }) : null) : options.client;

  // Identity headers from serve are only meaningful when the sole loopback peer is tailscaled.
  if (authTailscale && (bindTailnet || (bindHost !== undefined && !isLoopbackHost(bindHost)))) {
    const where = bindTailnet ? 'the tailnet address (CROWCLAW_BIND_TAILNET_ONLY=1)' : bindHost;
    checks.push({ name: 'Tailnet auth', status: 'error', detail: `CROWCLAW_AUTH_TAILSCALE=1 but bound to ${where}` });
    issues.push(`Tailnet: CROWCLAW_AUTH_TAILSCALE=1 needs CrowClaw bound to 127.0.0.1 behind tailscale serve; bound to ${where}, peers reach it directly and identity headers cannot be trusted`);
  }

  const status = client ? await client.status().catch(() => null) : null;
  if (!status) {
    const reason = client?.lastProbe?.().error;
    // A socket that exists but refuses us still proves tailscaled is installed.
    const daemonTrace = Boolean(reason && /ECONNREFUSED|EACCES|EPERM|timeout|HTTP \d/.test(reason));
    const installed = daemonTrace || await (options.cliInstalled ?? (() => tailscaleCliInstalled(env)))().catch(() => false);
    if (!installed) {
      checks.push({ name: 'Tailscale', status: configured ? 'error' : 'ok', detail: configured ? 'not installed' : 'not installed (optional)' });
    } else {
      checks.push({ name: 'Tailscale', status: configured ? 'error' : 'warn', detail: `installed, tailscaled not reachable${reason ? ` (${reason})` : ''}` });
    }
    if (bindTailnet) {
      issues.push(`Tailnet: CROWCLAW_BIND_TAILNET_ONLY=1 but Tailscale is unavailable; serve will bind 127.0.0.1 only${isTruthy(env.CROWCLAW_TAILNET_STRICT) ? ' (or refuse to start with CROWCLAW_TAILNET_STRICT=1)' : ''}`);
    } else if (authTailscale) {
      issues.push('Tailnet: CROWCLAW_AUTH_TAILSCALE=1 but Tailscale is unavailable; no identity headers will arrive');
    }
    return { checks, issues };
  }

  const running = status.backendState === 'Running';
  const selfName = status.self.dnsName ?? status.self.hostName ?? 'this node';
  if (running) {
    checks.push({ name: 'Tailscale', status: 'ok', detail: `Running as ${selfName}${status.self.tailscaleIPs[0] ? ` (${status.self.tailscaleIPs[0]})` : ''}` });
  } else {
    checks.push({ name: 'Tailscale', status: configured ? 'error' : 'warn', detail: `backend ${status.backendState}${status.backendState === 'NeedsLogin' ? ' (run `tailscale up`)' : ''}` });
    if (bindTailnet) issues.push(`Tailnet: CROWCLAW_BIND_TAILNET_ONLY=1 but tailscaled is ${status.backendState}; serve will bind 127.0.0.1 only`);
    if (authTailscale) issues.push(`Tailnet: CROWCLAW_AUTH_TAILSCALE=1 but tailscaled is ${status.backendState}`);
    return { checks, issues };
  }

  const serve = client?.serveConfig ? await client.serveConfig().catch(() => null) : null;
  const exposure = mod ? exposureFor(mod, serve, port) : { exposed: false, funnel: false, endpoints: [] as TailscaleServeEndpoint[] };
  const usesServe = exposure.exposed || authTailscale;

  const httpsOk = Boolean(status.certDomains?.length);
  const magicOff = status.magicDnsEnabled === false;
  checks.push({
    name: '  MagicDNS/HTTPS',
    status: httpsOk && !magicOff ? 'ok' : usesServe ? 'warn' : 'ok',
    detail: magicOff
      ? 'MagicDNS off (enable it in the admin console)'
      : httpsOk ? `cert available for ${status.certDomains!.join(', ')}` : 'HTTPS certificates not enabled (needed by tailscale serve --https)',
  });

  if (!serve) {
    checks.push({ name: '  Tailscale serve', status: 'warn', detail: `could not read serve config${client?.lastProbe?.().error ? ` (${client.lastProbe!().error})` : ''}` });
  } else if (exposure.exposed) {
    checks.push({ name: '  Tailscale serve', status: 'ok', detail: exposure.endpoints.map(describeEndpoint).join('; ') });
  } else {
    const other = serve.empty ? 'not configured' : `configured, but nothing proxies to 127.0.0.1:${port}`;
    checks.push({ name: '  Tailscale serve', status: authTailscale ? 'warn' : 'ok', detail: other });
    if (authTailscale) issues.push(`Tailnet: CROWCLAW_AUTH_TAILSCALE=1 but tailscale serve does not proxy to 127.0.0.1:${port}; run \`crowclaw tailnet serve --port ${port}\``);
  }

  if (exposure.funnel) {
    const publicUrl = exposure.endpoints.find((e) => e.funnel)?.url;
    checks.push({ name: '  Tailscale funnel', status: appAuth ? 'warn' : 'error', detail: `CrowClaw is PUBLIC via Funnel${publicUrl ? ` at ${publicUrl}` : ''}${appAuth ? ` (auth: ${appAuth})` : ' with no app auth'}` });
    if (!appAuth) issues.push('Tailnet: Funnel exposes CrowClaw to the internet without CROWCLAW_DASHBOARD_TOKEN or CROWCLAW_OIDC_ISSUER; set one or run `crowclaw tailnet unserve`');
  } else if (serve?.funnelEnabled) {
    checks.push({ name: '  Tailscale funnel', status: 'ok', detail: `on for ${serve.endpoints.filter((e) => e.funnel).map((e) => e.url || `:${e.port}`).join(', ')} (not CrowClaw)` });
  } else if (serve) {
    checks.push({ name: '  Tailscale funnel', status: 'ok', detail: 'off' });
  }

  if (exposure.exposed && bindTailnet) {
    issues.push(`Tailnet: tailscale serve proxies to 127.0.0.1:${port}, but CROWCLAW_BIND_TAILNET_ONLY=1 binds the tailnet address; unset it so serve can connect`);
  }
  if (exposure.exposed && !appAuth && !authTailscale) {
    // serve connects from loopback, so the runtime's "local caller" shortcuts apply to every tailnet peer.
    issues.push('Tailnet: tailscale serve forwards tailnet peers from 127.0.0.1 and no auth is configured; set CROWCLAW_DASHBOARD_TOKEN or CROWCLAW_AUTH_TAILSCALE=1');
  }
  return { checks, issues };
}

async function tailscaleCliInstalled(env: Env): Promise<boolean> {
  const bin = env.CROWCLAW_TAILSCALE_BIN?.trim() || 'tailscale';
  const result = await defaultTailnetRunner(bin, ['version'], { timeoutMs: 3000 });
  return result.status === 0;
}
