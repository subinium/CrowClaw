// ---------------------------------------------------------------------------
// WebSocketManager — realtime protocol v1 over WebSocket.
//
// Every server frame is a kernel envelope. Event frames carry the bus `seq`;
// control frames (hello, heartbeat, pong, resync, dropped) carry seq 0. All
// frames for one client go through a single ordered queue that is flushed
// synchronously while `bufferedAmount` stays under a high-water mark, so a
// slow client loses its oldest frames (and is told so) instead of growing an
// unbounded socket buffer.
// ---------------------------------------------------------------------------

import {
  KERNEL_PROTOCOL_VERSION,
  compileSubscribeFilter,
  createControlFrame,
  normalizeSubscribeFilter,
  parseSeq,
  serializeEnvelope,
  type AnyEnvelope,
  type ControlFrameType,
  type ControlTopics,
  type EnvelopePredicate,
} from '@crowclaw/shared/kernel';
import type { EventBus, RuntimeEventType } from './event-bus.js';
import type { Logger } from './logger.js';

/**
 * Socket surface the manager needs. Satisfied by WHATWG/Workers WebSockets
 * and by the `ws` library (which additionally offers protocol-level ping).
 */
export interface WsSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  readonly readyState?: number;
  readonly bufferedAmount?: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  addEventListener(type: 'message' | 'close' | 'error', listener: (event: any) => void): void;
  ping?(): void;
  terminate?(): void;
  on?(event: 'pong', listener: () => void): unknown;
}

export interface WsSubscribeMessage {
  type: 'subscribe';
  /** Exact names or prefixes (`chat:*`). Absent/empty = everything. */
  topics?: string[];
  /** Legacy alias for `topics`. */
  channels?: string[];
  sessionId?: string;
  /** Replay buffered events with seq > since before continuing live. */
  since?: number;
}

export interface WsPingMessage {
  type: 'ping';
}

export interface WsSessionAbortMessage {
  type: 'session:abort';
  sessionId: string;
}

export type WsClientMessage = WsSubscribeMessage | WsPingMessage | WsSessionAbortMessage | { type: 'pong' };

export type AbortHandler = (sessionId: string) => void;

export interface WebSocketManagerOptions {
  /** Heartbeat + liveness interval. Default 15 s. */
  heartbeatMs?: number;
  /** Unauthenticated sockets receive `hello` and are closed after this. Default 10 s. */
  unauthenticatedGraceMs?: number;
  /** Largest accepted inbound frame; larger frames close the socket with 1009. Default 64 KiB. */
  maxFrameBytes?: number;
  /** Stop writing to a socket while its `bufferedAmount` exceeds this. Default 1 MiB. */
  highWaterMarkBytes?: number;
  /** Frames queued per client while above the high-water mark; oldest dropped beyond. Default 1000. */
  maxQueuedFrames?: number;
  /** Authenticated client cap. Default 100. */
  maxConnections?: number;
  /** Concurrent unauthenticated sockets (in their grace window). Default 20. */
  maxUnauthenticated?: number;
}

export const WS_CLOSE = {
  NORMAL: 1000,
  GOING_AWAY: 1001,
  POLICY_VIOLATION: 1008,
  MESSAGE_TOO_BIG: 1009,
  TRY_AGAIN_LATER: 1013,
} as const;

const DEFAULTS = {
  heartbeatMs: 15_000,
  unauthenticatedGraceMs: 10_000,
  maxFrameBytes: 64 * 1024,
  highWaterMarkBytes: 1024 * 1024,
  maxQueuedFrames: 1000,
  maxConnections: 100,
  maxUnauthenticated: 20,
} satisfies Required<WebSocketManagerOptions>;

const BACKPRESSURE_RETRY_MS = 50;

interface Connection {
  ws: WsSocketLike;
  authenticated: boolean;
  /** Dashboard session id (`sid`) the socket was opened with; closed when that session is revoked. */
  authSid?: string;
  /** null = every topic. */
  predicate: EnvelopePredicate | null;
  /** Bus head when the socket joined; live delivery covers everything after it. */
  joinedAtSeq: number;
  alive: boolean;
  closed: boolean;
  queue: string[];
  droppedTotal: number;
  droppedSinceHeartbeat: number;
  droppedUnreported: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
  graceTimer: ReturnType<typeof setTimeout> | null;
}

type StatsProvider = () => { sessions: number; sseSubscribers?: number; subscribers?: number };

function unrefTimer(timer: unknown): void {
  (timer as { unref?: () => void } | null)?.unref?.();
}

