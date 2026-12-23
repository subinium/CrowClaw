import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  JsonRpcErrorCode,
  NdjsonLineSplitter,
  classifyJsonRpcMessage,
  dispatchJsonRpc,
  encodeNdjsonLine,
  jsonRpcError,
  jsonRpcResult,
  parseJsonRpc,
} from '@crowclaw/shared';
import { AcpServer, AcpStdioTransport, type AcpAgentLoop } from '@crowclaw/acp';

describe('shared jsonrpc: classification', () => {
  it('distinguishes requests, notifications and responses', () => {
    expect(classifyJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'a', params: { x: 1 } })).toEqual({
      kind: 'request',
      message: { jsonrpc: '2.0', id: 1, method: 'a', params: { x: 1 } },
    });
    expect(classifyJsonRpcMessage({ jsonrpc: '2.0', id: null, method: 'a' }).kind).toBe('request');
    expect(classifyJsonRpcMessage({ jsonrpc: '2.0', method: 'note', params: [1, 2] })).toEqual({
      kind: 'notification',
      message: { jsonrpc: '2.0', method: 'note', params: [1, 2] },
    });
    expect(classifyJsonRpcMessage({ jsonrpc: '2.0', id: 'r', result: null }).kind).toBe('response');
    expect(classifyJsonRpcMessage({ jsonrpc: '2.0', id: 'r', error: { code: -1, message: 'x' } }).kind).toBe('response');
  });

  it('flags invalid objects and recovers a readable id', () => {
    expect(classifyJsonRpcMessage(1)).toMatchObject({ kind: 'invalid', id: null, error: { code: -32600 } });
    expect(classifyJsonRpcMessage({ jsonrpc: '1.0', id: 5, method: 'a' })).toMatchObject({ kind: 'invalid', id: 5 });
    expect(classifyJsonRpcMessage({ jsonrpc: '2.0', id: 6, method: 7 })).toMatchObject({ kind: 'invalid', id: 6 });
    expect(classifyJsonRpcMessage({ jsonrpc: '2.0', id: 7, method: 'a', params: 'str' })).toMatchObject({ kind: 'invalid', id: 7 });
    expect(classifyJsonRpcMessage({ jsonrpc: '2.0', id: { bad: true }, method: 'a' })).toMatchObject({ kind: 'invalid', id: null });
    expect(classifyJsonRpcMessage({ jsonrpc: '2.0', id: 8, result: 1, error: { code: 1, message: 'x' } })).toMatchObject({ kind: 'invalid', id: 8 });
  });

  it('parses batches, parse errors and the empty batch', () => {
    expect(parseJsonRpc('{oops')).toEqual({ kind: 'parse-error', error: { code: -32700, message: 'Parse error' } });
    expect(parseJsonRpc('[]')).toMatchObject({ kind: 'single', message: { kind: 'invalid', id: null } });
    const batch = parseJsonRpc('[{"jsonrpc":"2.0","id":1,"method":"a"},{"jsonrpc":"2.0","method":"b"},2]');
    expect(batch.kind).toBe('batch');
    expect(batch.kind === 'batch' && batch.messages.map((m) => m.kind)).toEqual(['request', 'notification', 'invalid']);
  });

  it('builds responses without an undefined data member', () => {
    expect(jsonRpcResult(1, { ok: true })).toEqual({ jsonrpc: '2.0', id: 1, result: { ok: true } });
    expect(jsonRpcError(null, JsonRpcErrorCode.ParseError, 'Parse error')).toStrictEqual({
      jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' },
    });
  });
});

describe('shared jsonrpc: dispatch semantics', () => {
  const handlers = {
    request: vi.fn(async (req: { id: string | number | null; method: string }) => (
      req.method === 'boom' ? Promise.reject(new Error('kaput')) : jsonRpcResult(req.id, req.method)
    )),
    notification: vi.fn(async () => { throw new Error('ignored'); }),
  };

  it('never answers notifications, even when the handler throws', async () => {
    await expect(dispatchJsonRpc(parseJsonRpc('{"jsonrpc":"2.0","method":"n"}'), handlers)).resolves.toBeNull();
    expect(handlers.notification).toHaveBeenCalledTimes(1);
  });

  it('turns handler failures into -32603 for requests', async () => {
    await expect(dispatchJsonRpc(parseJsonRpc('{"jsonrpc":"2.0","id":3,"method":"boom"}'), handlers)).resolves.toEqual({
      jsonrpc: '2.0', id: 3, error: { code: -32603, message: 'kaput' },
    });
  });

  it('answers batches per entry and returns null for notification-only batches', async () => {
    const mixed = await dispatchJsonRpc(
      parseJsonRpc('[{"jsonrpc":"2.0","id":1,"method":"a"},{"jsonrpc":"2.0","method":"n"},{"foo":"bar"}]'),
      handlers,
    );
    expect(mixed).toEqual([
      { jsonrpc: '2.0', id: 1, result: 'a' },
      { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } },
    ]);
    await expect(dispatchJsonRpc(parseJsonRpc('[{"jsonrpc":"2.0","method":"n"}]'), handlers)).resolves.toBeNull();
  });
});

