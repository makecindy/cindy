import assert from 'node:assert/strict';
import ts from 'typescript';

export function uniqueSourceNode(code, file, target, match) {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const hits = [];
  function visit(node) {
    if (match(node)) hits.push(node);
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.equal(hits.length, 1, `Cloud integration changed: ${file}: ${target}`);
  return hits[0];
}

function moduleRequests(code, file) {
  const kind = file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, kind);
  return source.statements.filter(node => ts.isImportDeclaration(node)
    || (ts.isExportDeclaration(node) && node.moduleSpecifier)
    || (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)));
}

export function addImports(code, file, lines) {
  const own = moduleRequests(code, file);
  const text = lines.join('\n');
  if (!own.length) return `${text}\n${code}`;
  const end = own[own.length - 1].end;
  return `${code.slice(0, end)}\n${text}${code.slice(end)}`;
}

export function assertImportOrderKept(before, after, file) {
  const specifiers = code => moduleRequests(code, file)
    .map(node => (node.moduleSpecifier ?? node.moduleReference.expression).text);
  const original = specifiers(before);
  assert.deepEqual(specifiers(after).slice(0, original.length), original, `Cloud overlay changed the import order of ${file}`);
}
