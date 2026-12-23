import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureBridgeProcess, terminateBridgeProcess, type BridgeProcessRecord } from '../packages/runtime-node/src/bridge-process.js';
import {
  buildRuntimeToolBridgeArtifacts,
  handleCodeBridgeRoutes,
  requestBridgeSocket,
} from '../packages/runtime-node/src/bridge-routes.js';
import type { CodeBridgeSession } from '../packages/runtime-node/src/bridge-state.js';
import { routePaths } from '../packages/runtime-node/src/route-paths.js';

// v0.10.0 tool bridge: newline-delimited framing on both ends, a ready
// handshake instead of a fixed 50 ms sleep, connect-only retries, and the
// maxToolCalls budget on the socket transport.

const processes = new Map<string, BridgeProcessRecord>();
const tempDirs: string[] = [];
const servers: Server[] = [];

afterEach(() => {
  for (const sessionId of [...processes.keys()]) terminateBridgeProcess(processes, sessionId);
  for (const server of servers.splice(0)) server.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempSocketPath(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'crow-bridge-'));
  tempDirs.push(dir);
  return join(dir, `${name}.sock`);
}

async function spawnBridge(sessionId: string): Promise<BridgeProcessRecord> {
  const { socketPath } = buildRuntimeToolBridgeArtifacts(sessionId);
  return ensureBridgeProcess(processes, sessionId, socketPath);
}

function rawExchange(socketPath: string, chunks: string[], delayMs = 15): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    const client = createConnection({ path: socketPath }, async () => {
      for (const chunk of chunks) {
        client.write(chunk);
        await new Promise((r) => setTimeout(r, delayMs));
      }
    });
    client.setEncoding('utf8');
    client.on('data', (chunk) => { data += chunk; });
    client.on('end', () => resolve(data));
    client.on('error', reject);
    setTimeout(() => { client.destroy(); reject(new Error(`no reply, got: ${data}`)); }, 3000);
  });
}

describe('bridge process readiness', () => {
  it('reports socketReady only after the child is listening', async () => {
    const record = await spawnBridge('v0100-ready');
    expect(record.mode).toBe('child-process');
    expect(record.socketReady).toBe(true);
    expect(record.alive).toBe(true);
    expect(record.handle?.stdout).toBeTruthy();

    // Ready means connectable on the first attempt, no retry needed.
    const reply = await requestBridgeSocket(record.socketPath, { ping: true }, { connectAttempts: 1 });
    expect(reply).toMatchObject({ ok: true, requestWritten: true, response: { ok: true, received: { ping: true } } });
  });

  it('surfaces a listen failure instead of claiming readiness', async () => {
    const record = await ensureBridgeProcess(processes, 'v0100-bad-path', '/nonexistent-dir/crow/bridge.sock');
    expect(record.socketReady).toBe(false);
    expect(record.alive).toBe(false);
    expect(record.spawnError).toMatch(/ENOENT|EACCES|listen/);
  });
});

describe('bridge socket framing', () => {
  it('buffers a request split across chunks until the newline', async () => {
    const record = await spawnBridge('v0100-framing');
    const payload = JSON.stringify({ name: 'echo', arguments: { text: 'x'.repeat(2048) } });
    const reply = await rawExchange(record.socketPath, [payload.slice(0, 10), payload.slice(10, 900), `${payload.slice(900)}\r\n`]);
    expect(reply.endsWith('\n')).toBe(true);
    const parsed = JSON.parse(reply) as { toolResult: { toolName: string; output: string } };
    expect(parsed.toolResult.toolName).toBe('echo');
    expect(JSON.parse(parsed.toolResult.output)).toEqual({ text: 'x'.repeat(2048) });
  });

  it('still answers pre-framing clients that send one unterminated object', async () => {
    const record = await spawnBridge('v0100-legacy');
    const reply = await rawExchange(record.socketPath, [JSON.stringify({ name: 'time', arguments: {} })]);
    expect((JSON.parse(reply) as { toolResult: { toolName: string } }).toolResult.toolName).toBe('time');
  });

  it('works with the generated Python stub, which reads until the newline', async () => {
    const python = spawnSync('python3', ['--version']);
    if (python.status !== 0) return; // python3 not installed on this host
    const sessionId = 'v0100-python';
    await spawnBridge(sessionId);
    const artifacts = buildRuntimeToolBridgeArtifacts(sessionId, 3);
    const dir = mkdtempSync(join(tmpdir(), 'crow-stub-'));
    tempDirs.push(dir);
    writeFileSync(join(dir, 'crow_tools.py'), artifacts.bootstrapPython);
    const big = 'y'.repeat(100_000); // larger than a single recv(65536)
    const result = spawnSync('python3', ['-I', '-c', [
      'import json, sys',
      `sys.path.insert(0, ${JSON.stringify(dir)})`,
      'from crow_tools import call_tool',
      `print(json.dumps(call_tool("echo", {"text": ${JSON.stringify(big)}})))`,
    ].join('\n')], { encoding: 'utf8', timeout: 10_000 });
    expect(result.status, result.stderr).toBe(0);
    const reply = JSON.parse(result.stdout) as { toolResult: { output: string }; received: { maxToolCalls: number } };
    expect(JSON.parse(reply.toolResult.output)).toEqual({ text: big });
    expect(reply.received.maxToolCalls).toBe(3);
  });
});