function frameByteLength(data: unknown): number {
  if (typeof data === 'string') return data.length;
  if (data && typeof data === 'object') {
    const sized = data as { byteLength?: number; size?: number; length?: number };
    return sized.byteLength ?? sized.size ?? sized.length ?? 0;
  }
  return 0;
}

export class WebSocketManager {
  private readonly options: Required<WebSocketManagerOptions>;
  private readonly connections = new Map<WsSocketLike, Connection>();
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  private unsubscribeEventBus: (() => void) | null = null;
  private bus: EventBus | null = null;
  private abortHandler: AbortHandler | null = null;
  private statsProvider: StatsProvider | null = null;
  private originAllowlistProvider: (() => readonly string[]) | null = null;
  private logger: Logger | null = null;
  /** Sequence for envelopes broadcast without a bus (standalone use, tests). */
  private localSeq = 0;
  private readonly localEpoch = Math.random().toString(36).slice(2, 10);

  constructor(options: WebSocketManagerOptions = {}) {
    this.options = { ...DEFAULTS, ...options };
  }

  /** Authenticated, open connections. */
  get connectionCount(): number {
    let count = 0;
    for (const conn of this.connections.values()) {
      if (conn.authenticated) count += 1;
    }
    return count;
  }

  get heartbeatMs(): number {
    return this.options.heartbeatMs;
  }

  onAbort(handler: AbortHandler): void {
    this.abortHandler = handler;
  }

  /** Session count and SSE subscriber count for the heartbeat payload. */
  setStatsProvider(provider: StatsProvider): void {
    this.statsProvider = provider;
  }

  /** Extra allowed browser origins (e.g. the configured public URL) on top of CROWCLAW_ALLOWED_ORIGINS. */
  setOriginAllowlistProvider(provider: () => readonly string[]): void {
    this.originAllowlistProvider = provider;
  }

  allowedOrigins(): string[] {
    const extra = this.originAllowlistProvider?.() ?? [];
    return [...resolveAllowedOrigins(), ...extra.filter((o): o is string => typeof o === 'string' && o.length > 0)];
  }

  setLogger(logger: Logger): void {
    this.logger = logger;
  }

  /** Close every socket opened with dashboard session `sid` (sign-out, revocation). */
  closeAuthSession(sid: string): number {
    let closed = 0;
    for (const conn of [...this.connections.values()]) {
      if (conn.authSid !== sid) continue;
      this.drop(conn, WS_CLOSE.POLICY_VIOLATION, 'session ended');
      closed += 1;
    }
    return closed;
  }

  getStats(): { subscribers: number; clients: number; totalDropped: number } {
    let totalDropped = 0;
    for (const conn of this.connections.values()) totalDropped += conn.droppedTotal;
    return { subscribers: this.connections.size, clients: this.connectionCount, totalDropped };
  }

  start(eventBus: EventBus): void {
    this.bus = eventBus;
    this.unsubscribeEventBus = eventBus.subscribeEnvelopes((envelope) => this.dispatch(envelope));
    this.heartbeatInterval = setInterval(() => this.tick(), this.options.heartbeatMs);
    unrefTimer(this.heartbeatInterval);
  }

  stop(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    if (this.unsubscribeEventBus) {
      this.unsubscribeEventBus();
      this.unsubscribeEventBus = null;
    }
    for (const conn of [...this.connections.values()]) {
      this.drop(conn, WS_CLOSE.GOING_AWAY, 'server shutting down');
    }
    this.connections.clear();
  }

