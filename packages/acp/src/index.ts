// Standalone ACP server — not auto-started by runtime

import type { ToolCatalog, QueuedUserMessage } from '@crowclaw/core';
import {
  JsonRpcErrorCode,
  NdjsonLineSplitter,
  dispatchJsonRpc,
  encodeNdjsonLine,
  jsonRpcError,
  jsonRpcResult,
  parseJsonRpc,
  type JsonRpcId,
  type JsonRpcResponse,
} from '@crowclaw/shared';

// ---------------------------------------------------------------------------
// ACP message types (JSON-RPC 2.0 over stdio)
// ---------------------------------------------------------------------------

export interface AcpRequest {
  jsonrpc: '2.0';
  /** `null` is legal JSON-RPC (discouraged); notifications are dispatched
   *  with `null` and their response is discarded. */
  id: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface AcpResponse {
  jsonrpc: '2.0';
  /** `null` only when the request id could not be read (parse error,
   *  invalid request), per JSON-RPC 2.0. */
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface AcpNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// ACP session & manifest types
// ---------------------------------------------------------------------------

export interface AcpSessionInfo {
  id: string;
  title?: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

export interface AcpAgentManifest {
  schema_version: number;
  name: string;
  display_name: string;
  version: string;
  description: string;
  repository?: string;
  install?: { npm?: string; binary?: string };
  features?: string[];
}

/**
 * Issue #148: Tool descriptor surfaced via `tools/list`. Mirrors the MCP
 * shape so callers can pipe straight from a registry without a translation
 * layer. `inputSchema` is optional — registries that don't ship JSON Schema
 * yet just omit it.
 */
export interface AcpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Agent loop interface expected by the ACP server
// ---------------------------------------------------------------------------

export interface AcpAgentLoop {
  run(input: {
    agentId: string;
    sessionId: string;
    userMessage: string;
    systemPrompt?: string;
  }): Promise<{
    finalResponse: string;
    toolResults: Array<{ toolName: string; ok: boolean; output: string }>;
  }>;
  /**
   * #314 — `acp.steer` over JSON-RPC. Mirrors the v0.5.0 #54 WS handler:
   * inject operator guidance at the next iteration as a one-shot system
   * nudge. Implementations should delegate to `AgentLoop.steer`. Optional
   * because legacy ACP loops without steer support still satisfy the
   * interface — the server returns `METHOD_NOT_FOUND` when the loop omits
   * this hook.
   */
  steer?(sessionId: string, guidance: string): void | Promise<void>;
  /**
   * #314 — `acp.queue` over JSON-RPC. Append a follow-up user message to
   * the per-session pending queue. The AgentLoop drains the queue at
   * iteration-end and concatenates entries into the next user-turn
   * message. Returns `true` when the message was enqueued, `false` when
   * the content was empty / whitespace-only and dropped.
   */
  queue?(
    sessionId: string,
    message: string,
    options?: { source?: string; id?: string },
  ): boolean | Promise<boolean>;
  /**
   * #314 — Peek at the current pending queue without draining. Used by
   * `acp.queue.list` for the IDE-plugin "show pending messages" view.
   * Implementations typically delegate to `AgentLoop.peekQueue`.
   */
  peekQueue?(sessionId: string): QueuedUserMessage[] | Promise<QueuedUserMessage[]>;
}

// ---------------------------------------------------------------------------
// JSON-RPC error codes
// ---------------------------------------------------------------------------

const METHOD_NOT_FOUND = JsonRpcErrorCode.MethodNotFound;
const INVALID_PARAMS = JsonRpcErrorCode.InvalidParams;
const INTERNAL_ERROR = JsonRpcErrorCode.InternalError;

// ---------------------------------------------------------------------------
// AcpServer
// ---------------------------------------------------------------------------

export class AcpServer {
  private sessions = new Map<string, AcpSessionInfo>();
  private shutdownRequested = false;

  constructor(
    private readonly agentLoop: AcpAgentLoop,
    private readonly options?: {
      agentId?: string;
      displayName?: string;
      version?: string;
      /**
       * Issue #148: Optional registry callback that returns the live tool
       * surface. When provided, `tools/list` returns `{ tools, available: true }`.
       * When omitted, `tools/list` returns `{ tools: [], available: false }`
       * to signal the bridge is wired but no registry is connected — clients
       * can detect the difference and fall back to MCP. Errors thrown by the
       * callback are caught and surface as `available: false` with an
       * `error` field rather than failing the request.
       */
      tools?: () => AcpToolInfo[] | Promise<AcpToolInfo[]>;
      toolCatalog?: ToolCatalog;
    },
  ) {}

  async handleRequest(request: AcpRequest): Promise<AcpResponse> {
    const id = request.id;

    // Every ACP method takes by-name params; reject by-position arrays (and
    // other non-objects from the HTTP bridge) instead of reading undefined.
    const params: unknown = request.params;
    if (params !== undefined && (typeof params !== 'object' || params === null || Array.isArray(params))) {
      return this.respondError(id, INVALID_PARAMS, 'ACP params must be an object');
    }

    try {
      switch (request.method) {
        case 'initialize':
          return this.respondOk(id, {
            capabilities: { tools: true, streaming: false },
            agent: {
              name: this.options?.agentId ?? 'crowclaw',
              version: this.options?.version ?? '0.1.0',
            },
          });

        case 'agent/info':
          return this.respondOk(
            id,
            generateAcpManifest({
              name: this.options?.agentId,
              displayName: this.options?.displayName,
              version: this.options?.version,
            }),
          );

        case 'sessions/list':
          return this.respondOk(id, {
            sessions: Array.from(this.sessions.values()),
          });

        case 'sessions/create': {
          const title =
            typeof request.params?.['title'] === 'string'
              ? request.params['title']
              : undefined;
          const session = this.createSession(title);
          return this.respondOk(id, session);
        }

        case 'sessions/delete': {
          const sessionId = request.params?.['sessionId'];
          if (typeof sessionId !== 'string') {
            return this.respondError(id, INVALID_PARAMS, 'Missing sessionId');
          }
          const deleted = this.sessions.delete(sessionId);
          return this.respondOk(id, { deleted });
        }

        case 'prompt/execute': {
          const sessionId = request.params?.['sessionId'];
          const message = request.params?.['message'];
          const systemPrompt =
            typeof request.params?.['systemPrompt'] === 'string'
              ? request.params['systemPrompt']
              : undefined;

          if (typeof sessionId !== 'string' || typeof message !== 'string') {
            return this.respondError(
              id,
              INVALID_PARAMS,
              'Missing sessionId or message',
            );
          }

          const session = this.sessions.get(sessionId);
          if (!session) {
            return this.respondError(
              id,
              INVALID_PARAMS,
              `Session not found: ${sessionId}`,
            );
          }

          const result = await this.agentLoop.run({
            agentId: this.options?.agentId ?? 'crowclaw',
            sessionId,
            userMessage: message,
            systemPrompt,
          });

          session.messageCount += 2; // user + assistant
          session.updatedAt = new Date().toISOString();

          return this.respondOk(id, {
            response: result.finalResponse,
            toolResults: result.toolResults,
          });
        }

        case 'acp.steer':
        case 'session/steer': {
          // #314 — mid-run course correction. Mirrors the v0.5.0 #54 WS
          // handler: inject operator guidance at the next iteration. The
          // text is never written to session.messages so restore replay
          // doesn't re-apply the same nudge against historical state.
          const sessionId = request.params?.['sessionId'];
          const guidance = request.params?.['guidance'] ?? request.params?.['message'];
          if (typeof sessionId !== 'string' || typeof guidance !== 'string') {
            return this.respondError(
              id,
              INVALID_PARAMS,
              'Missing sessionId or guidance',
            );
          }
          const session = this.sessions.get(sessionId);
          if (!session) {
            return this.respondError(
              id,
              INVALID_PARAMS,
              `Session not found: ${sessionId}`,
            );
          }
          if (!this.agentLoop.steer) {
            return this.respondError(
              id,
              METHOD_NOT_FOUND,
              'Agent loop does not support steer',
            );
          }
          await this.agentLoop.steer(sessionId, guidance);
          session.updatedAt = new Date().toISOString();
          return this.respondOk(id, {
            ok: true,
            sessionId,
            // Mirror Hermes — return the guidance the operator submitted so
            // the IDE can show "queued: <text>" without round-tripping.
            applied: guidance,
          });
        }

        case 'acp.queue':
        case 'session/queue': {
          // #314 — append a follow-up user message to the per-session
          // pending queue. AgentLoop drains at iteration-end and
          // concatenates into the next user-turn message.
          const sessionId = request.params?.['sessionId'];
          const message = request.params?.['message'];
          const source = request.params?.['source'];
          const queueId = request.params?.['id'];
          if (typeof sessionId !== 'string' || typeof message !== 'string') {
            return this.respondError(
              id,
              INVALID_PARAMS,
              'Missing sessionId or message',
            );
          }
          const session = this.sessions.get(sessionId);
          if (!session) {
            return this.respondError(
              id,
              INVALID_PARAMS,
              `Session not found: ${sessionId}`,
            );
          }
          if (!this.agentLoop.queue) {
            return this.respondError(
              id,
              METHOD_NOT_FOUND,
              'Agent loop does not support queue',
            );
          }
          const options: { source?: string; id?: string } = {};
          if (typeof source === 'string') options.source = source;
          else options.source = 'acp.queue';
          if (typeof queueId === 'string') options.id = queueId;
          const queued = await this.agentLoop.queue(sessionId, message, options);
          session.updatedAt = new Date().toISOString();
          return this.respondOk(id, {
            ok: true,
            queued,
            sessionId,
            // ACK with the assigned id (or `undefined` when the caller
            // didn't supply one) so IDE plugins can correlate later flush
            // notifications.
            ...(options.id ? { id: options.id } : {}),
          });
        }

        case 'acp.queue.list':
        case 'session/queue/list': {
          // #314 — return the pending queue without draining. IDE plugins
          // use this for the "show pending messages" view.
          const sessionId = request.params?.['sessionId'];
          if (typeof sessionId !== 'string') {
            return this.respondError(id, INVALID_PARAMS, 'Missing sessionId');
          }
          if (!this.agentLoop.peekQueue) {
            return this.respondOk(id, { messages: [], available: false });
          }
          try {
            const messages = await this.agentLoop.peekQueue(sessionId);
            return this.respondOk(id, { messages, available: true });
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            return this.respondOk(id, { messages: [], available: false, error: message });
          }
        }

        case 'tools/list': {
          // Issue #148: surface the registry callback when wired; otherwise
          // signal availability=false so clients can route through MCP.
          const listTools = this.options?.tools ?? (this.options?.toolCatalog
            ? () => this.options!.toolCatalog!.list().map((tool) => ({
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema,
              }))
            : undefined);
          if (!listTools) {
            return this.respondOk(id, { tools: [], available: false });
          }
          try {
            const tools = await listTools();
            return this.respondOk(id, { tools, available: true });
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            return this.respondOk(id, { tools: [], available: false, error: message });
          }
        }

        case 'shutdown':
          this.shutdownRequested = true;
          return this.respondOk(id, { ok: true });

        default:
          return this.respondError(
            id,
            METHOD_NOT_FOUND,
            `Unknown method: ${request.method}`,
          );
      }
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : String(error);
      return this.respondError(id, INTERNAL_ERROR, message);
    }
  }

  isShutdownRequested(): boolean {
    return this.shutdownRequested;
  }

  // ------- helpers -------

  private createSession(title?: string): AcpSessionInfo {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const session: AcpSessionInfo = {
      id,
      title,
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
    };
    this.sessions.set(id, session);
    return session;
  }

  private respondOk(id: JsonRpcId, result: unknown): AcpResponse {
    return jsonRpcResult(id, result);
  }

  private respondError(
    id: JsonRpcId,
    code: number,
    message: string,
    data?: unknown,
  ): AcpResponse {
    return jsonRpcError(id, code, message, data);
  }

  /**
   * Handle one raw JSON-RPC payload (an NDJSON line or HTTP body) with full
   * JSON-RPC 2.0 reply semantics. Resolves with the response(s) to send, or
   * `null` when nothing may be sent:
   *   - malformed JSON -> -32700 with `id: null`
   *   - invalid request object -> -32600 (id echoed when readable, else null)
   *   - notifications (no `id`) are processed but never answered
   *   - batches return an array of the request responses (or `null` when the
   *     batch held only notifications); an empty batch is one -32600
   */
  async handleMessage(text: string): Promise<AcpResponse | AcpResponse[] | null> {
    return dispatchJsonRpc(parseJsonRpc(text), {
      request: (request) => this.handleRequest(request as AcpRequest) as Promise<JsonRpcResponse>,
      notification: async (notification) => {
        await this.handleRequest({ ...(notification as Omit<AcpRequest, 'id'>), id: null });
      },
    });
  }
}

// ---------------------------------------------------------------------------
// AcpStdioTransport
// ---------------------------------------------------------------------------

export interface AcpStdioStreams {
  input: {
    on(event: 'data', listener: (chunk: string | Uint8Array) => void): unknown;
    on(event: 'end', listener: () => void): unknown;
    off?(event: string, listener: (...args: never[]) => void): unknown;
    pause?(): unknown;
  };
  output: { write(chunk: string): unknown };
}

export class AcpStdioTransport {
  private streams: AcpStdioStreams | null = null;
  private splitter: NdjsonLineSplitter | null = null;
  private onData: ((chunk: string | Uint8Array) => void) | null = null;
  private onEnd: (() => void) | null = null;

  /** `streams` defaults to process.stdin / process.stdout. */
  constructor(
    private readonly server: AcpServer,
    private readonly streamsOverride?: AcpStdioStreams,
  ) {}

  start(): void {
    const streams = this.streamsOverride ?? {
      input: process.stdin as unknown as AcpStdioStreams['input'],
      output: process.stdout,
    };
    const splitter = new NdjsonLineSplitter();
    this.streams = streams;
    this.splitter = splitter;
    this.onData = (chunk) => {
      for (const line of splitter.push(chunk)) this.handleLine(line);
    };
    this.onEnd = () => {
      for (const line of splitter.flush()) this.handleLine(line);
    };
    streams.input.on('data', this.onData);
    streams.input.on('end', this.onEnd);
  }

  private handleLine(line: string): void {
    void this.server
      .handleMessage(line)
      .then((reply) => {
        if (reply !== null) this.send(reply);
        if (this.server.isShutdownRequested()) this.stop();
      })
      .catch((error: unknown) => {
        // handleMessage converts handler failures into responses; reaching
        // here means the payload itself could not be dispatched.
        const msg = error instanceof Error ? error.message : String(error);
        this.send(jsonRpcError(null, INTERNAL_ERROR, msg));
      });
  }

  private send(message: AcpResponse | AcpResponse[] | AcpNotification): void {
    (this.streams?.output ?? process.stdout).write(encodeNdjsonLine(message));
  }

  stop(): void {
    const input = this.streams?.input;
    if (input?.off) {
      if (this.onData) input.off('data', this.onData);
      if (this.onEnd) input.off('end', this.onEnd);
    }
    // Removing the listener leaves stdin flowing; pause it so the process
    // can exit after `shutdown`, as readline.close() used to allow.
    input?.pause?.();
    this.onData = null;
    this.onEnd = null;
    this.splitter = null;
  }
}

// ---------------------------------------------------------------------------
// Manifest generator
// ---------------------------------------------------------------------------

export function generateAcpManifest(options?: {
  name?: string;
  displayName?: string;
  version?: string;
  description?: string;
  repository?: string;
}): AcpAgentManifest {
  return {
    schema_version: 1,
    name: options?.name ?? 'crowclaw',
    display_name: options?.displayName ?? 'CrowClaw Agent',
    version: options?.version ?? '0.1.0',
    description:
      options?.description ??
      'CrowClaw AI coding agent — TypeScript agent framework',
    repository: options?.repository,
    features: ['tools', 'sessions'],
  };
}
