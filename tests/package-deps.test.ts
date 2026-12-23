/**
 * v0.10.0 — dependency declarations match what each package imports.
 *
 * Scans packages/<name>/src with the TypeScript parser and checks:
 * - every runtime import (static value import/re-export, side-effect import,
 *   dynamic `import('x')`) is declared in dependencies, optionalDependencies
 *   or peerDependencies;
 * - every type-only import is declared somewhere (devDependencies allowed);
 * - every declared @crowclaw/* dependency is actually imported (an unused one
 *   once created the tools -> mcp -> sandbox-executor -> tools cycle);
 * - tsconfig project references cover the @crowclaw/* imports, so `tsc -b`
 *   builds packages in dependency order.
 */

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '..');
const PACKAGES_DIR = join(ROOT, 'packages');

/**
 * @crowclaw imports that intentionally have no tsconfig reference.
 * tools loads its optional peer sandbox-executor via dynamic import, and
 * sandbox-executor depends on tools, so a reference would be circular.
 */
const REFERENCE_EXCEPTIONS: Record<string, readonly string[]> = {
  tools: ['sandbox-executor'],
};

interface PackageJson {
  name: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

interface ImportUse {
  pkg: string;
  file: string;
  typeOnly: boolean;
}

const BUILTINS = new Set(builtinModules.flatMap((m) => [m, m.split('/')[0]!]));

function packageNameOf(specifier: string): string | null {
  if (specifier.startsWith('.') || specifier.startsWith('/')) return null;
  // node:fs, cloudflare:workers, etc. are runtime-provided.
  if (/^[a-z]+:/i.test(specifier)) return null;
  const parts = specifier.split('/');
  const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
  return BUILTINS.has(name) ? null : name;
}

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSourceFiles(full));
    else if (/\.(?:ts|tsx|mts)$/.test(entry.name) && !entry.name.endsWith('.d.ts') && !/\.test\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

function collectImports(file: string): ImportUse[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const uses: ImportUse[] = [];
  const add = (specifier: string, typeOnly: boolean) => {
    const pkg = packageNameOf(specifier);
    if (pkg) uses.push({ pkg, file, typeOnly });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const typeOnly = !!clause && (clause.isTypeOnly || (
        !clause.name
        && !!clause.namedBindings
        && ts.isNamedImports(clause.namedBindings)
        && clause.namedBindings.elements.length > 0
        && clause.namedBindings.elements.every((el) => el.isTypeOnly)
      ));
      add(node.moduleSpecifier.text, typeOnly);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const typeOnly = node.isTypeOnly || (
        !!node.exportClause
        && ts.isNamedExports(node.exportClause)
        && node.exportClause.elements.length > 0
        && node.exportClause.elements.every((el) => el.isTypeOnly)
      );
      add(node.moduleSpecifier.text, typeOnly);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)
      && ts.isStringLiteral(node.moduleReference.expression)) {
      add(node.moduleReference.expression.text, node.isTypeOnly);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [arg] = node.arguments;
      if (arg && ts.isStringLiteralLike(arg)) add(arg.text, false);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      add(node.argument.literal.text, true);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return uses;
}

interface Workspace {
  dir: string;
  manifest: PackageJson;
  imports: ImportUse[];
  references: string[];
}

function loadWorkspaces(): Workspace[] {
  return readdirSync(PACKAGES_DIR)
    .filter((dir) => existsSync(join(PACKAGES_DIR, dir, 'package.json')) && existsSync(join(PACKAGES_DIR, dir, 'src')))
    .map((dir) => {
      const manifest = JSON.parse(readFileSync(join(PACKAGES_DIR, dir, 'package.json'), 'utf8')) as PackageJson;
      const imports = listSourceFiles(join(PACKAGES_DIR, dir, 'src'))
        .flatMap(collectImports)
        .filter((use) => use.pkg !== manifest.name);
      const tsconfigPath = join(PACKAGES_DIR, dir, 'tsconfig.json');
      const tsconfig = ts.readConfigFile(tsconfigPath, ts.sys.readFile).config as { references?: Array<{ path: string }> } | undefined;
      const references = (tsconfig?.references ?? []).map((ref) => resolve(PACKAGES_DIR, dir, ref.path).split('/').pop()!);
      return { dir, manifest, imports, references };
    });
}

const workspaces = loadWorkspaces();
const rel = (file: string) => file.slice(ROOT.length + 1);

describe('package dependency declarations', () => {
  it('finds the workspace packages and their imports', () => {
    expect(workspaces.length).toBeGreaterThanOrEqual(19);
    // Sanity: the scanner sees both value and type-only imports.
    const runtimeNode = workspaces.find((w) => w.dir === 'runtime-node')!;
    expect(runtimeNode.imports.some((u) => u.pkg === '@crowclaw/core' && !u.typeOnly)).toBe(true);
    expect(runtimeNode.imports.some((u) => u.typeOnly)).toBe(true);
  });

  for (const ws of workspaces) {
    it(`${ws.manifest.name}: runtime imports are declared as dependencies or peers`, () => {
      const runtimeDeclared = new Set([
        ...Object.keys(ws.manifest.dependencies ?? {}),
        ...Object.keys(ws.manifest.optionalDependencies ?? {}),
        ...Object.keys(ws.manifest.peerDependencies ?? {}),
      ]);
      const allDeclared = new Set([...runtimeDeclared, ...Object.keys(ws.manifest.devDependencies ?? {})]);
      const problems = new Set<string>();
      for (const use of ws.imports) {
        if (!use.typeOnly && !runtimeDeclared.has(use.pkg)) problems.add(`${use.pkg} (runtime import in ${rel(use.file)})`);
        if (use.typeOnly && !allDeclared.has(use.pkg)) problems.add(`${use.pkg} (type import in ${rel(use.file)})`);
      }
      expect([...problems], `undeclared imports in packages/${ws.dir}/package.json`).toEqual([]);
    });

    it(`${ws.manifest.name}: declared @crowclaw dependencies are used`, () => {
      const imported = new Set(ws.imports.map((use) => use.pkg));
      const declared = [
        ...Object.keys(ws.manifest.dependencies ?? {}),
        ...Object.keys(ws.manifest.optionalDependencies ?? {}),
        ...Object.keys(ws.manifest.peerDependencies ?? {}),
      ].filter((name) => name.startsWith('@crowclaw/'));
      expect(declared.filter((name) => !imported.has(name)), `unused @crowclaw deps in packages/${ws.dir}/package.json`).toEqual([]);
    });

    it(`${ws.manifest.name}: tsconfig references cover @crowclaw imports`, () => {
      const exceptions = new Set(REFERENCE_EXCEPTIONS[ws.dir] ?? []);
      const needed = new Set(
        ws.imports
          .filter((use) => use.pkg.startsWith('@crowclaw/'))
          .map((use) => use.pkg.slice('@crowclaw/'.length))
          .filter((dir) => !exceptions.has(dir)),
      );
      const refs = new Set(ws.references);
      expect([...needed].filter((dir) => !refs.has(dir)), `missing references in packages/${ws.dir}/tsconfig.json`).toEqual([]);
      expect(ws.references.filter((dir) => !needed.has(dir) && !exceptions.has(dir)), `stale references in packages/${ws.dir}/tsconfig.json`).toEqual([]);
    });
  }
});
