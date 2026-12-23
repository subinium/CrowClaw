/**
 * Tailscale LocalAPI client (Node only).
 *
 * Talks to tailscaled over its unix socket (`/localapi/v0/*`) and falls back
 * to the `tailscale` CLI's `--json` output when the socket is unavailable,
 * which is the normal case for the macOS GUI app. Every method resolves to
 * `null` on failure and never throws, so callers (doctor, `crowclaw tailnet`,
 * bind-host resolution, identity lookups) can treat Tailscale as optional.
 *
 * Import through the `@crowclaw/runtime-node/tailscale` subpath so the
 * Cloudflare runtime and the CLI's cold paths never load node:http for it.
 */

import { request as httpRequest } from 'node:http';
import { execFile } from 'node:child_process';

export const DEFAULT_TAILSCALE_SOCKET_PATH = '/var/run/tailscale/tailscaled.sock';
/** tailscaled rejects LocalAPI requests whose Host is not this name (DNS-rebinding guard). */
export const TAILSCALE_LOCALAPI_HOST = 'local-tailscaled.sock';

const DEFAULT_LOCALAPI_TIMEOUT_MS = 1500;
const DEFAULT_CLI_TIMEOUT_MS = 4000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface TailscaleSelf {
  /** MagicDNS FQDN without the trailing dot, e.g. `crowbox.tail1234.ts.net`. */
  dnsName?: string;
  hostName?: string;
  tailscaleIPs: string[];
  tags?: string[];
  online?: boolean;
}

export interface TailscaleStatus {
  /** tailscaled backend state: Running, NeedsLogin, NeedsMachineAuth, Stopped, Starting, NoState. */
  backendState: string;
  self: TailscaleSelf;
  /** MagicDNS suffix without the trailing dot, e.g. `tail1234.ts.net`. */
  magicDnsSuffix?: string;
  magicDnsEnabled?: boolean;
  tailnetName?: string;
  /** Names `tailscale cert` / serve can obtain certificates for. Empty or absent when HTTPS is off. */
  certDomains?: string[];
  version?: string;
  authUrl?: string;
  health?: string[];
}

export interface TailscaleWhois {
  /** Login of the owning user; `tagged-devices` for tagged nodes. */
  login: string;
  displayName: string;
  /** Node MagicDNS name without the trailing dot. */
  nodeName: string;
  tags: string[];
  tagged: boolean;
  nodeId?: string;
  addresses?: string[];
  /** Peer capability map granted to this node by the tailnet policy (app capabilities). */
  capMap?: Record<string, unknown[]>;
}

export type TailscaleServeHandlerKind = 'proxy' | 'path' | 'text' | 'redirect' | 'unknown';

export interface TailscaleServeHandler {
  mount: string;
  kind: TailscaleServeHandlerKind;
  target: string;
}

export interface TailscaleServeEndpoint {
  scheme: 'https' | 'http' | 'tcp' | 'tls-terminated-tcp';
  /** MagicDNS name (or service name) the endpoint is published on; empty for bare TCP forwards. */
  host: string;
  port: number;
  /** Externally reachable base URL, e.g. `https://crowbox.tail1234.ts.net`. Empty for TCP forwards. */
  url: string;
  handlers: TailscaleServeHandler[];
  /** True when Funnel publishes this endpoint on the public internet. */
  funnel: boolean;
  /** Raw TCP forward target for `--tcp` / `--tls-terminated-tcp`. */
  tcpForward?: string;
  /** Tailscale Service name (`svc:<name>`) when the endpoint belongs to one. */
  service?: string;
  /** True for foreground (non `--bg`) sessions, which vanish when that CLI exits. */
  foreground?: boolean;
}

export interface TailscaleServeSummary {
  endpoints: TailscaleServeEndpoint[];
  funnelEnabled: boolean;
  empty: boolean;
}

export interface TailscaleExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

export type TailscaleExecFile = (
  file: string,
  args: string[],
  options: { timeoutMs: number },
) => Promise<TailscaleExecResult>;