describe('requestBridgeSocket retries', () => {
  it('retries connect errors until the socket appears', async () => {
    const socketPath = tempSocketPath('late');
    setTimeout(() => {
      const server = createServer((socket) => {
        socket.once('data', () => socket.end(`${JSON.stringify({ ok: true, late: true })}\n`));
      });
      servers.push(server);
      server.listen(socketPath);
    }, 60);
    const reply = await requestBridgeSocket(socketPath, { ping: true });
    expect(reply).toMatchObject({ ok: true, response: { late: true } });
  });

  it('never re-sends once the request was written', async () => {
    const socketPath = tempSocketPath('silent');
    let connections = 0;
    let requests = 0;
    const server = createServer((socket) => {
      connections += 1;
      socket.on('data', () => { requests += 1; }); // accept, never answer
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    const reply = await requestBridgeSocket(socketPath, { name: 'workspace.write' }, { responseTimeoutMs: 150 });
    expect(reply).toMatchObject({ ok: false, requestWritten: true, error: 'Bridge socket response timeout.' });
    expect(connections).toBe(1);
    expect(requests).toBe(1);
  });

  it('does not retry non-connect errors and reports when nothing was written', async () => {
    const reply = await requestBridgeSocket(tempSocketPath('missing'), { ping: true }, { connectAttempts: 2 });
    expect(reply.ok).toBe(false);
    expect(reply.requestWritten).toBe(false);
    expect(reply.error).toMatch(/ENOENT/);
  });
});

describe('bridge routes budget', () => {
  function routeOptions(execute: (name: string, args: unknown) => Promise<unknown>) {
    return {
      codeBridgeSessions: new Map<string, CodeBridgeSession>(),
      bridgeProcesses: processes,
      tools: { execute } as never,
    };
  }

  async function call(options: ReturnType<typeof routeOptions>, path: string, body: unknown): Promise<Response> {
    const url = new URL(`http://localhost${path}`);
    const response = await handleCodeBridgeRoutes(new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }), url, options);
    if (!response) throw new Error(`no route for ${path}`);
    return response;
  }

  it('applies maxToolCalls to socket tool calls like the runtime path', async () => {
    const options = routeOptions(async (name) => ({ toolName: name, ok: true, output: 'runtime' }));
    const spawned = await call(options, routePaths.code.bridgeSpawn, { sessionId: 'v0100-budget', maxToolCalls: 2 });
    const spawnedBody = await spawned.json() as { process: Record<string, unknown> };
    expect(spawnedBody.process.socketReady).toBe(true);
    expect(spawnedBody.process).not.toHaveProperty('handle');

    const socketCall = () => call(options, `${routePaths.code.bridgeCall}?transport=socket`, {
      sessionId: 'v0100-budget',
      payload: { name: 'echo', arguments: { n: 1 } },
    });
    expect((await socketCall()).status).toBe(200);
    // Pings are not metered.
    expect((await call(options, `${routePaths.code.bridgeCall}?transport=socket`, { sessionId: 'v0100-budget' })).status).toBe(200);
    expect((await socketCall()).status).toBe(200);
    const blocked = await socketCall();
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toMatchObject({ ok: false, error: 'Tool bridge maxToolCalls exceeded.', maxToolCalls: 2, callsUsed: 2 });

    // The runtime transport shares the same budget.
    const runtimeBlocked = await call(options, routePaths.code.bridgeCall, { sessionId: 'v0100-budget', name: 'echo' });
    expect(runtimeBlocked.status).toBe(429);
    expect(options.codeBridgeSessions.get('v0100-budget')?.activeCallCount).toBe(0);
  });

  it('releases the active call when a runtime tool throws', async () => {
    const options = routeOptions(async () => { throw new Error('tool exploded'); });
    await expect(call(options, routePaths.code.bridgeCall, { sessionId: 'v0100-throw', name: 'boom' })).rejects.toThrow('tool exploded');
    expect(options.codeBridgeSessions.get('v0100-throw')?.activeCallCount).toBe(0);
    const closed = await call(options, routePaths.code.bridgeClose, { sessionId: 'v0100-throw' });
    expect(closed.status).toBe(200);
  });
});

describe('bridge process lifetime', () => {
  it('exits once the runtime process that spawned it is gone', async () => {
    const socketPath = tempSocketPath('orphan');
    const distModule = new URL('../packages/runtime-node/dist/bridge-process.js', import.meta.url).href;
    const parent = spawnSync(process.execPath, ['--input-type=module', '-e', [
      `import { ensureBridgeProcess } from ${JSON.stringify(distModule)};`,
      `const record = await ensureBridgeProcess(new Map(), 'orphan', ${JSON.stringify(socketPath)});`,
      'console.log(JSON.stringify({ pid: record.pid, ready: record.socketReady }));',
      'process.exit(0);',
    ].join('\n')], { encoding: 'utf8', timeout: 10_000 });
    expect(parent.status, parent.stderr).toBe(0);
    const { pid, ready } = JSON.parse(parent.stdout.trim()) as { pid: number; ready: boolean };
    expect(ready).toBe(true);

    const isAlive = () => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    };
    const deadline = Date.now() + 5_000;
    while (isAlive() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    expect(isAlive()).toBe(false);
  });
});
