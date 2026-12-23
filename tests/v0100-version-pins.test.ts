import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// v0.10.0: docker-compose pinned crowclaw:0.8.2 while packages were 0.9.0.
// sync-versions.mjs now owns the non-package pins too.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const rootVersion = (JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf-8')) as { version: string }).version;
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('non-package version pins', () => {
  it('docker-compose and the Docker deployment doc use the root version', () => {
    const compose = readFileSync(join(repoRoot, 'docker-compose.yml'), 'utf-8');
    expect(compose).toContain(`image: crowclaw:${rootVersion}`);
    const doc = readFileSync(join(repoRoot, 'docs/deployment-docker.md'), 'utf-8');
    const tags = [...doc.matchAll(/\bcrowclaw:(\d+\.\d+\.\d+\S*)/g)].map((m) => m[1]);
    expect(tags.length).toBeGreaterThan(0);
    expect(new Set(tags)).toEqual(new Set([rootVersion]));
  });

  it('sync-versions rewrites stale compose, doc and wrangler pins', () => {
    const fake = mkdtempSync(join(tmpdir(), 'crow-sync-'));
    tempDirs.push(fake);
    mkdirSync(join(fake, 'scripts'));
    mkdirSync(join(fake, 'packages', 'demo'), { recursive: true });
    mkdirSync(join(fake, 'docs'));
    copyFileSync(join(repoRoot, 'scripts/sync-versions.mjs'), join(fake, 'scripts/sync-versions.mjs'));
    writeFileSync(join(fake, 'package.json'), JSON.stringify({ version: '1.2.3' }));
    writeFileSync(join(fake, 'packages/demo/package.json'), JSON.stringify({ name: '@crowclaw/demo', version: '1.2.3' }));
    writeFileSync(join(fake, 'docker-compose.yml'), 'services:\n  crowclaw:\n    image: crowclaw:0.8.2\n  caddy:\n    image: caddy:2-alpine\n');
    writeFileSync(join(fake, 'docs/deployment-docker.md'), 'docker build -t crowclaw:0.8.2 .\n  crowclaw:0.8.2-rc.1\n');
    writeFileSync(join(fake, 'wrangler.jsonc'), '{ "define": { "__CROWCLAW_VERSION__": "\\"0.8.0\\"" } }\n');

    const first = execFileSync(process.execPath, [join(fake, 'scripts/sync-versions.mjs')], { encoding: 'utf-8' });
    expect(first).toContain('docker-compose.yml');
    expect(readFileSync(join(fake, 'docker-compose.yml'), 'utf-8')).toBe('services:\n  crowclaw:\n    image: crowclaw:1.2.3\n  caddy:\n    image: caddy:2-alpine\n');
    expect(readFileSync(join(fake, 'docs/deployment-docker.md'), 'utf-8')).toBe('docker build -t crowclaw:1.2.3 .\n  crowclaw:1.2.3\n');
    expect(readFileSync(join(fake, 'wrangler.jsonc'), 'utf-8')).toContain('"__CROWCLAW_VERSION__": "\\"1.2.3\\""');

    const second = execFileSync(process.execPath, [join(fake, 'scripts/sync-versions.mjs')], { encoding: 'utf-8' });
    expect(second).toContain('All packages already in sync');
  });
});
