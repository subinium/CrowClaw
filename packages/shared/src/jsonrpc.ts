// ---------------------------------------------------------------------------
// JSON-RPC 2.0 primitives shared by the stdio protocol servers (ACP, MCP).
//
// Zero-dependency and runtime-agnostic: no `node:` imports, only the
// TextDecoder global that Node, Workers and browsers all provide. Covers the
// parts every server re-implemented slightly differently: message typing,
// classification (request / notification / response / batch), the reserved
// error codes, response builders, batch dispatch semantics, and NDJSON
// framing for newline-delimited transports.
// ---------------------------------------------------------------------------

export const JSON_RPC_VERSION = '2.0' as const;

/** Request ids. `null` is legal on requests (discouraged) and mandatory on
 *  error responses whose request id could not be determined. */
export type JsonRpcId = string | number | null;

/** Structured params: by-name (object) or by-position (array). */
export type JsonRpcParams = Record<string, unknown> | unknown[];

export interface JsonRpcRequest<P = JsonRpcParams> {
  jsonrpc: typeof JSON_RPC_VERSION;
  id: JsonRpcId;
  method: string;
  params?: P;
}

export interface JsonRpcNotification<P = JsonRpcParams> {
  jsonrpc: typeof JSON_RPC_VERSION;
  method: string;
  params?: P;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcSuccessResponse<R = unknown> {
  jsonrpc: typeof JSON_RPC_VERSION;
  id: JsonRpcId;
  result: R;
}

export interface JsonRpcErrorResponse {
  jsonrpc: typeof JSON_RPC_VERSION;
  id: JsonRpcId;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse<R = unknown> = JsonRpcSuccessResponse<R> | JsonRpcErrorResponse;

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

/** Reserved error codes from the JSON-RPC 2.0 specification. */
export const JsonRpcErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
} as const;

export type JsonRpcErrorCodeValue = (typeof JsonRpcErrorCode)[keyof typeof JsonRpcErrorCode];

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

export type JsonRpcClassified =
  | { kind: 'request'; message: JsonRpcRequest }
  | { kind: 'notification'; message: JsonRpcNotification }
  | { kind: 'response'; message: JsonRpcResponse }
  /** Not a valid JSON-RPC object. `id` is the request id when it could be
   *  read, otherwise `null`, ready to be echoed in the error response. */
  | { kind: 'invalid'; id: JsonRpcId; error: JsonRpcErrorObject };

export type JsonRpcParsed =
  | { kind: 'single'; message: JsonRpcClassified }
  | { kind: 'batch'; messages: JsonRpcClassified[] }
  | { kind: 'parse-error'; error: JsonRpcErrorObject };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isJsonRpcId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

function invalid(id: JsonRpcId, message = 'Invalid Request'): JsonRpcClassified {
  return { kind: 'invalid', id, error: { code: JsonRpcErrorCode.InvalidRequest, message } };
}

function isErrorObject(value: unknown): value is JsonRpcErrorObject {
  return isPlainObject(value) && Number.isInteger(value.code) && typeof value.message === 'string';
}

/** Classify one already-parsed JSON value (one element of a batch, or a
 *  whole non-batch payload). Never throws. */
export function classifyJsonRpcMessage(value: unknown): JsonRpcClassified {
  if (!isPlainObject(value)) return invalid(null);
  const recoveredId = 'id' in value && isJsonRpcId(value.id) ? value.id : null;
  if (value.jsonrpc !== JSON_RPC_VERSION) return invalid(recoveredId);

  if ('method' in value) {
    if (typeof value.method !== 'string') return invalid(recoveredId);
    const rawParams = value.params;
    if (rawParams !== undefined && (rawParams === null || typeof rawParams !== 'object')) {
      return invalid(recoveredId);
    }
    const params = rawParams as JsonRpcParams | undefined;
    if (!('id' in value)) {
      const notification: JsonRpcNotification = { jsonrpc: JSON_RPC_VERSION, method: value.method };
      if (params !== undefined) notification.params = params;
      return { kind: 'notification', message: notification };
    }
    if (!isJsonRpcId(value.id)) return invalid(null);
    const request: JsonRpcRequest = { jsonrpc: JSON_RPC_VERSION, id: value.id, method: value.method };
    if (params !== undefined) request.params = params;
    return { kind: 'request', message: request };
  }

  // Responses: exactly one of result/error, plus an id.
  const hasResult = 'result' in value;
  const hasError = 'error' in value;
  if (!('id' in value) || !isJsonRpcId(value.id) || hasResult === hasError) return invalid(recoveredId);
  if (hasError) {
    if (!isErrorObject(value.error)) return invalid(recoveredId);
    return { kind: 'response', message: { jsonrpc: JSON_RPC_VERSION, id: value.id, error: value.error } };
  }
  return { kind: 'response', message: { jsonrpc: JSON_RPC_VERSION, id: value.id, result: value.result } };
}

/**
 * Parse a JSON-RPC payload (one NDJSON line or an HTTP body). An empty batch
 * (`[]`) is reported as a single Invalid Request, as the spec requires.
 */
export function parseJsonRpc(text: string): JsonRpcParsed {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: 'parse-error', error: { code: JsonRpcErrorCode.ParseError, message: 'Parse error' } };
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return { kind: 'single', message: invalid(null) };
    return { kind: 'batch', messages: value.map(classifyJsonRpcMessage) };
  }
  return { kind: 'single', message: classifyJsonRpcMessage(value) };
}

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

