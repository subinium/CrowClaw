import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProviderRequest, ProviderResponse } from '@crowclaw/core';
import { createNodeRuntime } from '../packages/runtime-node/src/index.js';
import { parseCliArgs } from '../packages/cli/src/index.js';
import { runHarnessCommand, type HarnessCommandIo } from '../packages/cli/src/commands/harness.js';

class OkProvider {
  async generate(_request: ProviderRequest): Promise<ProviderResponse> {
    return { assistantMessage: 'ok' };
  }
}

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function setup() {
  dir = mkdtempSync(join(tmpdir(), 'crowclaw-harness-cli-'));
  const runtime = createNodeRuntime({ provider: new OkProvider() as never, configStorePath: join(dir, 'runtime-config.json') });
  const files = new Map<string, string>();
  const io: HarnessCommandIo = {
    readFile: async (path) => {
      const value = files.get(path);
      if (value === undefined) throw new Error('ENOENT');
      return value;
    },
    writeFile: async (path, content) => { files.set(path, content); },
    buildRequest: (url, init) => new Request(url, { ...init, headers: { 'content-type': 'application/json' } }),
  };
  return { runtime, files, io };
}

describe('crowclaw harness export|import', () => {
  it('parses the subcommand and arguments', () => {
    expect(parseCliArgs(['harness', 'import', 'h.json', '--dry-run'])).toMatchObject({
      command: 'harness',
      harnessSubcommand: 'import',
      harnessArgs: ['h.json', '--dry-run'],
    });
  });

  it('exports a document that imports back after a hand edit', async () => {
    const { runtime, files, io } = setup();
    const exported = await runHarnessCommand(runtime, 'export', ['harness.json'], io);
    expect(exported.exitCode).toBe(0);
    const doc = JSON.parse(files.get('harness.json') ?? '{}') as { version: number; prompt: { sections: Array<{ id: string }> } };
    expect(doc.version).toBe(1);

    doc.prompt.sections.reverse();
    files.set('harness.json', JSON.stringify(doc, null, 2));

    const dry = await runHarnessCommand(runtime, 'import', ['harness.json', '--dry-run'], io);
    expect(dry.exitCode).toBe(0);
    expect(dry.output).toContain('Dry run');
    expect(dry.output).toContain('prompt.sections');

    const applied = await runHarnessCommand(runtime, 'import', ['harness.json'], io);
    expect(applied.exitCode).toBe(0);
    const after = await runHarnessCommand(runtime, 'export', [], io);
    const reread = JSON.parse(after.output) as { prompt: { sections: Array<{ id: string }> } };
    expect(reread.prompt.sections.map((s) => s.id)).toEqual(doc.prompt.sections.map((s) => s.id));
  });

  it('reports validation errors with paths and a non-zero exit', async () => {
    const { runtime, files, io } = setup();
    files.set('bad.json', JSON.stringify({ version: 99 }));
    const result = await runHarnessCommand(runtime, 'import', ['bad.json'], io);
    expect(result.exitCode).toBe(1);
    expect(result.output).toMatch(/HTTP 400/);
  });

  it('rejects unreadable or non-JSON files before calling the runtime', async () => {
    const { runtime, files, io } = setup();
    expect((await runHarnessCommand(runtime, 'import', ['missing.json'], io)).output).toContain('Cannot read');
    files.set('broken.json', '{ nope');
    expect((await runHarnessCommand(runtime, 'import', ['broken.json'], io)).output).toContain('not valid JSON');
    expect((await runHarnessCommand(runtime, 'import', [], io)).exitCode).toBe(1);
  });
});