describe('shared jsonrpc: NDJSON splitter', () => {
  it('handles partial chunks, CRLF and blank lines', () => {
    const splitter = new NdjsonLineSplitter();
    expect(splitter.push('{"a":')).toEqual([]);
    expect(splitter.push('1}\r\n\r\n{"b":2}\n{"c"')).toEqual(['{"a":1}', '{"b":2}']);
    expect(splitter.pendingLength).toBe(4);
    expect(splitter.push(':3}')).toEqual([]);
    expect(splitter.flush()).toEqual(['{"c":3}']);
    expect(splitter.flush()).toEqual([]);
  });

  it('decodes multi-byte UTF-8 split across byte chunks', () => {
    const splitter = new NdjsonLineSplitter();
    const bytes = new TextEncoder().encode('{"t":"\u00e9\u4e2d"}\n');
    const out = [...splitter.push(bytes.slice(0, 7)), ...splitter.push(bytes.slice(7))];
    expect(out).toEqual(['{"t":"\u00e9\u4e2d"}']);
  });

  it('encodes one message per line', () => {
    expect(encodeNdjsonLine({ text: 'a\nb' })).toBe('{"text":"a\\nb"}\n');
  });
});

function makeLoop(): AcpAgentLoop & { runs: string[] } {
  const runs: string[] = [];
  return {
    runs,
    run: async (input) => {
      runs.push(input.userMessage);
      return { finalResponse: `Echo: ${input.userMessage}`, toolResults: [] };
    },
  };
}

describe('ACP JSON-RPC 2.0 compliance', () => {
  it('replies to a parse error with id null', async () => {
    const server = new AcpServer(makeLoop());
    await expect(server.handleMessage('{"jsonrpc":"2.0","id":1,"method"')).resolves.toEqual({
      jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' },
    });
  });

  it('processes notifications without replying', async () => {
    const loop = makeLoop();
    const server = new AcpServer(loop);
    const created = await server.handleMessage('{"jsonrpc":"2.0","id":1,"method":"sessions/create"}');
    const sessionId = ((created as { result: { id: string } }).result).id;

    const reply = await server.handleMessage(JSON.stringify({
      jsonrpc: '2.0', method: 'prompt/execute', params: { sessionId, message: 'fire and forget' },
    }));
    expect(reply).toBeNull();
    expect(loop.runs).toEqual(['fire and forget']);

    // Unknown-method notifications are still silent.
    await expect(server.handleMessage('{"jsonrpc":"2.0","method":"notifications/initialized"}')).resolves.toBeNull();
  });

  it('answers invalid request objects with -32600', async () => {
    const server = new AcpServer(makeLoop());
    await expect(server.handleMessage('{"jsonrpc":"2.0","id":9}')).resolves.toMatchObject({ id: 9, error: { code: -32600 } });
    await expect(server.handleMessage('"just a string"')).resolves.toMatchObject({ id: null, error: { code: -32600 } });
  });

  it('uses -32601 for unknown methods and -32602 for bad params', async () => {
    const server = new AcpServer(makeLoop());
    await expect(server.handleMessage('{"jsonrpc":"2.0","id":1,"method":"nope"}')).resolves.toMatchObject({ id: 1, error: { code: -32601 } });
    await expect(server.handleMessage('{"jsonrpc":"2.0","id":2,"method":"prompt/execute","params":{}}')).resolves.toMatchObject({ id: 2, error: { code: -32602 } });
    await expect(server.handleMessage('{"jsonrpc":"2.0","id":3,"method":"sessions/create","params":["t"]}')).resolves.toMatchObject({ id: 3, error: { code: -32602 } });
  });

  it('handles batches per spec', async () => {
    const server = new AcpServer(makeLoop());
    await expect(server.handleMessage('[]')).resolves.toMatchObject({ id: null, error: { code: -32600 } });
    const replies = await server.handleMessage(JSON.stringify([
      { jsonrpc: '2.0', id: 'a', method: 'initialize' },
      { jsonrpc: '2.0', method: 'sessions/list' },
      { jsonrpc: '2.0', id: 'b', method: 'missing' },
    ]));
    expect(Array.isArray(replies)).toBe(true);
    expect((replies as Array<{ id: unknown }>).map((r) => r.id)).toEqual(['a', 'b']);
    expect((replies as Array<{ error?: { code: number } }>)[1]?.error?.code).toBe(-32601);
    await expect(server.handleMessage('[{"jsonrpc":"2.0","method":"sessions/list"}]')).resolves.toBeNull();
  });
});

describe('AcpStdioTransport framing', () => {
  it('reassembles chunked CRLF input and writes one response line per reply', async () => {
    const input = new EventEmitter();
    const written: string[] = [];
    const transport = new AcpStdioTransport(new AcpServer(makeLoop()), {
      input: input as never,
      output: { write: (chunk: string) => { written.push(chunk); return true; } },
    });
    transport.start();

    input.emit('data', '{"jsonrpc":"2.0","id":1,"me');
    input.emit('data', Buffer.from('thod":"initialize"}\r\n{"jsonrpc":"2.0","method":"sessions/list"}\r\nnot json\n'));
    input.emit('data', '{"jsonrpc":"2.0","id":2,"method":"shutdown"}');
    input.emit('end');
    await vi.waitFor(() => expect(written).toHaveLength(3));

    const replies = written.map((line) => {
      expect(line.endsWith('\n')).toBe(true);
      return JSON.parse(line) as { id: unknown; result?: unknown; error?: { code: number } };
    });
    const byId = new Map(replies.map((r) => [JSON.stringify(r.id), r]));
    expect(byId.get('1')?.result).toBeDefined();
    expect(byId.get('null')?.error?.code).toBe(-32700);
    expect(byId.get('2')?.result).toEqual({ ok: true });
    transport.stop();
  });
});
