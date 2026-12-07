import { existsSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ts from 'typescript';
import { expect, it, vi } from 'vitest';

const bridge = vi.hoisted(() => ({ sendSync: vi.fn() }));
vi.mock('electron', () => ({ ipcRenderer: { sendSync: bridge.sendSync } }));

import { workerPrefsOwnerScopeKey } from '../workerPrefsOwnerScope';

// Unit: the sandbox bridge only accepts a main-derived opaque scope and caches
// it so repeated popover renders do not make repeated synchronous IPC calls.
it('gets one validated owner scope from main for repeated reads', () => {
  bridge.sendSync.mockReturnValue('b'.repeat(20));
  expect(workerPrefsOwnerScopeKey('scope-test-owner')).toBe('b'.repeat(20));
  expect(workerPrefsOwnerScopeKey('scope-test-owner')).toBe('b'.repeat(20));
  expect(bridge.sendSync).toHaveBeenCalledExactlyOnceWith('worker-prefs:owner-scope-key', 'scope-test-owner');
  bridge.sendSync.mockReturnValueOnce('not-a-scope');
  expect(() => workerPrefsOwnerScopeKey('bad-scope-owner')).toThrow('Owner scope unavailable');
});

function runtimeImports(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  return source.statements.flatMap(statement => {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      if (clause?.isTypeOnly || (clause && !clause.name && clause.namedBindings
        && ts.isNamedImports(clause.namedBindings)
        && clause.namedBindings.elements.every(element => element.isTypeOnly))) return [];
      return ts.isStringLiteral(statement.moduleSpecifier) ? [statement.moduleSpecifier.text] : [];
    }
    if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly || (statement.exportClause && ts.isNamedExports(statement.exportClause)
        && statement.exportClause.elements.every(element => element.isTypeOnly))) return [];
      return statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)
        ? [statement.moduleSpecifier.text] : [];
    }
    return [];
  });
}

// Guard: both windows bundle local runtime imports into sandbox preloads. A
// Node built-in anywhere in that source graph prevents electronAPI exposure.
it('keeps Node built-ins out of both sandbox preload source graphs', () => {
  const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const entries = [path.join(src, 'preload.ts'), path.join(src, 'sidebarWindowPreload.ts')];
  for (const entry of entries) {
    expect(readFileSync(entry, 'utf8')).toMatch(/workerPrefsOwnerScopeKey:\s*\(ownerId: string\)/);
  }
  const visited = new Set<string>();
  const violations: string[] = [];
  const visit = (file: string): void => {
    if (visited.has(file)) return;
    visited.add(file);
    for (const specifier of runtimeImports(file)) {
      if (isBuiltin(specifier)) {
        violations.push(`${path.relative(src, file)} → ${specifier}`);
      } else if (specifier.startsWith('.')) {
        const base = path.resolve(path.dirname(file), specifier.replace(/\.(?:m?js)$/, ''));
        const target = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, path.join(base, 'index.ts')]
          .find(candidate => existsSync(candidate));
        if (target && /\.[cm]?[jt]sx?$/.test(target)) visit(target);
      }
    }
  };
  entries.forEach(visit);
  expect(violations).toEqual([]);
});