export interface TailscaleClientOptions {
  /** Explicit LocalAPI socket. Defaults to CROWCLAW_TAILSCALE_SOCKET, then the platform default. */
  socketPath?: string;
  env?: Record<string, string | undefined>;
  platform?: string;
  /** Per-request LocalAPI timeout. Default 1500 ms. */
  timeoutMs?: number;
  /** CLI fallback timeout. Default 4000 ms. */
  cliTimeoutMs?: number;
  /** CLI binary. Defaults to CROWCLAW_TAILSCALE_BIN, then `tailscale` on PATH. */
  cliPath?: string;
  /** Disable the CLI fallback (LocalAPI only). Default true (fallback on). */
  cliFallback?: boolean;
  /** Process seam for tests. */
  execFile?: TailscaleExecFile;
}

export interface TailscaleProbeInfo {
  source?: 'localapi' | 'cli';
  error?: string;
}

export interface TailscaleClient {
  readonly socketPath: string;
  status(): Promise<TailscaleStatus | null>;
  whois(addr: string): Promise<TailscaleWhois | null>;
  serveConfig(): Promise<TailscaleServeSummary | null>;
  /** Source of the last successful call, or the reason the last call failed. */
  lastProbe(): TailscaleProbeInfo;
}

// ---------------------------------------------------------------------------
// Pure helpers and parsers (no I/O; unit-tested with fixtures)
// ---------------------------------------------------------------------------

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
}

function stripTrailingDot(value: string | undefined): string | undefined {
  return value ? value.replace(/\.$/, '') : value;
}

export function resolveTailscaleSocketPath(options: { env?: Record<string, string | undefined>; platform?: string } = {}): string {
  const explicit = options.env?.CROWCLAW_TAILSCALE_SOCKET?.trim();
  if (explicit) return explicit;
  const platform = options.platform ?? process.platform;
  // Matches tailscale's paths.DefaultTailscaledSocket(). The macOS GUI app has
  // no such socket; the CLI fallback covers it.
  if (platform === 'darwin' || platform === 'freebsd' || platform === 'openbsd') return '/var/run/tailscaled.socket';
  return DEFAULT_TAILSCALE_SOCKET_PATH;
}

/** Parse ipnstate.Status from `/localapi/v0/status` or `tailscale status --json`. */
export function parseTailscaleStatus(json: unknown): TailscaleStatus | null {
  const root = asObject(json);
  if (!root) return null;
  const backendState = asString(root.BackendState);
  if (!backendState) return null;
  const self = asObject(root.Self) ?? {};
  const tailnet = asObject(root.CurrentTailnet);
  const selfIps = asStringArray(self.TailscaleIPs) ?? asStringArray(root.TailscaleIPs) ?? [];
  const tags = asStringArray(self.Tags);
  const certDomains = asStringArray(root.CertDomains);
  const health = asStringArray(root.Health);
  const magicDnsSuffix = stripTrailingDot(asString(tailnet?.MagicDNSSuffix) ?? asString(root.MagicDNSSuffix));
  return {
    backendState,
    self: {
      ...(asString(self.DNSName) ? { dnsName: stripTrailingDot(asString(self.DNSName)) } : {}),
      ...(asString(self.HostName) ? { hostName: asString(self.HostName) } : {}),
      tailscaleIPs: selfIps,
      ...(tags && tags.length > 0 ? { tags } : {}),
      ...(typeof self.Online === 'boolean' ? { online: self.Online } : {}),
    },
    ...(magicDnsSuffix ? { magicDnsSuffix } : {}),
    ...(typeof tailnet?.MagicDNSEnabled === 'boolean' ? { magicDnsEnabled: tailnet.MagicDNSEnabled } : {}),
    ...(asString(tailnet?.Name) ? { tailnetName: asString(tailnet?.Name) } : {}),
    ...(certDomains ? { certDomains: certDomains.map((d) => stripTrailingDot(d)!) } : {}),
    ...(asString(root.Version) ? { version: asString(root.Version) } : {}),
    ...(asString(root.AuthURL) ? { authUrl: asString(root.AuthURL) } : {}),
    ...(health && health.length > 0 ? { health } : {}),
  };
}

