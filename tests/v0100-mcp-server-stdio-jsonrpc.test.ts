import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CrowClawMcpServer, McpServerStdioTransport } from '../packages/mcp-server/src/index.js';

// The stdio transport reads process.stdin and writes process.stdout directly,
// so the test swaps stdin for a PassThrough and captures stdout writes.
const originalStdin = Object.getOwnPropertyDescriptor(process, 'stdin');

function startTransport() {
  const input = new PassThrough();
  Object.defineProperty(process, 'stdin', { value: input, configurable: true });
  const writes: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    writes.push(String(chunk));
    return true;
  });
  const server = new CrowClawMcpServer({ run: async () => ({ finalResponse: 'ok' }) });
  const transport = new McpServerStdioTransport(server);
  transport.start();
  const responses = () => writes.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { input, transport, spy, responses };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

afterEach(() => {
  vi.restoreAllMocks();
  if (originalStdin) Object.defineProperty(process, 'stdin', originalStdin);
});

describe('McpServerStdioTransport JSON-RPC compliance', () => {
  it('answers parse errors with id null', async () => {
    const { input, transport, responses } = startTransport();
    input.write('{not json\n');
    await flush();
    transport.stop();
    expect(responses()).toEqual([
      { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
    ]);
  });

  it('does not reply to notifications such as notifications/initialized', async () => {
    const { input, transport, responses } = startTransport();
    input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' }) + '\n');
    await flush();
    transport.stop();
    const out = responses();
    expect(out).toHaveLength(1);
    expect(out[0]?.id).toBe(7);
  });

  it('uses id null for invalid requests without a usable id', async () => {
    const { input, transport, responses } = startTransport();
    input.write(JSON.stringify({ jsonrpc: '1.0', method: 'tools/list', id: { bad: true } }) + '\n');
    await flush();
    transport.stop();
    expect(responses()[0]).toMatchObject({ id: null, error: { code: -32600 } });
  });
});
