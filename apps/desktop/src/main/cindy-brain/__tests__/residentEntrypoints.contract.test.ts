import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';
import limits from './residentEntrypoints.json';

const root = fileURLToPath(new URL('../../', import.meta.url));
const names = new Set(['spawnResidentGhost', 'startResident', 'resumeHarnesses', 'startForRecovery']);
function enclosingFunctions(node: ts.Node): string {
  const scopeNames: string[] = [];
  for (let scope: ts.Node | undefined = node.parent; scope; scope = scope.parent) {
    if (!ts.isFunctionLike(scope)) continue;
    const parent = scope.parent;
    const name = scope.name ?? ((ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) ? parent.name : null);
    if (name) scopeNames.unshift(name.getText());
  }
  return scopeNames.join('.') || '<module>';
}

function entries() {
  const counts: Record<string, number> = {};
  for (const file of fs.readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    const rel = file.split(path.sep).join('/');
    if (!/\.[cm]?[jt]sx?$/.test(rel) || rel.includes('__tests__/') || /\.test\./.test(rel)) continue;
    const source = fs.readFileSync(path.join(root, rel), 'utf8');
    if (!/spawnResidentGhost|startResident|resumeHarnesses|startForRecovery|getGhostRuntime/.test(source)) continue;
    const ast = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const e = node.expression;
        const member = ts.isPropertyAccessExpression(e) ? e.name.text : e.getText();
        if (names.has(member) || (member === 'spawn' && ts.isPropertyAccessExpression(e) &&
            ts.isCallExpression(e.expression) && e.expression.expression.getText() === 'getGhostRuntime')) {
          const key = [rel, enclosingFunctions(node), member].join(' / ');
          counts[key] = (counts[key] ?? 0) + 1;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
  }
  return counts;
}

it('keeps startup calls inside the reviewed Desktop main functions', () => {
  for (const [key, count] of Object.entries(entries())) {
    expect(count, key).toBeLessThanOrEqual((limits as Record<string, number>)[key] ?? 0);
  }
});

it('keeps roster writes tied to the corresponding post-commit notification', () => {
  const ast = ts.createSourceFile('index.ts', fs.readFileSync(path.join(root, 'cindy-brain/index.ts'), 'utf8'),
    ts.ScriptTarget.Latest, true);
  const writes: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ['manager.update', 'manager.install', 'provisionBuiltinGhosts',
      'provisionManagedBuiltin', 'withPluginHeldForLibrarySwap', 'createDesktopGhostPackageInstaller'].includes(node.expression.getText())) {
      let scope: ts.Node = node;
      while (scope.parent && !ts.isFunctionDeclaration(scope) && !ts.isVariableDeclaration(scope)) scope = scope.parent;
      if (ts.isVariableDeclaration(scope) && !scope.getText().includes('createDesktopGhostPackageInstaller')) {
        while (scope.parent && !ts.isFunctionDeclaration(scope)) scope = scope.parent;
      }
      expect(scope.getText(), node.expression.getText()).toContain('notifyHostRosterChanged(');
      if (node.expression.getText() === 'provisionManagedBuiltin') {
        expect(ts.isAwaitExpression(node.parent)).toBe(true);
        const notification = scope.getText().indexOf('notifyHostRosterChanged(reason, ids, dataOwnerId)');
        expect(notification).toBeGreaterThan(node.getStart() - scope.getStart());
      }
      writes.push(node.expression.getText());
    }
    if (ts.isPropertyAssignment(node) && node.name.getText() === 'onNamespaceCommitted') {
      expect(node.initializer.getText()).toContain("notifyHostRosterChanged('namespace-migration'");
      writes.push('onNamespaceCommitted');
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  expect(writes.sort()).toEqual(['createDesktopGhostPackageInstaller', 'manager.update', 'manager.update',
    'onNamespaceCommitted', 'provisionManagedBuiltin', 'withPluginHeldForLibrarySwap'].sort());

  const builtinCore = fs.readFileSync(path.join(root, 'cindy-brain/restoreBuiltinPluginCore.ts'), 'utf8');
  const provision = builtinCore.indexOf('export function provisionManagedBuiltin(');
  const provisionEnd = builtinCore.indexOf('\n}', provision);
  expect(provision).toBeGreaterThanOrEqual(0);
  expect(provisionEnd).toBeGreaterThan(provision);
  expect(builtinCore.slice(provision, provisionEnd)).toContain('return provisionBuiltinGhosts({');
});