/** Parse apitype.WhoIsResponse from `/localapi/v0/whois` or `tailscale whois --json`. */
export function parseTailscaleWhois(json: unknown): TailscaleWhois | null {
  const root = asObject(json);
  if (!root) return null;
  const node = asObject(root.Node);
  const profile = asObject(root.UserProfile);
  if (!node && !profile) return null;
  const tags = asStringArray(node?.Tags) ?? [];
  const addresses = asStringArray(node?.Addresses);
  const capMapRaw = asObject(root.CapMap);
  let capMap: Record<string, unknown[]> | undefined;
  if (capMapRaw) {
    capMap = {};
    for (const [cap, values] of Object.entries(capMapRaw)) {
      capMap[cap] = Array.isArray(values) ? values : [];
    }
  }
  const nodeId = asString(node?.StableID) ?? (typeof node?.ID === 'number' ? String(node.ID) : asString(node?.ID));
  return {
    login: asString(profile?.LoginName) ?? '',
    displayName: asString(profile?.DisplayName) ?? '',
    nodeName: stripTrailingDot(asString(node?.Name)) ?? asString(node?.ComputedName) ?? '',
    tags,
    tagged: tags.length > 0,
    ...(nodeId ? { nodeId } : {}),
    ...(addresses && addresses.length > 0 ? { addresses } : {}),
    ...(capMap && Object.keys(capMap).length > 0 ? { capMap } : {}),
  };
}

function splitHostPort(hostPort: string): { host: string; port: number } | null {
  const idx = hostPort.lastIndexOf(':');
  if (idx <= 0) return null;
  const port = Number(hostPort.slice(idx + 1));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host: hostPort.slice(0, idx).replace(/^\[|\]$/g, ''), port };
}

function describeHandler(mount: string, raw: unknown): TailscaleServeHandler {
  const handler = asObject(raw) ?? {};
  const proxy = asString(handler.Proxy);
  if (proxy) return { mount, kind: 'proxy', target: proxy };
  const path = asString(handler.Path);
  if (path) return { mount, kind: 'path', target: path };
  const redirect = asString(handler.Redirect);
  if (redirect) return { mount, kind: 'redirect', target: redirect };
  if (typeof handler.Text === 'string') return { mount, kind: 'text', target: handler.Text };
  return { mount, kind: 'unknown', target: '' };
}

function baseUrl(scheme: 'https' | 'http', host: string, port: number): string {
  const defaultPort = scheme === 'https' ? 443 : 80;
  return `${scheme}://${host}${port === defaultPort ? '' : `:${port}`}`;
}

function collectServeEndpoints(
  config: JsonObject,
  allowFunnel: JsonObject,
  out: TailscaleServeEndpoint[],
  context: { service?: string; foreground?: boolean },
): void {
  const tcp = asObject(config.TCP) ?? {};
  const web = asObject(config.Web) ?? {};
  const webPorts = new Set<number>();

  for (const [hostPort, rawWeb] of Object.entries(web)) {
    const hp = splitHostPort(hostPort);
    if (!hp) continue;
    webPorts.add(hp.port);
    const tcpHandler = asObject(tcp[String(hp.port)]);
    const scheme: 'https' | 'http' = tcpHandler?.HTTP === true && tcpHandler?.HTTPS !== true ? 'http' : 'https';
    const handlers = Object.entries(asObject(asObject(rawWeb)?.Handlers) ?? {})
      .map(([mount, h]) => describeHandler(mount, h))
      .sort((a, b) => a.mount.localeCompare(b.mount));
    out.push({
      scheme,
      host: hp.host,
      port: hp.port,
      url: baseUrl(scheme, hp.host, hp.port),
      handlers,
      funnel: allowFunnel[hostPort] === true,
      ...(context.service ? { service: context.service } : {}),
      ...(context.foreground ? { foreground: true } : {}),
    });
  }

  for (const [portRaw, rawHandler] of Object.entries(tcp)) {
    const port = Number(portRaw);
    const handler = asObject(rawHandler);
    const forward = asString(handler?.TCPForward);
    if (!handler || !forward || webPorts.has(port)) continue;
    out.push({
      scheme: asString(handler.TerminateTLS) ? 'tls-terminated-tcp' : 'tcp',
      host: asString(handler.TerminateTLS) ?? context.service ?? '',
      port,
      url: '',
      handlers: [],
      funnel: Object.entries(allowFunnel).some(([hp, on]) => on === true && splitHostPort(hp)?.port === port),
      tcpForward: forward,
      ...(context.service ? { service: context.service } : {}),
      ...(context.foreground ? { foreground: true } : {}),
    });
  }
}

