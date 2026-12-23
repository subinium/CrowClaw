// ---------------------------------------------------------------------------
// Node host adapter — serves a fetch-style runtime over node:http.
//
// Shared by `crowclaw serve`, scripts/docker-serve.mjs and
// scripts/serve-local.mjs so streaming, abort propagation, body caps,
// header fidelity, WebSocket upgrades and graceful shutdown behave the same
// everywhere. Contains no auth logic: `/ws` upgrades are decided by the
// runtime route (see `acceptNodeUpgrade` in websocket.ts).
// ---------------------------------------------------------------------------

import { createServer, STATUS_CODES, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket as NodeWebSocket } from 'ws';
import { markNodeUpgrade, takeNodeUpgradeDecision, WS_CLOSE, type WebSocketManager, type WsSocketLike } from './websocket.js';

export const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_WS_PAYLOAD_BYTES = 64 * 1024;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
const REMOTE_ADDR_HEADER = 'x-crowclaw-remote-addr';

export interface NodeHostRuntime {
  fetch(request: Request): Promise<Response>;
  wsManager?: Pick<WebSocketManager, 'addConnection' | 'stop'>;
  /** createNodeRuntime() exposes this; awaited during graceful shutdown. */
  shutdown?: (timeoutMs?: number) => Promise<unknown>;
  close?: () => void | Promise<void>;
}

export interface ServeNodeOptions {
  /** 0 picks an ephemeral port. Default 3117. */
  port?: number;
  /** Interface to bind. Default 127.0.0.1 — never all interfaces implicitly. */
  hostname?: string;
  /** Request body cap; larger bodies get 413. Default CROWCLAW_MAX_BODY_BYTES or 10 MiB. */
  maxBodyBytes?: number;
  /** Largest inbound WebSocket message; larger ones close with 1009. Default 64 KiB. */
  maxWsPayloadBytes?: number;
  /** Time to receive request headers. Default 30 s. */
  headersTimeoutMs?: number;
  /** Time to receive the whole request (not the response). Default 120 s. */
  requestTimeoutMs?: number;
  /** Idle keep-alive socket lifetime. Default 5 s. */
  keepAliveTimeoutMs?: number;
  /** Default graceful-shutdown budget for `close()`. Default 10 s. */
  shutdownTimeoutMs?: number;
  /** Call the runtime's shutdown()/close() from `close()`. Default true. */
  shutdownRuntime?: boolean;
  /**
   * Optional pre-handler (static assets, health probes). Return true when it
   * fully handled the request.
   */
  onRequest?: (req: IncomingMessage, res: ServerResponse) => boolean | Promise<boolean>;
  log?: (message: string) => void;
}

export interface NodeHostHandle {
  server: Server;
  wss: WebSocketServer;
  hostname: string;
  port: number;
  url: string;
  /** Requests currently being served (streams included). */
  inFlight(): number;
  /** Stop accepting, close sockets with 1001, drain in-flight requests, then force-close. Idempotent. */
  close(options?: { timeoutMs?: number }): Promise<void>;
}

export function resolveMaxBodyBytes(env: Record<string, string | undefined> = process.env): number {
  const raw = env.CROWCLAW_MAX_BODY_BYTES?.trim();
  if (!raw) return DEFAULT_MAX_BODY_BYTES;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_BODY_BYTES;
}

class BodyTooLargeError extends Error {
  constructor() {
    super('Request body too large');
    this.name = 'BodyTooLargeError';
  }
}

function hostUrl(hostname: string, port: number): string {
  const host = hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname;
  return `http://${host}:${port}`;
}

function buildHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  const raw = req.rawHeaders;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = raw[i] as string;
    if (name.startsWith(':') || name.toLowerCase() === REMOTE_ADDR_HEADER) continue;
    try {
      headers.append(name, raw[i + 1] as string);
    } catch {
      // Header values Fetch rejects (e.g. stray control characters) are dropped.
    }
  }
  // Only the socket knows the real peer; never trust a client-sent value.
  if (req.socket?.remoteAddress) headers.set(REMOTE_ADDR_HEADER, req.socket.remoteAddress);
  return headers;
}