export function jsonRpcResult<R>(id: JsonRpcId, result: R): JsonRpcSuccessResponse<R> {
  return { jsonrpc: JSON_RPC_VERSION, id, result };
}

export function jsonRpcError(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcErrorResponse {
  const error: JsonRpcErrorObject = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: JSON_RPC_VERSION, id, error };
}

export function isJsonRpcErrorResponse(response: JsonRpcResponse): response is JsonRpcErrorResponse {
  return 'error' in response;
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

export interface JsonRpcDispatchHandlers {
  /** Must resolve with the response for this request. Thrown errors become
   *  -32603 Internal error responses. */
  request(request: JsonRpcRequest): Promise<JsonRpcResponse> | JsonRpcResponse;
  /** Processed for side effects only; the spec forbids replying, even with
   *  an error. Thrown errors are swallowed. */
  notification?(notification: JsonRpcNotification): Promise<void> | void;
  /** Responses to requests this side sent (if any). Never replied to. */
  response?(response: JsonRpcResponse): Promise<void> | void;
}

async function dispatchOne(entry: JsonRpcClassified, handlers: JsonRpcDispatchHandlers): Promise<JsonRpcResponse | null> {
  switch (entry.kind) {
    case 'invalid':
      return { jsonrpc: JSON_RPC_VERSION, id: entry.id, error: entry.error };
    case 'notification':
      try { await handlers.notification?.(entry.message); } catch { /* no reply allowed */ }
      return null;
    case 'response':
      try { await handlers.response?.(entry.message); } catch { /* no reply allowed */ }
      return null;
    case 'request':
      try {
        return await handlers.request(entry.message);
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return jsonRpcError(entry.message.id, JsonRpcErrorCode.InternalError, message);
      }
  }
}

/**
 * Apply JSON-RPC reply semantics to a parsed payload. Resolves with what the
 * transport should send: a response, an array of responses for a batch, or
 * `null` when nothing may be sent (notifications, responses, or a batch made
 * only of those). Batch entries run concurrently; response order follows the
 * batch order, which the spec allows.
 */
export async function dispatchJsonRpc(
  parsed: JsonRpcParsed,
  handlers: JsonRpcDispatchHandlers,
): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
  if (parsed.kind === 'parse-error') {
    return { jsonrpc: JSON_RPC_VERSION, id: null, error: parsed.error };
  }
  if (parsed.kind === 'single') {
    return dispatchOne(parsed.message, handlers);
  }
  const results = await Promise.all(parsed.messages.map((entry) => dispatchOne(entry, handlers)));
  const responses = results.filter((r): r is JsonRpcResponse => r !== null);
  return responses.length > 0 ? responses : null;
}

// ---------------------------------------------------------------------------
// NDJSON framing
// ---------------------------------------------------------------------------

export interface NdjsonLineSplitterOptions {
  /** Drop lines that are empty or whitespace-only. Default true. */
  skipEmpty?: boolean;
}

/**
 * Incremental splitter for newline-delimited JSON streams. Feed it chunks as
 * they arrive; it returns only complete lines, keeps the partial tail for
 * the next chunk, strips a trailing `\r` (CRLF framing), and decodes byte
 * chunks with a streaming TextDecoder so multi-byte UTF-8 characters split
 * across chunks survive.
 */
export class NdjsonLineSplitter {
  private buffer = '';
  private decoder: TextDecoder | null = null;
  private readonly skipEmpty: boolean;

  constructor(options: NdjsonLineSplitterOptions = {}) {
    this.skipEmpty = options.skipEmpty ?? true;
  }

  /** Append a chunk and return the lines it completed. */
  push(chunk: string | Uint8Array): string[] {
    if (typeof chunk === 'string') {
      this.buffer += chunk;
    } else {
      this.decoder ??= new TextDecoder();
      this.buffer += this.decoder.decode(chunk, { stream: true });
    }
    const lines: string[] = [];
    let start = 0;
    let newline = this.buffer.indexOf('\n', start);
    while (newline !== -1) {
      this.emit(this.buffer.slice(start, newline), lines);
      start = newline + 1;
      newline = this.buffer.indexOf('\n', start);
    }
    if (start > 0) this.buffer = this.buffer.slice(start);
    return lines;
  }

  /** End of stream: return the unterminated final line, if any. */
  flush(): string[] {
    if (this.decoder) this.buffer += this.decoder.decode();
    const lines: string[] = [];
    const rest = this.buffer;
    this.buffer = '';
    if (rest.length > 0) this.emit(rest, lines);
    return lines;
  }

  /** Characters held back waiting for a newline. */
  get pendingLength(): number {
    return this.buffer.length;
  }

  private emit(raw: string, out: string[]): void {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (this.skipEmpty && line.trim().length === 0) return;
    out.push(line);
  }
}

/** Serialize one message as an NDJSON line (JSON.stringify never emits raw
 *  newlines, so the framing cannot be broken by payload content). */
export function encodeNdjsonLine(message: unknown): string {
  return `${JSON.stringify(message)}\n`;
}
