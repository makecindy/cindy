import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const desktopSrc = path.resolve(__dirname, '../..');
const main = path.join(desktopSrc, 'main');

interface Group {
  ports: string;
  bind: string;
  cores: string[];
}

const groups: Group[] = [
  {
    ports: 'usageBroadcastPorts.ts',
    bind: 'bindUsageBroadcastPorts',
    cores: [
      'sessionSpendBroadcasterCore.ts',
      'usageBroadcasterCore.ts',
      'turnCostBroadcasterCore.ts',
      'modelMismatchBroadcasterCore.ts',
    ],
  },
  {
    ports: 'maker-ipc/turnUsagePorts.ts',
    bind: 'bindTurnUsagePorts',
    cores: [
      'maker-ipc/sessionAcpTurnUsageCore.ts',
      'maker-ipc/sessionClaudeTurnUsageCore.ts',
      'maker-ipc/sessionCodexTurnUsageCore.ts',
      'maker-ipc/sessionPiTurnUsageCore.ts',
      'maker-ipc/turnUsageContextCore.ts',
      'maker-ipc/piUsageReceiptsCore.ts',
    ],
  },
];

const abs = (rel: string) => path.join(main, rel);
const wrapperOf = (core: string) => core.replace(/Core\.ts$/, '.ts');
const groupOfFile = new Map<string, Group>();
for (const group of groups) {
  groupOfFile.set(abs(group.ports), group);
  for (const core of group.cores) groupOfFile.set(abs(core), group);
}
const coreFiles = new Set(groups.flatMap(group => group.cores.map(abs)));
const portFiles = new Set(groups.map(group => abs(group.ports)));
const wrapperFiles = new Map(groups.flatMap(group => group.cores.map(core => [abs(wrapperOf(core)), group] as const)));

const parsed = new Map<string, ts.SourceFile>();
function parse(file: string): ts.SourceFile {
  let source = parsed.get(file);
  if (!source) {
    const text = fs.readFileSync(file, 'utf8').replace(/\r\n?/g, '\n');
    source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    parsed.set(file, source);
  }
  return source;
}

function resolve(from: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = path.resolve(path.dirname(from), specifier).replace(/\.(?:m?js|tsx?)$/, '');
  for (const ext of ['.ts', '.tsx', '.mts', '/index.ts']) {
    if (fs.existsSync(base + ext)) return base + ext;
  }
  return null;
}

interface Import {
  target: string;
  names: string[];
  locals: Map<string, string>;
  line: number;
}

function importsOf(file: string): Import[] {
  const source = parse(file);
  const out: Import[] = [];
  const add = (specifier: ts.Expression, names: string[], locals: Map<string, string>, at: ts.Node) => {
    if (!ts.isStringLiteralLike(specifier)) return;
    const target = resolve(file, specifier.text);
    if (target) out.push({ target, names, locals, line: source.getLineAndCharacterOfPosition(at.getStart(source)).line + 1 });
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      const names: string[] = [];
      const locals = new Map<string, string>();
      const clause = node.importClause;
      if (clause?.name) { names.push('default'); locals.set(clause.name.text, 'default'); }
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) names.push('*');
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          if (element.isTypeOnly) continue;
          const imported = (element.propertyName ?? element.name).text;
          names.push(imported);
          locals.set(element.name.text, imported);
        }
      }
      add(node.moduleSpecifier, names, locals, node);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly) {
      const clause = node.exportClause;
      const names = clause && ts.isNamedExports(clause)
        ? clause.elements.filter(element => !element.isTypeOnly).map(element => (element.propertyName ?? element.name).text)
        : ['*'];
      add(node.moduleSpecifier, names, new Map(), node);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0]) {
      add(node.arguments[0], ['*'], new Map(), node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

function productionFilesNaming(names: string[], dir = desktopSrc, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '__tests__' || entry.name === '__mocks__') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) productionFilesNaming(names, full, out);
    else if (/\.(?:ts|tsx|mts)$/.test(entry.name) && !/\.(?:test|spec|bench)\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      const text = fs.readFileSync(full, 'utf8');
      if (names.some(name => text.includes(name))) out.push(full);
    }
  }
  return out;
}

function portKeysByExport(portFile: string): Map<string, Set<string>> {
  const source = parse(portFile);
  const out = new Map<string, Set<string>>();
  const keysIn = (node: ts.Node) => {
    const keys = new Set<string>();
    const visit = (child: ts.Node) => {
      if (ts.isPropertyAccessExpression(child) && ts.isIdentifier(child.expression) && child.expression.text === 'ports') {
        keys.add(child.name.text);
      }
      if (ts.isCallExpression(child) && ts.isIdentifier(child.expression) && child.expression.text === 'port'
        && child.arguments[0] && ts.isStringLiteralLike(child.arguments[0])) {
        keys.add(child.arguments[0].text);
      }
      ts.forEachChild(child, visit);
    };
    visit(node);
    return keys;
  };
  for (const statement of source.statements) {
    const exported = ts.canHaveModifiers(statement)
      && ts.getModifiers(statement)?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
    if (!exported) continue;
    if (ts.isFunctionDeclaration(statement) && statement.name) out.set(statement.name.text, keysIn(statement));
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) out.set(declaration.name.text, keysIn(declaration));
      }
    }
  }
  return out;
}