function requestUrl(req: IncomingMessage, fallbackHost: string): URL {
  const host = req.headers.host && /^[A-Za-z0-9.\-:[\]]+$/.test(req.headers.host) ? req.headers.host : fallbackHost;
  return new URL(req.url ?? '/', `http://${host}`);
}

/** Byte-counting request body stream that errors once the cap is exceeded. */
function limitedBody(req: IncomingMessage, maxBytes: number, onTooLarge: () => void): ReadableStream<Uint8Array> {
  let received = 0;
  let finished = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      req.on('data', (chunk: Buffer) => {
        if (finished) return;
        received += chunk.length;
        if (received > maxBytes) {
          finished = true;
          onTooLarge();
          controller.error(new BodyTooLargeError());
          req.pause();
          return;
        }
        controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        if ((controller.desiredSize ?? 1) <= 0) req.pause();
      });
      req.once('end', () => {
        if (finished) return;
        finished = true;
        controller.close();
      });
      req.once('error', (err) => {
        if (finished) return;
        finished = true;
        controller.error(err);
      });
    },
    pull() {
      req.resume();
    },
    cancel() {
      finished = true;
      req.resume();
    },
  }, { highWaterMark: 64 * 1024, size: (chunk) => chunk.byteLength });
}

function writeHead(res: ServerResponse, response: Response): void {
  res.statusCode = response.status;
  if (response.statusText) res.statusMessage = response.statusText;
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  for (const [name, value] of headers) {
    if (name === 'set-cookie') continue;
    res.setHeader(name, value);
  }
  const cookies = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : (headers.get('set-cookie') ? [headers.get('set-cookie') as string] : []);
  if (cookies.length > 0) res.setHeader('set-cookie', cookies);
}

function waitForDrainOrClose(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.once('drain', done);
    res.once('close', done);
  });
}

/** Pipe a Fetch body into the Node response, honoring `write()` backpressure. */
async function pipeBody(body: ReadableStream<Uint8Array>, res: ServerResponse, signal: AbortSignal): Promise<void> {
  const reader = body.getReader();
  const onAbort = (): void => {
    reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (!res.write(value)) {
        await waitForDrainOrClose(res);
        if (res.destroyed) break;
      }
    }
  } catch {
    // Stream errors after headers are sent can only end the response.
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (signal.aborted) reader.cancel().catch(() => undefined);
    else reader.releaseLock();
  }
}

function writeRawResponse(socket: Duplex, status: number, headers: Iterable<[string, string]>, body: string): void {
  if (socket.destroyed) return;
  const lines = [`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? 'Unknown'}`];
  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if (lower === 'content-length' || lower === 'connection' || lower === 'transfer-encoding') continue;
    lines.push(`${name}: ${value.replace(/[\r\n]+/g, ' ')}`);
  }
  const payload = Buffer.from(body, 'utf8');
  lines.push(`Content-Length: ${payload.length}`, 'Connection: close', '', '');
  try {
    socket.end(Buffer.concat([Buffer.from(lines.join('\r\n'), 'latin1'), payload]));
  } catch {
    socket.destroy();
    return;
  }
  const timer = setTimeout(() => socket.destroy(), 1000);
  timer.unref();
}

async function rejectUpgrade(socket: Duplex, response: Response): Promise<void> {
  let body = '';
  try {
    body = (await response.text()).slice(0, 4096);
  } catch {
    body = '';
  }
  const headers: Array<[string, string]> = [];
  const typed = response.headers as Headers & { getSetCookie?: () => string[] };
  for (const [name, value] of typed) {
    if (name !== 'set-cookie') headers.push([name, value]);
  }
  for (const cookie of typed.getSetCookie?.() ?? []) headers.push(['set-cookie', cookie]);
  writeRawResponse(socket, response.status, headers, body);
}