  addConnection(ws: WsSocketLike, authenticated = false, meta: { authSid?: string } = {}): boolean {
    let unauthenticated = 0;
    for (const conn of this.connections.values()) {
      if (!conn.authenticated) unauthenticated += 1;
    }
    if (authenticated ? this.connectionCount >= this.options.maxConnections : unauthenticated >= this.options.maxUnauthenticated) {
      try { ws.close(WS_CLOSE.TRY_AGAIN_LATER, 'max connections reached'); } catch { /* ignore */ }
      return false;
    }

    const conn: Connection = {
      ws,
      authenticated,
      ...(meta.authSid ? { authSid: meta.authSid } : {}),
      predicate: null,
      joinedAtSeq: this.headSeq(),
      alive: true,
      closed: false,
      queue: [],
      droppedTotal: 0,
      droppedSinceHeartbeat: 0,
      droppedUnreported: 0,
      retryTimer: null,
      graceTimer: null,
    };
    this.connections.set(ws, conn);

    ws.addEventListener('message', (event: { data?: unknown }) => this.handleMessage(conn, event));
    ws.addEventListener('close', () => this.drop(conn));
    ws.addEventListener('error', () => this.drop(conn));
    if (typeof ws.on === 'function' && typeof ws.ping === 'function') {
      try { ws.on('pong', () => { conn.alive = true; }); } catch { /* not an emitter */ }
    }

    this.sendControl(conn, 'hello', {
      protocol: KERNEL_PROTOCOL_VERSION,
      seq: conn.joinedAtSeq,
      epoch: this.epoch(),
      authenticated,
      heartbeatMs: this.options.heartbeatMs,
      bufferSize: this.bus?.kernel.bufferSize ?? 0,
    });

    if (!authenticated) {
      conn.graceTimer = setTimeout(() => {
        this.drop(conn, WS_CLOSE.POLICY_VIOLATION, 'authentication required');
      }, this.options.unauthenticatedGraceMs);
      unrefTimer(conn.graceTimer);
    }
    return true;
  }

  removeConnection(ws: WsSocketLike): void {
    const conn = this.connections.get(ws);
    if (conn) this.drop(conn);
  }

  /**
   * Publish an event to every matching client. With a bus attached this goes
   * through the bus so the frame gets a real seq and is replayable.
   */
  broadcast(type: RuntimeEventType | string, data: Record<string, unknown>): void {
    if (this.bus) {
      this.bus.emit(type as RuntimeEventType, data as never);
      return;
    }
    const sessionId = typeof data.sessionId === 'string' ? data.sessionId : undefined;
    this.dispatch({
      v: KERNEL_PROTOCOL_VERSION,
      seq: ++this.localSeq,
      ts: new Date().toISOString(),
      type,
      ...(sessionId ? { sessionId } : {}),
      data,
    });
  }

  private dispatch(envelope: AnyEnvelope): void {
    let frame: string | null = null;
    for (const conn of this.connections.values()) {
      if (!conn.authenticated || conn.closed) continue;
      if (conn.predicate && !conn.predicate(envelope)) continue;
      frame ??= serializeEnvelope(envelope);
      this.enqueue(conn, frame);
    }
  }

  private tick(): void {
    const stats = this.statsProvider?.() ?? { sessions: 0 };
    const clients = this.connectionCount;
    const subscribers = clients + (stats.sseSubscribers ?? 0);
    for (const conn of [...this.connections.values()]) {
      if (!conn.authenticated) continue;
      if (!conn.alive) {
        this.drop(conn, WS_CLOSE.GOING_AWAY, 'heartbeat timeout', true);
        continue;
      }
      conn.alive = false;
      if (typeof conn.ws.ping === 'function') {
        try { conn.ws.ping(); } catch { /* socket closing */ }
      }
      this.sendControl(conn, 'heartbeat', {
        seq: this.headSeq(),
        sessions: stats.sessions,
        subscribers,
        clients,
        droppedSinceLast: conn.droppedSinceHeartbeat,
      });
      conn.droppedSinceHeartbeat = 0;
    }
  }

  private sendControl<K extends ControlFrameType>(conn: Connection, type: K, data: ControlTopics[K]): void {
    this.enqueue(conn, serializeEnvelope(createControlFrame(type, data)));
  }

  private enqueue(conn: Connection, frame: string): void {
    if (conn.closed) return;
    conn.queue.push(frame);
    if (conn.queue.length > this.options.maxQueuedFrames) {
      conn.queue.shift();
      conn.droppedTotal += 1;
      conn.droppedSinceHeartbeat += 1;
      conn.droppedUnreported += 1;
    }
    this.flush(conn);
  }

  /** Write queued frames while the socket buffer has room. Never awaits. */
  private flush(conn: Connection): void {
    if (conn.closed) return;
    while (conn.queue.length > 0) {
      if ((conn.ws.bufferedAmount ?? 0) > this.options.highWaterMarkBytes) {
        this.scheduleRetry(conn);
        return;
      }
      const frame = conn.queue.shift() as string;
      if (!this.write(conn, frame)) return;
    }
    if (conn.droppedUnreported > 0) {
      const count = conn.droppedUnreported;
      conn.droppedUnreported = 0;
      this.write(conn, serializeEnvelope(createControlFrame('dropped', { count, seq: this.headSeq() })));
    }
  }

