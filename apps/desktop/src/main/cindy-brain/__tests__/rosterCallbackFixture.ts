import fs from 'node:fs';
import ts from 'typescript';

export function bindRosterCallback(file: URL, name: string, deps: Record<string, unknown>) {
  const source = ts.createSourceFile(file.pathname, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const found: ts.Expression[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAssignment(node) && node.name.getText() === name) found.push(node.initializer);
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (found.length !== 1) throw new Error('Expected one callback: ' + name);
  const js = ts.transpileModule('const callback = ' + found[0]!.getText(), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return new Function(...Object.keys(deps), js + '\nreturn callback;')(...Object.values(deps));
}
