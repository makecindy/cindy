import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import * as lockApi from '../pluginStorageLock.js';

const root = path.resolve(__dirname, '../../../../../..');
const modulePath = 'apps/desktop/src/main/cindy-brain/pluginStorageLock.ts';

it('keeps the private lock namespace exclusive to its owner across repository code and cleanup scripts', { timeout: 30_000 }, () => {
  const matches = execFileSync('git', ['-C', root, 'grep', '--untracked', '--exclude-standard', '-I', '-i', '-l', '-z',
    '-F', '.cindy-install-locks', '--', '.', ':(exclude)*.md', ':(exclude)*.txt'], { encoding: 'utf8' });
  expect(matches.split('\0').filter(Boolean).sort()).toEqual([
    'apps/desktop/src/main/cindy-brain/__tests__/pluginStorageLock.guard.test.ts',
    modulePath,
    'apps/host/src/plugins/plugin-storage-lock.test.ts',
  ]);
});

it('allows only exclusive creation and opening an existing lock database', () => {
  expect(Object.keys(lockApi)).toEqual(['tryAcquirePluginStorageLock']);
  const source = ts.createSourceFile(modulePath, fs.readFileSync(path.join(root, modulePath), 'utf8'),
    ts.ScriptTarget.Latest, true);
  const allowed = new Set(['mkdirSync', 'openSync', 'closeSync', 'fstatSync', 'lstatSync']);
  const flags: string[] = [];
  const databases: boolean[] = [];
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) &&
        /^(node:)?(fs($|\/)|original-fs$)/.test(node.moduleSpecifier.text)) {
      expect(node.moduleSpecifier.text).toBe('node:fs');
      expect(node.importClause?.name?.text).toBe('fs');
      expect(node.importClause?.namedBindings).toBeUndefined();
    }
    if (ts.isIdentifier(node) && node.text === 'fs' && !ts.isImportClause(node.parent) &&
        !ts.isQualifiedName(node.parent)) {
      const member = node.parent;
      if (!ts.isPropertyAccessExpression(member) || member.expression !== node ||
          !ts.isCallExpression(member.parent) || member.parent.expression !== member) {
        throw new Error('Lock module must use a direct filesystem call');
      }
      expect(allowed.has(member.name.text), member.name.text).toBe(true);
      if (member.name.text === 'openSync') {
        const mode = member.parent.arguments[1];
        flags.push(mode && ts.isStringLiteral(mode) ? mode.text : '');
      }
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Database') {
      const options = node.arguments?.[1];
      databases.push(!!options && ts.isObjectLiteralExpression(options) &&
        options.properties.every(property => ts.isPropertyAssignment(property) && ts.isIdentifier(property.name)) &&
        options.properties.some(property => ts.isPropertyAssignment(property) &&
          property.name.getText(source) === 'fileMustExist' && property.initializer.kind === ts.SyntaxKind.TrueKeyword));
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  expect(flags).toEqual(['wx']);
  expect(databases).toEqual([true]);
});

it('restricts startup recovery of enumerated root entries to update backups and incomplete installations', () => {
  const file = path.join(root, 'apps/desktop/src/main/cindy-brain/GhostManager.ts');
  const tree = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const manager = tree.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === 'GhostManager');
  if (!manager || !ts.isClassDeclaration(manager)) throw new Error('Missing plugin manager');
  const recovery = manager.members.find(node => node.name?.getText(tree) === 'recoverInterruptedMutationsSync');
  if (!recovery || !ts.isMethodDeclaration(recovery) || !recovery.body) throw new Error('Missing recovery');

  const uses: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isIdentifier(node) && node.text === 'entries') {
      const parent = node.parent;
      if (ts.isVariableDeclaration(parent) && parent.name === node) return;
      if (ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        uses.push('scan');
      } else if (ts.isPropertyAccessExpression(parent) && parent.name.text === 'filter' &&
          ts.isCallExpression(parent.parent)) {
        const predicate = parent.parent.arguments[0];
        if (!predicate || !ts.isArrowFunction(predicate) || !ts.isBinaryExpression(predicate.body) ||
            predicate.body.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken) throw new Error('Unrestricted backup scan');
        uses.push(predicate.body.left.getText(tree).replace(/"/g, "'"));
      } else if (ts.isForOfStatement(parent) && parent.expression === node && ts.isBlock(parent.statement)) {
        const guard = parent.statement.statements[0];
        if (!guard || !ts.isIfStatement(guard) || !ts.isContinueStatement(guard.thenStatement)) {
          throw new Error('Root cleanup must first exclude unrelated entries');
        }
        uses.push(guard.expression.getText(tree).replace(/"/g, "'"));
      } else {
        throw new Error('Review new use of the installation root during cleanup: ' + parent.getText(tree));
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(recovery.body);
  expect(uses).toEqual(['scan', "entry.name.startsWith('.cindy-updating-')", "!entry.name.startsWith('.cindy-installing-')"]);
});