/** Summarize ipn.ServeConfig from `/localapi/v0/serve-config` or `tailscale serve status --json`. */
export function parseTailscaleServeConfig(json: unknown): TailscaleServeSummary {
  const root = asObject(json);
  const endpoints: TailscaleServeEndpoint[] = [];
  if (root) {
    const allowFunnel = asObject(root.AllowFunnel) ?? {};
    collectServeEndpoints(root, allowFunnel, endpoints, {});
    for (const [name, svc] of Object.entries(asObject(root.Services) ?? {})) {
      const svcObj = asObject(svc);
      if (svcObj) collectServeEndpoints(svcObj, allowFunnel, endpoints, { service: name });
    }
    for (const session of Object.values(asObject(root.Foreground) ?? {})) {
      const fg = asObject(session);
      if (!fg) continue;
      collectServeEndpoints(fg, { ...allowFunnel, ...(asObject(fg.AllowFunnel) ?? {}) }, endpoints, { foreground: true });
    }
  }
  endpoints.sort((a, b) => a.port - b.port || a.host.localeCompare(b.host));
  return {
    endpoints,
    funnelEnabled: endpoints.some((e) => e.funnel),
    empty: endpoints.length === 0,
  };
}

const LOOPBACK_TARGET_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '0.0.0.0', '::']);

/**
 * Parse a serve proxy target (`http://127.0.0.1:3117`, `localhost:3117`,
 * `3117`, `https+insecure://localhost:8443`) into host and port.
 */
export function parseServeProxyTarget(target: string): { host: string; port: number; local: boolean } | null {
  const trimmed = target.trim();
  if (!trimmed || trimmed.startsWith('unix:')) return null;
  if (/^\d+$/.test(trimmed)) {
    const port = Number(trimmed);
    return port > 0 && port <= 65535 ? { host: '127.0.0.1', port, local: true } : null;
  }
  const schemeMatch = trimmed.match(/^([a-z+]+):\/\//i);
  const scheme = schemeMatch?.[1]?.toLowerCase();
  const rest = schemeMatch ? trimmed.slice(schemeMatch[0].length) : trimmed;
  const authority = rest.split('/')[0] ?? '';
  let host: string;
  let portRaw: string | undefined;
  const v6 = authority.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (v6) {
    host = v6[1]!;
    portRaw = v6[2];
  } else {
    const idx = authority.lastIndexOf(':');
    host = idx >= 0 ? authority.slice(0, idx) : authority;
    portRaw = idx >= 0 ? authority.slice(idx + 1) : undefined;
  }
  const port = portRaw ? Number(portRaw) : scheme?.startsWith('https') ? 443 : 80;
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const lower = host.toLowerCase();
  return { host: lower, port, local: LOOPBACK_TARGET_HOSTS.has(lower) };
}

/** Endpoints whose proxy (or raw TCP forward) points at a loopback `port`. */
export function findServeEndpointsForPort(summary: TailscaleServeSummary, port: number): TailscaleServeEndpoint[] {
  return summary.endpoints.filter((endpoint) => {
    if (endpoint.tcpForward) {
      const t = parseServeProxyTarget(endpoint.tcpForward);
      if (t?.local && t.port === port) return true;
    }
    return endpoint.handlers.some((h) => {
      if (h.kind !== 'proxy') return false;
      const t = parseServeProxyTarget(h.target);
      return Boolean(t?.local && t.port === port);
    });
  });
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

interface LocalApiResponse {
  status: number;
  body: string;
}

function localApiGet(socketPath: string, path: string, timeoutMs: number): Promise<LocalApiResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const req = httpRequest({
      socketPath,
      path,
      method: 'GET',
      headers: { Host: TAILSCALE_LOCALAPI_HOST, Accept: 'application/json' },
    }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) {
          res.destroy();
          finish(() => reject(new Error('LocalAPI response too large')));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => finish(() => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf-8') })));
      res.on('error', (err) => finish(() => reject(err)));
    });
    // Covers connect + headers + body; a wedged tailscaled must not stall startup or doctor.
    const timer = setTimeout(() => {
      req.destroy();
      finish(() => reject(new Error(`LocalAPI timeout after ${timeoutMs}ms`)));
    }, timeoutMs);
    req.on('error', (err) => finish(() => reject(err)));
    req.end();
  });
}

