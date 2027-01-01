import fs from 'node:fs';
import path from 'node:path';

const TS_SOURCE = /\.[cm]?tsx?$/;

function readReferences(ts, file) {
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
  const modules = [];
  const add = (node) => {
    if (node && ts.isStringLiteralLike(node)) modules.push(node.text);
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier);
    else if (ts.isExternalModuleReference(node)) add(node.expression);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal);
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) add(node.arguments[0]);
    ts.forEachChild(node, visit);
  };
  visit(source);
  const paths = source.referencedFiles.map(({ fileName }) => path.resolve(path.dirname(file), fileName));
  return { modules, paths };
}

export function traceMainSources({ ts, desktop, rootFiles, options }) {
  const mainRoot = `${path.join(desktop, 'src', 'main')}${path.sep}`;
  const isMain = (file) => file.startsWith(mainRoot);
  const host = ts.createCompilerHost(options);
  const cache = ts.createModuleResolutionCache(desktop, (name) => name, options);
  const importsByFile = new Map();
  const queue = rootFiles.map((file) => path.resolve(file));
  while (queue.length > 0) {
    const file = queue.pop();
    if (importsByFile.has(file)) continue;
    const imports = new Set();
    importsByFile.set(file, imports);
    const { modules, paths } = readReferences(ts, file);
    for (const target of paths) {
      if (!TS_SOURCE.test(target) || !fs.existsSync(target)) continue;
      imports.add(target);
      queue.push(target);
    }
    for (const fileName of modules) {
      const resolved = ts.resolveModuleName(fileName, file, options, host, cache).resolvedModule;
      if (!resolved || resolved.isExternalLibraryImport || !TS_SOURCE.test(resolved.resolvedFileName)) continue;
      const target = path.resolve(resolved.resolvedFileName);
      imports.add(target);
      queue.push(target);
    }
  }

  const countMainFrom = (entry) => {
    const seen = new Set();
    const pending = [entry];
    while (pending.length > 0) {
      const file = pending.pop();
      if (seen.has(file)) continue;
      seen.add(file);
      pending.push(...(importsByFile.get(file) ?? []));
    }
    return [...seen].filter(isMain).length;
  };

  const counts = new Map();
  const entries = [];
  for (const [importer, imports] of importsByFile) {
    if (isMain(importer)) continue;
    for (const target of imports) {
      if (!isMain(target)) continue;
      if (!counts.has(target)) counts.set(target, countMainFrom(target));
      entries.push({ importer, target, mainFiles: counts.get(target) });
    }
  }
  entries.sort((a, b) => b.mainFiles - a.mainFiles || a.importer.localeCompare(b.importer));
  return { mainFiles: [...importsByFile.keys()].filter(isMain).length, entries };
}