export async function serveNode(runtime: NodeHostRuntime, options: ServeNodeOptions = {}): Promise<NodeHostHandle> {
  const hostname = options.hostname ?? '127.0.0.1';
  const requestedPort = options.port ?? 3117;
  const maxBodyBytes = options.maxBodyBytes ?? resolveMaxBodyBytes();
  const log = options.log ?? (() => undefined);
  let boundPort = requestedPort;
  let shuttingDown = false;
  let closePromise: Promise<void> | null = null;
  const inFlight = new Set<ServerResponse>();
  const fallbackHost = (): string => `${hostname.includes(':') ? `[${hostname}]` : hostname}:${boundPort}`;

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: options.maxWsPayloadBytes ?? DEFAULT_MAX_WS_PAYLOAD_BYTES,
    perMessageDeflate: false,
  });

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    inFlight.add(res);
    const abort = new AbortController();
    res.once('close', () => {
      inFlight.delete(res);
      // `close` before the response finished means the client went away.
      if (!res.writableFinished) abort.abort();
    });

    if (shuttingDown) {
      res.writeHead(503, { 'content-type': 'application/json', connection: 'close', 'retry-after': '5' });
      res.end(JSON.stringify({ error: 'Server is shutting down' }));
      return;
    }

    let bodyTooLarge = false;
    try {
      if (options.onRequest && await options.onRequest(req, res)) return;

      const method = (req.method ?? 'GET').toUpperCase();
      const hasBody = method !== 'GET' && method !== 'HEAD';
      const declaredLength = Number(req.headers['content-length']);
      if (hasBody && Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
        res.writeHead(413, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({ error: 'Request body too large', limit: maxBodyBytes }));
        req.resume();
        return;
      }

      let url: URL;
      try {
        url = requestUrl(req, fallbackHost());
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Bad request URL' }));
        return;
      }

      const init: RequestInit & { duplex?: 'half' } = {
        method,
        headers: buildHeaders(req),
        signal: abort.signal,
      };
      if (hasBody) {
        init.body = limitedBody(req, maxBodyBytes, () => { bodyTooLarge = true; });
        init.duplex = 'half';
      }

      const response = await runtime.fetch(new Request(url, init));
      if (bodyTooLarge) {
        await response.body?.cancel().catch(() => undefined);
        if (!res.headersSent) {
          res.writeHead(413, { 'content-type': 'application/json', connection: 'close' });
          res.end(JSON.stringify({ error: 'Request body too large', limit: maxBodyBytes }));
        }
        return;
      }

      writeHead(res, response);
      if (method === 'HEAD' || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        res.end();
        return;
      }
      if ((response.headers.get('content-type') ?? '').startsWith('text/event-stream')) {
        // Streams must reach the client frame by frame.
        res.socket?.setNoDelay(true);
        res.flushHeaders();
      }
      await pipeBody(response.body, res, abort.signal);
      if (!res.destroyed) res.end();
    } catch (error: unknown) {
      // A handler that reads an oversized streamed body sees the stream error.
      if (bodyTooLarge && !res.headersSent) {
        res.writeHead(413, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({ error: 'Request body too large', limit: maxBodyBytes }));
        return;
      }
      log(`[node-host] request failed: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Internal error' }));
      } else {
        res.destroy();
      }
    }
  };

  const handleUpgrade = async (req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    socket.on('error', () => socket.destroy());
    if (shuttingDown) {
      writeRawResponse(socket, 503, [['content-type', 'text/plain']], 'Server is shutting down');
      return;
    }
    let url: URL;
    try {
      url = requestUrl(req, fallbackHost());
    } catch {
      writeRawResponse(socket, 400, [['content-type', 'text/plain']], 'Bad request URL');
      return;
    }
    if (url.pathname !== '/ws') {
      writeRawResponse(socket, 404, [['content-type', 'text/plain']], 'Not found');
      return;
    }
    const manager = runtime.wsManager;
    if (!manager) {
      writeRawResponse(socket, 501, [['content-type', 'text/plain']], 'WebSocket not supported by this runtime');
      return;
    }

    const request = new Request(url, { method: 'GET', headers: buildHeaders(req) });
    markNodeUpgrade(request);
    let response: Response;
    try {
      response = await runtime.fetch(request);
    } catch {
      writeRawResponse(socket, 500, [['content-type', 'text/plain']], 'Internal error');
      return;
    }
    const decision = takeNodeUpgradeDecision(request);
    if (!decision || response.status !== 204) {
      await rejectUpgrade(socket, response);
      return;
    }
    if (socket.destroyed || shuttingDown) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws: NodeWebSocket) => {
      manager.addConnection(ws as unknown as WsSocketLike, decision.privileged, decision.authSid ? { authSid: decision.authSid } : {});
    });
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res);
  });
  server.headersTimeout = options.headersTimeoutMs ?? 30_000;
  server.requestTimeout = options.requestTimeoutMs ?? 120_000;
  server.keepAliveTimeout = options.keepAliveTimeoutMs ?? 5_000;
  server.on('upgrade', (req, socket, head) => {
    void handleUpgrade(req, socket, head);
  });
  server.on('clientError', (_err, socket) => {
    writeRawResponse(socket, 400, [['content-type', 'text/plain']], 'Bad request');
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => reject(err);
    server.once('error', onError);
    server.listen(requestedPort, hostname, () => {
      server.off('error', onError);
      resolve();
    });
  });
  const address = server.address();
  if (address && typeof address === 'object') boundPort = address.port;

  const close = (closeOptions: { timeoutMs?: number } = {}): Promise<void> => {
    closePromise ??= (async () => {
      shuttingDown = true;
      const timeoutMs = closeOptions.timeoutMs ?? options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
      const serverClosed = new Promise<void>((resolve) => server.close(() => resolve()));

      // Live sockets first: they hold no request but keep the process up.
      try { runtime.wsManager?.stop(); } catch { /* best effort */ }
      for (const client of wss.clients) {
        try { client.close(WS_CLOSE.GOING_AWAY, 'server shutting down'); } catch { /* closing */ }
      }

      // Runtime shutdown ends SSE streams and drains background work.
      if (options.shutdownRuntime !== false) {
        try {
          if (typeof runtime.shutdown === 'function') await runtime.shutdown(timeoutMs);
          else if (typeof runtime.close === 'function') await runtime.close();
        } catch (error: unknown) {
          log(`[node-host] runtime shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      server.closeIdleConnections();

      const deadline = Date.now() + timeoutMs;
      while (inFlight.size > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (inFlight.size > 0) log(`[node-host] forcing ${inFlight.size} in-flight request(s) closed after ${timeoutMs}ms`);
      server.closeAllConnections();
      for (const client of wss.clients) {
        try { client.terminate(); } catch { /* gone */ }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await serverClosed;
    })();
    return closePromise;
  };

  return {
    server,
    wss,
    hostname,
    port: boundPort,
    url: hostUrl(hostname, boundPort),
    inFlight: () => inFlight.size,
    close,
  };
}

/**
 * Close the host on the first SIGINT/SIGTERM and resolve once it is down.
 * `beforeClose` runs first (e.g. stop gateway pollers).
 */
export function closeOnSignals(
  handle: NodeHostHandle,
  options: { signals?: NodeJS.Signals[]; timeoutMs?: number; beforeClose?: (signal: string) => void | Promise<void>; log?: (message: string) => void } = {},
): Promise<string> {
  const signals = options.signals ?? ['SIGINT', 'SIGTERM'];
  return new Promise((resolve) => {
    let triggered = false;
    const onSignal = (signal: NodeJS.Signals): void => {
      if (triggered) return;
      triggered = true;
      for (const s of signals) process.off(s, onSignal);
      void (async () => {
        options.log?.(`[shutdown] ${signal} received, draining ${handle.inFlight()} in-flight request(s)...`);
        try { await options.beforeClose?.(signal); } catch { /* keep shutting down */ }
        await handle.close({ timeoutMs: options.timeoutMs });
        options.log?.('[shutdown] Server closed gracefully.');
        resolve(signal);
      })();
    };
    for (const s of signals) process.on(s, onSignal);
  });
}