export const defaultTailscaleExecFile: TailscaleExecFile = (file, args, options) =>
  new Promise((resolve) => {
    try {
      execFile(file, args, { timeout: options.timeoutMs, maxBuffer: MAX_RESPONSE_BYTES, encoding: 'utf-8', windowsHide: true }, (error, stdout, stderr) => {
        const code = (error as (Error & { code?: unknown }) | null)?.code;
        resolve({
          status: error ? (typeof code === 'number' ? code : null) : 0,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          ...(error ? { error: error.message } : {}),
        });
      });
    } catch (err: unknown) {
      resolve({ status: null, stdout: '', stderr: '', error: err instanceof Error ? err.message : String(err) });
    }
  });

function describeError(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    const e = err as { code: string; message?: string };
    return `${e.code}${e.message && !e.message.includes(e.code) ? `: ${e.message}` : ''}`;
  }
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export function createTailscaleClient(options: TailscaleClientOptions = {}): TailscaleClient {
  const env = options.env ?? process.env;
  const socketPath = options.socketPath ?? resolveTailscaleSocketPath({ env, platform: options.platform });
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCALAPI_TIMEOUT_MS;
  const cliTimeoutMs = options.cliTimeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
  const cliPath = options.cliPath ?? (env.CROWCLAW_TAILSCALE_BIN?.trim() || 'tailscale');
  const cliFallback = options.cliFallback !== false;
  const exec = options.execFile ?? defaultTailscaleExecFile;
  let probe: TailscaleProbeInfo = {};

  async function viaLocalApi(path: string): Promise<{ json: unknown } | { notFound: true } | { error: string }> {
    try {
      const res = await localApiGet(socketPath, path, timeoutMs);
      if (res.status === 404) return { notFound: true };
      if (res.status !== 200) return { error: `LocalAPI ${path.split('?')[0]} returned HTTP ${res.status}: ${res.body.trim().slice(0, 200)}` };
      return { json: JSON.parse(res.body) as unknown };
    } catch (err: unknown) {
      return { error: `LocalAPI ${socketPath}: ${describeError(err)}` };
    }
  }

  async function viaCli(args: string[]): Promise<{ json: unknown } | { error: string }> {
    const result = await exec(cliPath, args, { timeoutMs: cliTimeoutMs });
    if (result.status !== 0) {
      const detail = result.stderr.trim() || result.error || `exit ${result.status ?? 'unknown'}`;
      return { error: `${cliPath} ${args.join(' ')}: ${detail.split('\n')[0]}` };
    }
    try {
      return { json: JSON.parse(result.stdout) as unknown };
    } catch {
      return { error: `${cliPath} ${args.join(' ')}: output was not JSON` };
    }
  }

  async function query<T>(
    path: string,
    cliArgs: string[],
    parse: (json: unknown) => T | null,
    opts: { notFoundIsFinal?: boolean } = {},
  ): Promise<T | null> {
    try {
      const local = await viaLocalApi(path);
      if ('json' in local) {
        const parsed = parse(local.json);
        probe = parsed === null ? { source: 'localapi', error: 'unrecognized LocalAPI response' } : { source: 'localapi' };
        return parsed;
      }
      if ('notFound' in local && opts.notFoundIsFinal) {
        probe = { source: 'localapi', error: 'not found' };
        return null;
      }
      const localError = 'error' in local ? local.error : 'not found';
      if (!cliFallback) {
        probe = { error: localError };
        return null;
      }
      const cli = await viaCli(cliArgs);
      if ('json' in cli) {
        const parsed = parse(cli.json);
        probe = parsed === null ? { source: 'cli', error: 'unrecognized CLI output' } : { source: 'cli' };
        return parsed;
      }
      probe = { error: `${localError}; ${cli.error}` };
      return null;
    } catch (err: unknown) {
      probe = { error: describeError(err) };
      return null;
    }
  }

  return {
    socketPath,
    status: () => query('/localapi/v0/status?peers=false', ['status', '--json', '--peers=false'], parseTailscaleStatus),
    whois: (addr: string) => {
      const trimmed = addr.trim();
      if (!trimmed) {
        probe = { error: 'empty address' };
        return Promise.resolve(null);
      }
      return query(
        `/localapi/v0/whois?addr=${encodeURIComponent(trimmed)}`,
        ['whois', '--json', trimmed],
        parseTailscaleWhois,
        // 404 means "not a tailnet peer"; asking the CLI again cannot change that.
        { notFoundIsFinal: true },
      );
    },
    serveConfig: () => query('/localapi/v0/serve-config', ['serve', 'status', '--json'], parseTailscaleServeConfig),
    lastProbe: () => ({ ...probe }),
  };
}