function boundKeys(wrapper: string, bind: string): Set<string> {
  const keys = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === bind) {
      const arg = node.arguments[0];
      if (arg && ts.isObjectLiteralExpression(arg)) {
        for (const property of arg.properties) {
          if (property.name && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name))) keys.add(property.name.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(wrapper));
  return keys;
}

function boundAfterLoading(wrapper: string, seen = new Set<string>(), out = new Map<string, Set<string>>()): Map<string, Set<string>> {
  if (seen.has(wrapper)) return out;
  seen.add(wrapper);
  const group = wrapperFiles.get(wrapper)!;
  const keys = out.get(abs(group.ports)) ?? new Set<string>();
  for (const key of boundKeys(wrapper, group.bind)) keys.add(key);
  out.set(abs(group.ports), keys);
  for (const imported of importsOf(wrapper)) {
    if (wrapperFiles.has(imported.target)) boundAfterLoading(imported.target, seen, out);
  }
  return out;
}

function coresLoadedWith(core: string, out = new Set<string>()): Set<string> {
  if (out.has(core)) return out;
  out.add(core);
  for (const imported of importsOf(core)) {
    if (coreFiles.has(imported.target)) coresLoadedWith(imported.target, out);
  }
  return out;
}

const rel = (file: string) => path.relative(desktopSrc, file).split(path.sep).join('/');

function isCalled(id: ts.Identifier): boolean {
  const callee = (node: ts.Node) => (ts.isCallExpression(node.parent) || ts.isNewExpression(node.parent)) && node.parent.expression === node
    || ts.isTaggedTemplateExpression(node.parent) && node.parent.tag === node;
  if (callee(id)) return true;
  const member = id.parent;
  return (ts.isPropertyAccessExpression(member) || ts.isElementAccessExpression(member)) && member.expression === id && callee(member);
}

describe('usage cores and their ports on the desktop', () => {
  it('only the wrappers and the sibling cores import a core or a port module; wrappers take only the bind function', () => {
    const violations: string[] = [];
    const names = [...groupOfFile.keys()].map(file => path.basename(file, '.ts'));
    for (const file of productionFilesNaming(names)) {
      for (const imported of importsOf(file)) {
        const group = groupOfFile.get(imported.target);
        if (!group) continue;
        const sibling = groupOfFile.get(file) === group && coreFiles.has(file);
        const ownWrapper = coreFiles.has(imported.target) && file === abs(wrapperOf(path.relative(main, imported.target)));
        const wrapperBind = portFiles.has(imported.target) && wrapperFiles.get(file) === group
          && imported.names.length === 1 && imported.names[0] === group.bind;
        if (!sibling && !ownWrapper && !wrapperBind) {
          violations.push(`${rel(file)}:${imported.line} imports ${rel(imported.target)} (${imported.names.join(', ') || 'side effect'})`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('every port a core uses, with the cores it imports, is bound by its wrapper or a wrapper that wrapper imports', () => {
    const unbound: string[] = [];
    for (const group of groups) {
      for (const core of group.cores) {
        const bound = boundAfterLoading(abs(wrapperOf(core)));
        for (const loaded of coresLoadedWith(abs(core))) {
          for (const imported of importsOf(loaded)) {
            if (!portFiles.has(imported.target)) continue;
            const keysByExport = portKeysByExport(imported.target);
            for (const name of imported.names) {
              const keys = keysByExport.get(name);
              if (!keys) { unbound.push(`${rel(loaded)} imports ${name}, which ${rel(imported.target)} does not export as a port`); continue; }
              for (const key of keys) {
                if (!bound.get(imported.target)?.has(key)) {
                  unbound.push(`${wrapperOf(core)} loads ${rel(loaded)}, which uses ${key} from ${rel(imported.target)}; nothing it loads binds it`);
                }
              }
            }
          }
        }
      }
    }
    expect(unbound).toEqual([]);
  });

  it('a wrapper imports the wrapper of each sibling core its core imports', () => {
    const missing: string[] = [];
    for (const group of groups) {
      for (const core of group.cores) {
        const wrapperImports = new Set(importsOf(abs(wrapperOf(core))).map(imported => imported.target));
        for (const imported of importsOf(abs(core))) {
          if (!coreFiles.has(imported.target)) continue;
          const siblingWrapper = abs(wrapperOf(path.relative(main, imported.target)));
          if (!wrapperImports.has(siblingWrapper)) missing.push(`${wrapperOf(core)} does not import ${rel(siblingWrapper)}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('no core calls a port while its module loads', () => {
    const atLoad: string[] = [];
    for (const group of groups) {
      for (const core of group.cores) {
        const source = parse(abs(core));
        const portLocals = new Set<string>();
        for (const imported of importsOf(abs(core))) {
          if (portFiles.has(imported.target)) for (const local of imported.locals.keys()) portLocals.add(local);
        }
        const visit = (node: ts.Node, deferred: boolean) => {
          if (ts.isImportDeclaration(node) || ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
          const runsLater = deferred || ts.isFunctionLike(node);
          if (!runsLater && ts.isIdentifier(node) && portLocals.has(node.text) && isCalled(node)) {
            atLoad.push(`${core}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1} ${node.text}`);
          }
          ts.forEachChild(node, child => visit(child, runsLater));
        };
        visit(source, false);
      }
    }
    expect(atLoad).toEqual([]);
  });
});