  private write(conn: Connection, frame: string): boolean {
    try {
      conn.ws.send(frame);
      return true;
    } catch (err: unknown) {
      this.logger?.warn('ws send failed; removing subscriber', {
        error: err instanceof Error ? err.message : String(err),
        dropped: conn.droppedTotal,
      });
      this.drop(conn);
      return false;
    }
  }

  private scheduleRetry(conn: Connection): void {
    if (conn.retryTimer) return;
    conn.retryTimer = setTimeout(() => {
      conn.retryTimer = null;
      this.flush(conn);
    }, BACKPRESSURE_RETRY_MS);
    unrefTimer(conn.retryTimer);
  }

  /** Remove a connection: best-effort drain, clear timers, close the socket. */
  private drop(conn: Connection, code?: number, reason?: string, terminate = false): void {
    if (conn.closed) return;
    conn.closed = true;
    this.connections.delete(conn.ws);
    if (conn.retryTimer) clearTimeout(conn.retryTimer);
    if (conn.graceTimer) clearTimeout(conn.graceTimer);
    conn.retryTimer = null;
    conn.graceTimer = null;
    if (!terminate) {
      while (conn.queue.length > 0 && (conn.ws.bufferedAmount ?? 0) <= this.options.highWaterMarkBytes) {
        try { conn.ws.send(conn.queue.shift() as string); } catch { break; }
      }
    }
    conn.queue.length = 0;
    try {
      if (terminate && typeof conn.ws.terminate === 'function') conn.ws.terminate();
      else if (code !== undefined) conn.ws.close(code, reason);
      else conn.ws.close();
    } catch {
      // already closed
    }
  }

  private handleMessage(conn: Connection, event: { data?: unknown }): void {
    if (conn.closed) return;
    if (frameByteLength(event.data) > this.options.maxFrameBytes) {
      this.drop(conn, WS_CLOSE.MESSAGE_TOO_BIG, 'frame too large');
      return;
    }
    conn.alive = true;

    if (typeof event.data !== 'string') return;
    let msg: unknown;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || typeof (msg as { type?: unknown }).type !== 'string') return;
    const typed = msg as WsClientMessage;

    switch (typed.type) {
      case 'subscribe':
        if (conn.authenticated) this.subscribe(conn, typed);
        break;
      case 'ping':
        this.sendControl(conn, 'pong', { seq: this.headSeq() });
        break;
      case 'session:abort': {
        if (!conn.authenticated) break; // abort is privileged-only
        const sessionId = typed.sessionId;
        if (typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length <= 256 && this.abortHandler) {
          this.abortHandler(sessionId);
        }
        break;
      }
      default:
        // `pong` and anything else only refresh liveness.
        break;
    }
  }

  private subscribe(conn: Connection, msg: WsSubscribeMessage): void {
    const previous = conn.predicate;
    const filter = normalizeSubscribeFilter({ types: msg.topics ?? msg.channels, sessionId: msg.sessionId });
    conn.predicate = compileSubscribeFilter(filter);

    const since = parseSeq(msg.since);
    if (since === undefined) return;
    if (!this.bus) {
      this.sendControl(conn, 'resync', { reason: 'gap', requestedSince: since, oldestSeq: 0, headSeq: this.headSeq(), epoch: this.epoch() });
      return;
    }
    const replay = this.bus.since(since, filter);
    if (!replay.ok) {
      this.sendControl(conn, 'resync', {
        reason: replay.reason ?? 'gap',
        requestedSince: since,
        oldestSeq: replay.oldestSeq,
        headSeq: replay.headSeq,
        epoch: this.epoch(),
      });
      return;
    }
    for (const envelope of replay.events) {
      // Events after the join point already went out live under the previous
      // filter; resending them would only produce duplicates.
      const alreadySent = envelope.seq > conn.joinedAtSeq && (previous === null || previous(envelope));
      if (!alreadySent) this.enqueue(conn, serializeEnvelope(envelope));
    }
  }

  private headSeq(): number {
    return this.bus?.headSeq ?? this.localSeq;
  }

  private epoch(): string {
    return this.bus?.epoch ?? this.localEpoch;
  }
}

// ---------------------------------------------------------------------------
// Origin policy
// ---------------------------------------------------------------------------

