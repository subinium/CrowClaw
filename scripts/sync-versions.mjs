import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

async function main() {
  const rootPkg = JSON.parse(await fs.readFile(path.join(repoRoot, 'package.json'), 'utf-8'));
  const version = rootPkg.version;
  console.log(`Syncing all packages to v${version}`);

  const packagesDir = path.join(repoRoot, 'packages');
  const entries = await fs.readdir(packagesDir, { withFileTypes: true });
  let updated = 0;

  // Collect all workspace package names first
  const workspaceNames = new Set();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const pkgPath = path.join(packagesDir, entry.name, 'package.json');
    try {
      const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf-8'));
      if (pkg.name) workspaceNames.add(pkg.name);
    } catch { continue; }
  }

  // Version pins outside package.json files. Each pattern captures the text
  // before the version in group 1; files that do not exist are skipped
  // (e.g. wrangler.jsonc for non-Cloudflare consumers).
  const textPins = [
    {
      file: 'wrangler.jsonc',
      label: '__CROWCLAW_VERSION__',
      pattern: /("__CROWCLAW_VERSION__"\s*:\s*)"\\?"[^"]+"\\?"/,
      replacement: `$1"\\"${version}\\""`,
    },
    {
      file: 'docker-compose.yml',
      label: 'crowclaw image tag',
      pattern: /(image:\s*crowclaw:)\d+\.\d+\.\d+[0-9A-Za-z.+-]*/g,
      replacement: `$1${version}`,
    },
    {
      file: 'docs/deployment-docker.md',
      label: 'crowclaw image tag',
      pattern: /(\bcrowclaw:)\d+\.\d+\.\d+[0-9A-Za-z.+-]*/g,
      replacement: `$1${version}`,
    },
  ];
  for (const pin of textPins) {
    const filePath = path.join(repoRoot, pin.file);
    let raw;
    try {
      raw = await fs.readFile(filePath, 'utf-8');
    } catch {
      continue;
    }
    const next = raw.replace(pin.pattern, pin.replacement);
    if (next !== raw) {
      await fs.writeFile(filePath, next, 'utf-8');
      console.log(`  Updated ${pin.file} ${pin.label} -> ${version}`);
      updated++;
    }
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const pkgPath = path.join(packagesDir, entry.name, 'package.json');
    try {
      const raw = await fs.readFile(pkgPath, 'utf-8');
      const pkg = JSON.parse(raw);
      let changed = false;

      if (pkg.version !== version) {
        pkg.version = version;
        changed = true;
      }

      // Also sync inter-workspace dependency versions
      for (const depField of ['dependencies', 'devDependencies', 'peerDependencies']) {
        const deps = pkg[depField];
        if (!deps) continue;
        for (const [name, ver] of Object.entries(deps)) {
          if (workspaceNames.has(name) && ver !== version) {
            deps[name] = version;
            changed = true;
          }
        }
      }

      if (changed) {
        await fs.writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf-8');
        console.log(`  Updated ${pkg.name || entry.name} -> ${version}`);
        updated++;
      }
    } catch { continue; }
  }

  if (updated === 0) {
    console.log('All packages already in sync.');
  } else {
    console.log(`Updated ${updated} file(s).`);
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
