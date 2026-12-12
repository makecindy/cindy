import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';

export function callbacksFromSessionModule(file: string) {
  const source = ts.createSourceFile(file, readFileSync(
    resolve('src/renderer/features/cc-agent', file), 'utf8',
  ), ts.ScriptTarget.Latest, true);
  return (name: string, bindings: Record<string, unknown>) => {
    let expression: ts.Node | undefined;
    const visit = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && node.name.getText(source) === name &&
        node.initializer) {
        expression = ts.isCallExpression(node.initializer) ? node.initializer.arguments[0] : node.initializer;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (!expression) throw new Error('Missing callback ' + name + ' in ' + file);
    const js = ts.transpileModule('const callback = ' + expression.getText(source), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    return new Function(...Object.keys(bindings), js + '; return callback;')(...Object.values(bindings));
  };
}

export const loadSidebarCallback = callbacksFromSessionModule('CCAgentSidebarUpper.tsx');