/** Origins from CROWCLAW_ALLOWED_ORIGINS (comma-separated; `*` allows any). */
export function resolveAllowedOrigins(env?: Record<string, string | undefined>): string[] {
  const source = env ?? (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  const raw = source?.CROWCLAW_ALLOWED_ORIGINS;
  if (!raw) return [];
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

function normalizeOrigin(value: string): string | null {
  if (value === '*') return '*';
  try {
    return new URL(value).origin.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Browsers always send Origin on WebSocket handshakes, and cookies ride along
 * cross-site, so without this check any page could open a privileged socket.
 * Same-origin is judged by host (scheme may differ behind a TLS proxy);
 * requests without Origin are non-browser clients and pass.
 */
export function isWebSocketOriginAllowed(request: Request, allowedOrigins: readonly string[] = resolveAllowedOrigins()): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  const normalized = normalizeOrigin(origin);
  if (!normalized || normalized === 'null') return false;
  for (const allowed of allowedOrigins) {
    const candidate = normalizeOrigin(allowed);
    if (candidate === '*' || candidate === normalized) return true;
  }
  let requestHost = request.headers.get('host');
  if (!requestHost) {
    try { requestHost = new URL(request.url).host; } catch { requestHost = null; }
  }
  if (!requestHost) return false;
  try {
    return new URL(normalized).host === requestHost.toLowerCase();
  } catch {
    return false;
  }
}

function originRejection(request: Request, manager?: WebSocketManager): Response | null {
  const allowed = manager ? manager.allowedOrigins() : resolveAllowedOrigins();
  if (isWebSocketOriginAllowed(request, allowed)) return null;
  return new Response('Forbidden: WebSocket origin not allowed', { status: 403 });
}

// ---------------------------------------------------------------------------
// Upgrade paths
// ---------------------------------------------------------------------------

/**
 * WebSocketPair upgrade (Cloudflare Workers, Bun). Node hosts terminate the
 * upgrade themselves; see `markNodeUpgrade` below.
 */
export const createWebSocketResponse = (
  request: Request,
  manager: WebSocketManager,
  authenticated = false,
  meta: { authSid?: string } = {},
): Response => {
  const upgradeHeader = request.headers.get('Upgrade');
  if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
    return new Response('Expected WebSocket upgrade', { status: 426 });
  }
  const rejected = originRejection(request, manager);
  if (rejected) return rejected;

  if (typeof (globalThis as Record<string, unknown>).WebSocketPair === 'undefined') {
    return new Response('WebSocket upgrade not supported in this runtime', { status: 501 });
  }

  const pair = new WebSocketPair();
  const [client, server] = [pair[0], pair[1]];

  server.accept();
  const added = manager.addConnection(server as unknown as WsSocketLike, authenticated, meta);
  if (!added) {
    return new Response('Too many connections', { status: 503 });
  }

  return new Response(null, {
    status: 101,
    webSocket: client,
  });
};

export const handleWebSocketUpgrade = (
  request: Request,
  _eventBus: EventBus,
  manager: WebSocketManager,
  authenticated = false,
  meta: { authSid?: string } = {},
): Response => {
  return createWebSocketResponse(request, manager, authenticated, meta);
};

/**
 * Node upgrade handshake. The Node host marks the synthetic Request it builds
 * for an `upgrade` event, runs it through the normal route (so auth, rate
 * limits and origin checks stay in one place) and reads the recorded decision
 * back. A 204 from `acceptNodeUpgrade` means "complete the handshake"; any
 * other response is written to the raw socket as-is.
 */
const nodeUpgradeRequests = new WeakSet<Request>();
const nodeUpgradeDecisions = new WeakMap<Request, NodeUpgradeDecision>();

export interface NodeUpgradeDecision {
  privileged: boolean;
  authSid?: string;
}

export function markNodeUpgrade(request: Request): void {
  nodeUpgradeRequests.add(request);
}

export function isNodeUpgrade(request: Request): boolean {
  return nodeUpgradeRequests.has(request);
}

export function acceptNodeUpgrade(request: Request, privileged: boolean, manager?: WebSocketManager, meta: { authSid?: string } = {}): Response {
  const upgradeHeader = request.headers.get('Upgrade');
  if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
    return new Response('Expected WebSocket upgrade', { status: 426 });
  }
  const rejected = originRejection(request, manager);
  if (rejected) return rejected;
  nodeUpgradeDecisions.set(request, { privileged, ...(meta.authSid ? { authSid: meta.authSid } : {}) });
  return new Response(null, { status: 204 });
}

/** Read (once) the decision `acceptNodeUpgrade` recorded for this request. */
export function takeNodeUpgradeDecision(request: Request): NodeUpgradeDecision | undefined {
  const decision = nodeUpgradeDecisions.get(request);
  nodeUpgradeDecisions.delete(request);
  return decision;
}
