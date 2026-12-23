import { afterEach, describe, expect, it } from 'vitest';
import { McpJsonRpcStdioTransport } from '../packages/mcp/src/stdio-transport.js';

// v0.10.0: the MCP stdio client now frames stdout with the shared NDJSON
// splitter (bytes are decoded with a streaming TextDecoder, so multi-byte
// UTF-8 split across chunks survives) and only settles pending requests with
// real responses; server-initiated requests are answered instead.

const FAKE_SERVER = String.raw`
let buf = '';
let pingReply = null;
const writeRaw = (s) => process.stdout.write(s);
process.stdin.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let i;
  while ((i = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      // Server-initiated request that reuses the client's pending id.
      writeRaw(JSON.stringify({ jsonrpc: '2.0', id: msg.id, method: 'ping' }) + '\n');
      const bytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'caf\u00e9 \u4e2d' } } }) + '\r\n', 'utf8');
      const cut = bytes.indexOf(0xe4) + 1; // split inside the 3-byte CJK character
      writeRaw(bytes.subarray(0, cut));
      setTimeout(() => writeRaw(bytes.subarray(cut)), 20);
    } else if (msg.method === 'tools/list') {
      writeRaw(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo', description: JSON.stringify(pingReply) }] } }) + '\n');
    } else if (msg.id !== undefined && msg.method === undefined) {
      pingReply = msg;
    }
  }
});
`;

describe('McpJsonRpcStdioTransport framing', () => {
  let transport: McpJsonRpcStdioTransport | null = null;

  afterEach(async () => {
    await transport?.disconnect();
    transport = null;
  });

  it('survives split UTF-8, ignores server requests as responses, and answers ping', async () => {
    transport = new McpJsonRpcStdioTransport(
      { command: process.execPath, args: ['-e', FAKE_SERVER] },
      { autoReconnect: false, requestTimeoutMs: 5000 },
    );
    const internal = transport as unknown as {
      sendRequest(method: string, params?: Record<string, unknown>): Promise<unknown>;
    };
    const originalSend = internal.sendRequest.bind(transport);
    let initializeResult: unknown;
    internal.sendRequest = async (method, params) => {
      const result = await originalSend(method, params);
      if (method === 'initialize') initializeResult = result;
      return result;
    };

    await transport.connect();
    // Before the fix the server's `ping` (same id) resolved initialize with undefined.
    expect(initializeResult).toEqual({ serverInfo: { name: 'caf\u00e9 \u4e2d' } });

    const tools = await transport.listTools();
    expect(tools).toHaveLength(1);
    expect(JSON.parse(tools[0]!.description ?? 'null')).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
  });
});
