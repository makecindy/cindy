#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import os from 'node:os';
import { historicalDebt, readInventoryAt } from './host-channel-shards.mjs';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { GUI_EXPORTS, GUI_MEMBERS } from './host-channel-coverage.mjs';
import { isMainSource, isTestPath, MAIN_PREFIX as MAIN, SOURCE_RE } from './lib/host-main-source.mjs';

export { isMainSource, isTestPath, MAIN as MAIN_PREFIX };

const scriptRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ts = createRequire(path.join(scriptRoot, 'apps/desktop/package.json'))('typescript');

export const CONFIG_REL_PATH = 'docs/host/migration-direction-baseline.json';
const JS_RE = /\.(js|mjs|cjs)$/;
const PREFETCH_ROOTS = ['apps/host/src', 'apps/desktop/src', 'packages'];
const FS_WRITES = new Set([
  'writeFile', 'writeFileSync', 'appendFile', 'appendFileSync', 'rename', 'renameSync', 'rm', 'rmSync', 'rmdir', 'rmdirSync',
  'unlink', 'unlinkSync', 'copyFile', 'copyFileSync', 'cp', 'cpSync', 'createWriteStream', 'truncate', 'truncateSync',
]);
const STORE_FACTORIES = new Set(['createOverrideSettingsFile']);
const PROFILE_MARKER = /getPath\(\s*['"](userData|appData)['"]\s*\)|ownerScoped\w*Path|\buserData(Path|Dir)\b|getUserDataDir|resolveProfileDbPath|botProfile\w*Dir|dataOwnerPath|\bprofileDir\b/;
const WINDOW_API = new RegExp([
  `\\b(${[...GUI_EXPORTS].join('|')})\\.\\w+`,
  ...Object.entries(GUI_MEMBERS).map(([owner, members]) => `\\b${owner}\\.(${[...members].join('|')})\\b`),
  '\\bBrowserWindow\\b', '\\b[wW]ebContents\\b',
].join('|'));
const DB_RECEIVER = /(^|[.\s])(db|drizzle|tx|trx|database|sqlite)$/i;

const listable = (rel) => !/\/(node_modules|opencli-vendor)\//.test(rel)
  && (SOURCE_RE.test(rel) || (JS_RE.test(rel) && (rel.startsWith('apps/host/src/') || /^packages\/[^/]+\/src\//.test(rel))));
const splitZ = (buf) => {
  const out = [];
  for (let start = 0, end; start < buf.length; start = end + 1) {
    end = buf.indexOf(0, start);
    if (end < 0) end = buf.length;
    out.push(buf.subarray(start, end));
  }
  return out;
};
const decodePath = (buf) => {
  const text = buf.toString('utf8');
  return Buffer.from(text, 'utf8').equals(buf) ? text : null;
};

export function fsSource(root) {
  const read = (rel) => {
    try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return null; }
  };
  const list = () => {
    const out = [];
    const walk = (rel) => {
      let entries;
      try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        const child = `${rel}/${entry.name}`;
        if (entry.isDirectory()) walk(child);
        else if (listable(child)) out.push(child);
      }
    };
    for (const prefix of PREFETCH_ROOTS) walk(prefix);
    return out;
  };
  return { read, list };
}

export function gitSource(repo, ref) {
  const entries = [];
  for (const record of splitZ(execFileSync('git', ['-C', repo, 'ls-tree', '-r', '-z', ref, '--', ...PREFETCH_ROOTS], { maxBuffer: 256 << 20 }))) {
    const tab = record.indexOf(9);
    const [, type, sha] = record.subarray(0, tab).toString('latin1').split(' ');
    const name = decodePath(record.subarray(tab + 1));
    if (type === 'blob' && name && listable(name)) entries.push([name, sha]);
  }
  const raw = execFileSync('git', ['-C', repo, 'cat-file', '--batch'], { input: entries.map(([, sha]) => `${sha}\n`).join(''), maxBuffer: 1 << 30 });
  const files = new Map();
  let offset = 0;
  for (const [name] of entries) {
    const headerEnd = raw.indexOf(10, offset);
    const header = raw.subarray(offset, headerEnd).toString('latin1').split(' ');
    offset = headerEnd + 1;
    if (header[1] === 'missing') continue;
    const size = Number(header[2]);
    files.set(name, raw.subarray(offset, offset + size).toString('utf8'));
    offset += size + 1;
  }
  return { read: (rel) => files.get(rel) ?? null, list: () => [...files.keys()] };
}

function gitShow(repo, ref, rel) {
  try {
    return execFileSync('git', ['-C', repo, 'show', `${ref}:${rel}`], { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { return null; }
}

const parsed = new Map();
function parse(rel, text) {
  const key = `${rel}\u0000${createHash('sha256').update(text).digest('hex')}`;
  let sf = parsed.get(key);
  if (!sf) {
    sf = ts.createSourceFile(rel, text, ts.ScriptTarget.ESNext, true, JS_RE.test(rel) ? ts.ScriptKind.JS : rel.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    parsed.set(key, sf);
  }
  return sf;
}

export function resolveRelative(fromRel, spec, exists) {
  if (!spec.startsWith('.')) return null;
  const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  const stem = joined.replace(/\.(m|c)?js$/, '');
  for (const candidate of [joined, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`, `${joined}.ts`, `${joined}.tsx`, `${joined}/index.ts`]) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

function runtimeImports(sf) {
  const specs = [];
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const clause = stmt.importClause;
      if (clause?.isTypeOnly) continue;
      const named = clause?.namedBindings;
      if (clause && !clause.name && named && ts.isNamedImports(named) && named.elements.length && named.elements.every((el) => el.isTypeOnly)) continue;
      specs.push(stmt.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier) && !stmt.isTypeOnly) {
      specs.push(stmt.moduleSpecifier.text);
    }
  }
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.arguments.length && ts.isStringLiteralLike(node.arguments[0])
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      specs.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return specs;
}

export function hostSharedModules(source) {
  const all = new Set(source.list());
  const exists = (rel) => all.has(rel);
  const queue = [...all].filter((rel) => rel.startsWith('apps/host/src/') && !isTestPath(rel));
  const seen = new Set(queue);
  const shared = new Set();
  while (queue.length) {
    const rel = queue.pop();
    const text = source.read(rel);
    if (text == null) continue;
    const specs = runtimeImports(parse(rel, text));
    if (rel.startsWith(MAIN) && !specs.includes('electron')) shared.add(rel);
    for (const spec of specs) {
      const target = resolveRelative(rel, spec, exists);
      if (target && !seen.has(target)) { seen.add(target); queue.push(target); }
    }
  }
  return shared;
}

export const isDesktopOnly = (rel, shared) => isMainSource(rel) && !shared.has(rel) && !/Core\.tsx?$/.test(rel);

const ENTRY_SITE = /^apps\/desktop\/src\/main\/(bootstrap-electron|host-ipc-proxy)\.ts:/;

export function hostServedRows(coverage) {
  return coverage.rows
    .filter((row) => row.category === 'contract')
    .map((row) => ({ ...row, sites: (row.sites ?? [`${row.file}:${row.line}`]).filter((site) => !ENTRY_SITE.test(site)) }))
    .filter((row) => row.sites.length);
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const HOST_SRC = 'apps/host/src/';

function grepFiles(repo, ref, args, paths) {
  try {
    const out = execFileSync('git', ['-C', repo, 'grep', '-l', ...args, ...(ref ? [ref] : []), '--', ...paths], { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
    return out.split('\n').filter(Boolean).map((line) => (ref && line.startsWith(`${ref}:`) ? line.slice(ref.length + 1) : line));
  } catch { return []; }
}

export function hostImplementationFiles(repo, ref, source, channels) {
  if (!channels.length) return new Set();
  const literal = `['"\`](${channels.map(escapeRegExp).join('|')})['"\`]`;
  const seeds = new Set();
  const constants = new Set();
  for (const rel of grepFiles(repo, ref, ['-E', '-e', literal], [HOST_SRC, 'packages'])) {
    if (isTestPath(rel)) continue;
    if (rel.startsWith(HOST_SRC)) seeds.add(rel);
    const text = source.read(rel) ?? '';
    for (const match of text.matchAll(new RegExp(`export\\s+const\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*${literal}`, 'g'))) constants.add(match[1]);
  }
  if (constants.size) {
    for (const rel of grepFiles(repo, ref, ['-w', ...[...constants].flatMap((name) => ['-e', name])], [HOST_SRC])) if (!isTestPath(rel)) seeds.add(rel);
  }
  const all = new Set(source.list());
  const scope = new Set(seeds);
  let frontier = [...seeds];
  for (let depth = 0; depth < 2 && frontier.length; depth += 1) {
    const next = [];
    for (const rel of frontier) {
      const text = source.read(rel);
      if (text == null) continue;
      for (const spec of runtimeImports(parse(rel, text))) {
        const target = resolveRelative(rel, spec, (candidate) => all.has(candidate));
        if (!target || scope.has(target) || isTestPath(target)) continue;
        scope.add(target);
        next.push(target);
      }
    }
    frontier = next;
  }
  return scope;
}

export function hostWorkRows(coverage) {
  return coverage.rows.filter((row) => row.category === 'A'
    || (row.category === 'C' && (row.sub === 'backend' || (row.sub === 'two-phase' && !row.windowHalf))));
}

const lineOf = (sf, pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
const flat = (text) => text.replace(/\s+/g, ' ').trim();
const calleeText = (call) => flat(call.expression.getText());
const callKey = (call) => `${calleeText(call)}|${call.arguments[0] ? flat(call.arguments[0].getText()) : ''}`;

export function registrationCallAtLine(sf, line) {
  let startsHere = null;
  let channelHere = null;
  const visit = (node) => {
    if (lineOf(sf, node.getStart(sf)) > line || lineOf(sf, node.getEnd()) < line) return;
    if (ts.isCallExpression(node)) {
      if (!startsHere && lineOf(sf, node.getStart(sf)) === line) startsHere = node;
      if (node.arguments.length > 1 && lineOf(sf, node.arguments[0].getStart(sf)) === line) channelHere = node;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sf, visit);
  return channelHere ?? startsHere;
}

const callIndexes = new WeakMap();
function callsWithKey(sf, key) {
  let index = callIndexes.get(sf);
  if (!index) {
    index = new Map();
    const visit = (node) => {
      if (ts.isCallExpression(node) && node.arguments.length) {
        const k = callKey(node);
        const list = index.get(k) ?? [];
        list.push(node);
        index.set(k, list);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    callIndexes.set(sf, index);
  }
  return index.get(key) ?? [];
}

const isFunctionLike = (node) => node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node));
const unwrap = (node) => {
  let current = node;
  while (current && (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression?.(current) || ts.isTypeAssertionExpression(current))) current = current.expression;
  return current;
};

function fileIndex(sf) {
  if (sf.__hmdIndex) return sf.__hmdIndex;
  const declarations = new Map();
  const imports = new Map();
  const add = (name, node) => {
    const list = declarations.get(name) ?? [];
    list.push(node);
    declarations.set(name, list);
  };
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name) add(node.name.text, node);
    else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && isFunctionLike(unwrap(node.initializer))) add(node.name.text, unwrap(node.initializer));
    ts.forEachChild(node, visit);
  };
  visit(sf);
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier) || !stmt.importClause) continue;
    const spec = stmt.moduleSpecifier.text;
    const named = stmt.importClause.namedBindings;
    if (named && ts.isNamedImports(named)) {
      for (const el of named.elements) imports.set(el.name.text, { spec, name: (el.propertyName ?? el.name).text });
    } else if (named && ts.isNamespaceImport(named)) {
      imports.set(named.name.text, { spec, namespace: true });
    }
  }
  sf.__hmdIndex = { declarations, imports };
  return sf.__hmdIndex;
}

function exportedFunctions(sf, name) {
  const out = [];
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === name) out.push(stmt);
    else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === name && isFunctionLike(unwrap(decl.initializer))) out.push(unwrap(decl.initializer));
      }
    }
  }
  return out;
}

const WINDOW_INTERACTION_NAME = /^(confirm|prompt|ask|pick|choose|show)[A-Z]|(InWindow|Dialog)$/;
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const windowExports = new Map();
function isWindowText(ctx, fileRel, fileSf, text) {
  if (WINDOW_API.test(text)) return true;
  for (const [local, imported] of fileIndex(fileSf).imports) {
    if (imported.namespace || !WINDOW_INTERACTION_NAME.test(imported.name) || !new RegExp(`\\b${escapeRe(local)}\\s*\\(`).test(text)) continue;
    const target = resolveRelative(fileRel, imported.spec, (candidate) => ctx.read(candidate) != null);
    if (!target) continue;
    const key = `${target}#${imported.name}`;
    if (!windowExports.has(key)) {
      const targetText = ctx.read(target);
      windowExports.set(key, (targetText ? exportedFunctions(parse(target, targetText), imported.name) : []).some((decl) => WINDOW_API.test(decl.getText())));
    }
    if (windowExports.get(key)) return true;
  }
  return false;
}

const functionName = (node) => (node.name && ts.isIdentifier(node.name) ? node.name.text
  : node.parent && ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name) ? node.parent.name.text : '');
const isLeafStatement = (node) => ts.isExpressionStatement(node) || ts.isVariableStatement(node) || ts.isReturnStatement(node) || ts.isThrowStatement(node);
const hasNestedFunction = (node) => {
  let found = false;
  const visit = (child) => { if (!found) { if (isFunctionLike(child)) found = true; else ts.forEachChild(child, visit); } };
  ts.forEachChild(node, visit);
  return found;
};

const FORMAT_CALLS = new Set(['trim', 'trimStart', 'trimEnd', 'slice', 'substring', 'toLowerCase', 'toUpperCase', 'replace', 'replaceAll',
  'padStart', 'padEnd', 'split', 'join', 'toString', 'toFixed', 'toLocaleString', 'String', 'Number', 'Boolean', 't']);
const calledName = (call) => {
  const callee = unwrap(call.expression);
  return ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
};
const onlyFormatting = (node) => {
  let ok = true;
  const visit = (child) => {
    if (!ok) return;
    if (ts.isAwaitExpression(child) || isFunctionLike(child) || (ts.isCallExpression(child) && !FORMAT_CALLS.has(calledName(child)))) ok = false;
    else ts.forEachChild(child, visit);
  };
  visit(node);
  return ok;
};

function isPureWindowFunction(ctx, fileRel, fileSf, node) {
  if (!node.body) return false;
  if (!ts.isBlock(node.body)) return isWindowText(ctx, fileRel, fileSf, node.body.getText(fileSf));
  let windowSeen = false;
  for (const stmt of node.body.statements) {
    if (isLeafStatement(stmt) && !hasNestedFunction(stmt) && isWindowText(ctx, fileRel, fileSf, stmt.getText(fileSf))) windowSeen = true;
    else if (!(ts.isVariableStatement(stmt) || ts.isReturnStatement(stmt)) || !onlyFormatting(stmt)) return false;
  }
  return windowSeen;
}

function windowStatementLines(ctx, fileRel, fileSf, node) {
  const out = new Set();
  const visit = (child) => {
    if (isLeafStatement(child) && !hasNestedFunction(child)) {
      if (isWindowText(ctx, fileRel, fileSf, child.getText(fileSf))) {
        for (let line = lineOf(fileSf, child.getStart(fileSf)); line <= lineOf(fileSf, child.getEnd()); line++) out.add(line);
      }
      return;
    }
    ts.forEachChild(child, visit);
  };
  ts.forEachChild(node, visit);
  return out;
}

export function scopeOfCall(ctx, rel, sf, call, maxDepth = 2) {
  const lines = new Map();
  const seen = new Set();
  const queue = [];
  const enqueueNode = (fileRel, fileSf, node, depth) => {
    const id = `${fileRel}:${node.pos}:${node.end}`;
    if (seen.has(id)) return;
    seen.add(id);
    queue.push({ fileRel, fileSf, node, depth });
  };
  const resolveName = (fileRel, fileSf, name, depth, member) => {
    const index = fileIndex(fileSf);
    const imported = index.imports.get(name);
    if (!imported) {
      if (member) return;
      for (const decl of index.declarations.get(name) ?? []) enqueueNode(fileRel, fileSf, decl, depth);
      return;
    }
    const target = resolveRelative(fileRel, imported.spec, (candidate) => ctx.read(candidate) != null);
    if (!target || !ctx.desktopOnly(target)) return;
    const exportName = imported.namespace ? member : imported.name;
    if (!exportName) return;
    const targetSf = parse(target, ctx.read(target));
    for (const decl of exportedFunctions(targetSf, exportName)) enqueueNode(target, targetSf, decl, depth);
  };
  const collectRoots = (node) => {
    const fn = unwrap(node);
    if (isFunctionLike(fn)) { enqueueNode(rel, sf, fn, 0); return; }
    if (fn && ts.isIdentifier(fn)) { resolveName(rel, sf, fn.text, 0); return; }
    ts.forEachChild(node, collectRoots);
  };
  for (const arg of call.arguments.slice(1)) collectRoots(arg);
  while (queue.length) {
    const { fileRel, fileSf, node, depth } = queue.shift();
    if (!ctx.desktopOnly(fileRel)) continue;
    if (depth > 0 && WINDOW_INTERACTION_NAME.test(functionName(node)) && isPureWindowFunction(ctx, fileRel, fileSf, node)) continue;
    const start = lineOf(fileSf, node.getStart(fileSf));
    const end = lineOf(fileSf, node.getEnd());
    const excluded = windowStatementLines(ctx, fileRel, fileSf, node);
    const own = [];
    for (let line = start; line <= end; line++) if (!excluded.has(line)) own.push(line);
    if (excluded.size && own.every((line) => line === start || line === end)) continue;
    const set = lines.get(fileRel) ?? new Set();
    for (const line of own) set.add(line);
    lines.set(fileRel, set);
    if (depth >= maxDepth) continue;
    const visit = (child) => {
      if (ts.isCallExpression(child)) {
        const callee = unwrap(child.expression);
        if (ts.isIdentifier(callee)) resolveName(fileRel, fileSf, callee.text, depth + 1);
        else if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) resolveName(fileRel, fileSf, callee.expression.text, depth + 1, callee.name.text);
      }
      ts.forEachChild(child, visit);
    };
    ts.forEachChild(node, visit);
  }
  return lines;
}

const LOG_ONLY_LINE = /^(?:void\s+)?(?:this\.)?(?:log|logger|console|[A-Za-z_$][\w$]*Log(?:ger)?)\.(?:debug|info|warn|error|trace|log)\(.*\);?$/;

export function codeLineCount(text, lineSet) {
  const all = text.split('\n');
  let count = 0;
  let inBlock = false;
  for (let i = 1; i <= all.length; i++) {
    const trimmed = all[i - 1].trim();
    let code = trimmed.length > 0;
    if (inBlock) { code = false; if (trimmed.includes('*/')) inBlock = false; }
    else if (trimmed.startsWith('//')) code = false;
    else if (trimmed.startsWith('/*')) { code = false; if (!trimmed.includes('*/')) inBlock = true; }
    else if (LOG_ONLY_LINE.test(trimmed)) code = false;
    if (code && lineSet.has(i)) count++;
  }
  return count;
}

export function profilePathHelpers(source) {
  const names = new Set();
  const declared = /export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(|export\s+const\s+([A-Za-z_$][\w$]*)\s*=/g;
  for (const rel of source.list()) {
    if (!isMainSource(rel)) continue;
    const text = source.read(rel);
    if (!text || !PROFILE_MARKER.test(text)) continue;
    for (const match of text.matchAll(declared)) {
      const head = text.slice(match.index, match.index + 400);
      if (PROFILE_MARKER.test(head)) names.add(match[1] ?? match[2]);
    }
  }
  return names;
}

const TEMP_MARKER = /os\.tmpdir\(|tmpdir\(\)|getPath\(\s*['"]temp['"]\s*\)|mkdtemp/;
const TWO_PATH_WRITES = new Set(['rename', 'renameSync', 'copyFile', 'copyFileSync', 'cp', 'cpSync']);

function sqlStatements(sql) {
  const out = [];
  let current = '';
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === '-' && sql[i + 1] === '-') {
      const end = sql.indexOf('\n', i);
      current += ' ';
      i = end < 0 ? sql.length : end - 1;
    } else if (ch === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      current += ' ';
      i = end < 0 ? sql.length : end + 1;
    } else if (ch === "'") {
      let j = i + 1;
      while (j < sql.length && (sql[j] !== "'" || sql[j + 1] === "'")) j += sql[j] === "'" ? 2 : 1;
      current += "''";
      i = j;
    } else if (ch === '"' || ch === '`' || ch === '[') {
      const end = sql.indexOf(ch === '[' ? ']' : ch, i + 1);
      const stop = end < 0 ? sql.length : end;
      current += sql.slice(i, stop + 1);
      i = stop;
    } else if (ch === ';') {
      out.push(current);
      current = '';
    } else current += ch;
  }
  out.push(current);
  return out;
}

export function sqlWrites(sql) {
  const out = [];
  for (const piece of sqlStatements(sql)) {
    let stmt = piece.trim();
    if (/^with\b/i.test(stmt)) {
      const main = /\)\s*(insert|replace|update|delete)\b/i.exec(stmt);
      if (!main) continue;
      stmt = stmt.slice(main.index + main[0].length - main[1].length);
    }
    const verb = /^(insert|replace|update|delete)\b/i.exec(stmt)?.[1].toLowerCase();
    if (!verb) continue;
    const target = verb === 'update' ? /^update\s+(?:or\s+\w+\s+)?["`[]?([\w.]+)/i
      : verb === 'delete' ? /^delete\s+from\s+["`[]?([\w.]+)/i : /^(?:insert|replace)\s+(?:or\s+\w+\s+)?into\s+["`[]?([\w.]+)/i;
    out.push({ verb: verb === 'replace' ? 'insert' : verb, table: target.exec(stmt)?.[1] ?? null });
  }
  return out;
}

const sqlText = (node) => (ts.isStringLiteralLike(node) ? node.text
  : ts.isTemplateExpression(node) ? [node.head.text, ...node.templateSpans.map((span) => `x${span.literal.text}`)].join('') : null);

function bindingOf(name, from) {
  for (let node = from.parent; node; node = node.parent) {
    if (isFunctionLike(node) && node.parameters.some((param) => ts.isIdentifier(param.name) && param.name.text === name)) return null;
    if ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && ts.isVariableDeclarationList(node.initializer)
      && node.initializer.declarations.some((decl) => ts.isIdentifier(decl.name) && decl.name.text === name)) return node.expression;
    for (const stmt of node.statements ?? []) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === name) return stmt;
      if (!ts.isVariableStatement(stmt)) continue;
      const decl = stmt.declarationList.declarations.find((entry) => ts.isIdentifier(entry.name) && entry.name.text === name);
      if (decl) return decl.initializer ?? null;
    }
  }
  return null;
}

export function writeSites(rel, text, helpers = new Set()) {
  const sf = parse(rel, text);
  const helperPattern = helpers.size ? new RegExp(`\\b(${[...helpers].map(escapeRe).join('|')})\\s*\\(`) : null;
  const assigned = new Map();
  const collect = (node) => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const key = flat(node.left.getText(sf));
      assigned.set(key, [...(assigned.get(key) ?? []), node.right]);
    }
    ts.forEachChild(node, collect);
  };
  collect(sf);
  const target = (expr, depth = 0) => {
    const exprText = expr.getText(sf);
    if (PROFILE_MARKER.test(exprText) || helperPattern?.test(exprText)) return 'profile';
    if (TEMP_MARKER.test(exprText)) return 'temp';
    if (depth >= 4) return null;
    let found = null;
    const note = (kind) => { if (kind === 'profile' || (kind && !found)) found = kind; };
    const visit = (node) => {
      if (found === 'profile') return;
      if (ts.isIdentifier(node) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
        && !(ts.isPropertyAssignment(node.parent) && node.parent.name === node)) {
        const bound = bindingOf(node.text, node);
        if (bound && bound !== expr) note(target(bound, depth + 1));
      }
      if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
        for (const right of assigned.get(flat(node.getText(sf))) ?? []) if (right !== expr) note(target(right, depth + 1));
      }
      ts.forEachChild(node, visit);
    };
    visit(expr);
    return found;
  };
  const sqlite = [];
  const profile = [];
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : null;
      const receiver = ts.isPropertyAccessExpression(callee) ? flat(callee.expression.getText(sf)) : '';
      const first = node.arguments[0];
      const site = { line: lineOf(sf, node.getStart(sf)), text: flat(node.getText(sf)).slice(0, 120) };
      if (name && ['insert', 'update', 'delete'].includes(name) && node.arguments.length === 1 && ts.isIdentifier(unwrap(first)) && DB_RECEIVER.test(receiver)) {
        sqlite.push({ ...site, verb: name, table: unwrap(first).text });
      } else if (name && ['prepare', 'exec', 'run', 'execute'].includes(name) && first && sqlText(first) != null) {
        for (const write of sqlWrites(sqlText(first))) sqlite.push({ ...site, ...write });
      } else if (name && (FS_WRITES.has(name) || STORE_FACTORIES.has(name) || (/atomic/i.test(name) && /write|rename|replace/i.test(name)))) {
        const args = STORE_FACTORIES.has(name) ? node.arguments : node.arguments.slice(0, TWO_PATH_WRITES.has(name) ? 2 : 1);
        if (args.some((arg) => target(arg) === 'profile')) profile.push({ ...site, api: name });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { sqlite, profile };
}

function changedFiles(repo, base, head) {
  const out = execFileSync('git', ['-C', repo, 'diff', '-z', '--name-status', '-M', base, ...(head ? [head] : [])], { maxBuffer: 64 << 20 });
  const tokens = splitZ(out);
  const changes = [];
  const unreadable = [];
  for (let i = 0; i < tokens.length;) {
    const status = tokens[i++].toString('latin1')[0];
    const raw = tokens.slice(i, (i += status === 'R' || status === 'C' ? 2 : 1));
    const paths = raw.map(decodePath);
    if (paths.some((name) => name == null)) { unreadable.push(raw.map((buf) => buf.toString('utf8')).join(' → ')); continue; }
    if (status === 'R' || status === 'C') changes.push({ status, from: paths[0], to: paths[1] });
    else changes.push({ status, from: status === 'A' ? null : paths[0], to: status === 'D' ? null : paths[0] });
  }
  return { changes, unreadable };
}

const configOf = (text) => {
  const config = text ? JSON.parse(text) : {};
  return { allowanceLines: config.allowanceLines ?? 0, exemptions: config.exemptions ?? [], adoptable: config.adoptable ?? [], pending: config.pending ?? [] };
};

function readConfig(repo, base, head, root) {
  const policy = configOf(gitShow(repo, base, CONFIG_REL_PATH));
  const proposed = configOf(head ? gitShow(repo, head, CONFIG_REL_PATH) : fsSource(root).read(CONFIG_REL_PATH));
  const known = new Set(policy.exemptions.map((entry) => `${entry.file}\u0000${entry.check}`));
  return { ...policy, proposedExemptions: proposed.exemptions.filter((entry) => !known.has(`${entry.file}\u0000${entry.check}`)) };
}

const exempt = (config, file, check) => config.exemptions.find((entry) => entry.file === file && (entry.check === check || entry.check === '*'));

function sharedWritersOf(table, source, reachable) {
  if (!table) return [];
  const camel = table.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
  const drizzle = new RegExp(`\\.(insert|update|delete)\\(\\s*(${table}|${camel})\\s*\\)`);
  const raw = new RegExp(`(insert\\s+(or\\s+\\w+\\s+)?into|update|delete\\s+from)\\s+["\`]?${table}\\b`, 'i');
  const out = [];
  for (const rel of source.list()) {
    if (isTestPath(rel) || !(reachable.has(rel) || /Core\.tsx?$/.test(rel) || rel.startsWith('packages/') || rel.startsWith('apps/host/src/'))) continue;
    const text = source.read(rel);
    if (text && (drizzle.test(text) || raw.test(text))) out.push(rel);
    if (out.length >= 3) break;
  }
  return out;
}

export function touchedMainSources(repo, base, head) {
  const { changes, unreadable } = changedFiles(repo, base, head);
  return { changes, unreadable, touched: changes.filter((change) => change.to && isMainSource(change.to)) };
}

export function prepare({ repo, base, head, root, keepParsed = false }) {
  if (!keepParsed || parsed.size > 20000) parsed.clear();
  windowExports.clear();
  const headSource = head ? gitSource(repo, head) : fsSource(root);
  const config = readConfig(repo, base, head, root ?? repo);
  const diff = touchedMainSources(repo, base, head);
  if (!diff.touched.length) return { headSource, config, ...diff };
  return { headSource, config, ...diff, reachable: hostSharedModules(headSource), helpers: profilePathHelpers(headSource), baseSource: gitSource(repo, base) };
}

export function analyze({ repo, base, head, root, coverage, coverageError, prepared }) {
  const { headSource, config, changes, unreadable, touched, reachable, helpers, baseSource } = prepared ?? prepare({ repo, base, head, root });
  const result = { base, head: head ?? 'WORKTREE', triggered: false, incomplete: [], allowanceLines: config.allowanceLines, aImpl: { net: 0, files: [], channels: [], unresolved: [] }, adoptable: [], pending: [], writes: [], violations: [], notices: [], proposedExemptions: [] };
  if (coverageError) result.incomplete.push(coverageError);
  for (const name of unreadable) if (name.startsWith(MAIN)) result.incomplete.push(`路径不是合法 UTF-8，无法分析：${name}`);
  if (!touched.length) { result.triggered = result.incomplete.length > 0; return result; }
  result.triggered = true;
  const touchedSet = new Set(touched.map((change) => change.to));
  const deletedSet = new Set(changes.filter((change) => !change.to && isMainSource(change.from)).map((change) => change.from));
  const measured = new Set([...touchedSet, ...deletedSet]);
  const baseOf = new Map(touched.map((change) => [change.to, change.from]));
  const readBase = (rel) => baseSource.read(rel);
  const desktopOnly = (rel) => isDesktopOnly(rel, reachable);
  let baseReachable = null;
  const baseDesktopOnly = (rel) => (deletedSet.has(rel) ? isDesktopOnly(rel, (baseReachable ??= hostSharedModules(baseSource))) : desktopOnly(rel));
  const headCtx = { read: (rel) => headSource.read(rel), desktopOnly };
  const baseCtx = { read: readBase, desktopOnly: baseDesktopOnly };
  const merge = (target, lines, allowed) => {
    for (const [file, set] of lines) {
      if (!allowed.has(file)) continue;
      const into = target.get(file) ?? new Set();
      for (const line of set) into.add(line);
      target.set(file, into);
    }
  };
  const toBasePath = (rel) => (baseOf.has(rel) ? baseOf.get(rel) : rel);
  const headPathOf = new Map(touched.filter((change) => change.from).map((change) => [change.from, change.to]));
  const renamed = (scope) => new Map([...scope].map(([rel, set]) => [headPathOf.get(rel) ?? rel, set]));
  const measureChannels = (rows, historical) => {
  const unresolved = [];
  const files = [];
  const sites = new Map();
  for (const row of rows) {
    for (const site of row.sites ?? [`${row.file}:${row.line}`]) {
      const at = site.lastIndexOf(':');
      const file = site.slice(0, at);
      const line = Number(site.slice(at + 1));
      const id = `${file}:${line}`;
      const entry = sites.get(id) ?? { file, line, channels: [] };
      entry.channels.push(`${row.kind}:${row.channel}`);
      sites.set(id, entry);
    }
  }
  const headLines = new Map();
  const baseLines = new Map();
  const perChannel = [];
  for (const { file, line, channels } of sites.values()) {
    const headText = headSource.read(file);
    if (headText == null) continue;
    const headSf = parse(file, headText);
    const call = registrationCallAtLine(headSf, line);
    if (!call) { unresolved.push(`${file}:${line}`); continue; }
    const headScope = scopeOfCall(headCtx, file, headSf, call);
    const reachesTouched = [...headScope.keys()].some((rel) => touchedSet.has(rel)) || touchedSet.has(file);
    if (!reachesTouched) continue;
    merge(headLines, headScope, touchedSet);
    const key = callKey(call);
    const index = callsWithKey(headSf, key).indexOf(call);
    const basePath = toBasePath(file);
    const baseFileText = basePath ? readBase(basePath) : null;
    let baseScope = new Map();
    let origin = null;
    if (baseFileText != null) {
      const baseSf = parse(basePath, baseFileText);
      const candidates = callsWithKey(baseSf, key);
      if (candidates.length) origin = { rel: basePath, sf: baseSf, call: candidates[index] ?? candidates[0] };
    }
    for (const gone of origin ? [] : deletedSet) {
      const goneSf = parse(gone, readBase(gone) ?? '');
      const found = callsWithKey(goneSf, key)[0];
      if (found) { origin = { rel: gone, sf: goneSf, call: found }; break; }
    }
    if (origin) baseScope = renamed(scopeOfCall(baseCtx, origin.rel, origin.sf, origin.call));
    merge(baseLines, baseScope, measured);
    let headCount = 0;
    let baseCount = 0;
    for (const rel of measured) {
      if (headScope.has(rel)) headCount += codeLineCount(headSource.read(rel) ?? '', headScope.get(rel));
      const from = toBasePath(rel);
      if (baseScope.has(rel) && from) baseCount += codeLineCount(readBase(from) ?? '', baseScope.get(rel));
    }
    if (headCount !== baseCount) perChannel.push({ site: `${file}:${line}`, channels, before: baseCount, after: headCount, delta: headCount - baseCount });
  }
  const headChannels = new Set(rows.map((row) => row.channel));
  const baseChannels = new Set([...headChannels, ...historical]);
  const registrations = (sf, names) => {
    const out = [];
    const visit = (node) => {
      if (ts.isCallExpression(node) && node.arguments.length > 1 && ts.isStringLiteralLike(node.arguments[0]) && names.has(node.arguments[0].text)) out.push(node);
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return out;
  };
  for (const rel of touchedSet) {
    if (!desktopOnly(rel)) continue;
    const headSf = parse(rel, headSource.read(rel) ?? '');
    for (const call of registrations(headSf, headChannels)) merge(headLines, scopeOfCall(headCtx, rel, headSf, call), touchedSet);
    const from = toBasePath(rel);
    const baseText = from ? readBase(from) : null;
    if (baseText == null) continue;
    const baseSf = parse(from, baseText);
    for (const call of registrations(baseSf, baseChannels)) merge(baseLines, renamed(scopeOfCall(baseCtx, from, baseSf, call)), measured);
  }
  for (const rel of deletedSet) {
    if (!baseDesktopOnly(rel)) continue;
    const baseSf = parse(rel, readBase(rel) ?? '');
    for (const call of registrations(baseSf, baseChannels)) merge(baseLines, renamed(scopeOfCall(baseCtx, rel, baseSf, call)), measured);
  }
  for (const rel of measured) {
    if (!baseDesktopOnly(rel)) continue;
    const from = toBasePath(rel);
    const after = headLines.has(rel) ? codeLineCount(headSource.read(rel) ?? '', headLines.get(rel)) : 0;
    const before = baseLines.has(rel) && from ? codeLineCount(readBase(from) ?? '', baseLines.get(rel)) : 0;
    if (after || before) files.push({ file: rel, before, after, delta: after - before });
  }
  return { net: files.reduce((sum, file) => sum + file.delta, 0), files, channels: perChannel.sort((a, b) => b.delta - a.delta), unresolved };
  };
  const debt = historicalDebt(readInventoryAt(repo, base)).map((key) => key.slice(key.indexOf(':') + 1));
  result.aImpl = measureChannels(hostWorkRows(coverage), debt);
  result.served = { ...measureChannels(hostServedRows(coverage), []), hostChanges: [] };
  const perChannel = result.aImpl.channels;
  const adoptable = new Map(config.adoptable.map((entry) => [entry.channel, entry]));
  const touchedChannels = new Set(perChannel.flatMap((entry) => entry.channels.map((channel) => channel.slice(channel.indexOf(':') + 1))));
  result.adoptable = [...touchedChannels].filter((channel) => adoptable.has(channel)).map((channel) => adoptable.get(channel));
  result.pending = config.pending.filter((entry) => touchedChannels.has(entry.channel));
  for (const site of [...result.aImpl.unresolved, ...result.served.unresolved]) result.incomplete.push(`覆盖表的注册点找不到注册调用：${site}`);
  const growth = result.aImpl.files.filter((file) => file.delta > 0 && !exempt(config, file.file, 'a-impl'));
  const exemptGrowth = result.aImpl.files.filter((file) => file.delta > 0 && exempt(config, file.file, 'a-impl'));
  const netCounted = result.aImpl.net - exemptGrowth.reduce((sum, file) => sum + file.delta, 0);
  if (netCounted > config.allowanceLines && growth.length) {
    result.violations.push({ check: 'a-impl', net: netCounted, files: growth, channels: result.aImpl.channels.filter((entry) => entry.delta > 0).slice(0, 6) });
  }
  const countServed = (measured) => {
    const grown = measured.files.filter((file) => file.delta > 0);
    const isExempt = (file) => exempt(config, file.file, 'host-served');
    return {
      net: measured.net - grown.filter(isExempt).reduce((sum, file) => sum + file.delta, 0),
      files: grown.filter((file) => !isExempt(file)),
      channels: measured.channels.filter((entry) => entry.delta > 0),
    };
  };
  const served = countServed(result.served);
  if (served.net > config.allowanceLines && served.files.length) {
    const channelName = (channel) => channel.slice(channel.indexOf(':') + 1);
    const names = [...new Set(served.channels.flatMap((entry) => entry.channels.map(channelName)))];
    const scope = hostImplementationFiles(repo, head, headSource, names);
    const hostEdits = changes.map((change) => change.to).filter((rel) => rel?.startsWith(HOST_SRC) && scope.has(rel) && !isTestPath(rel));
    const editsOf = (name) => {
      if (!hostEdits.length || names.length === 1) return hostEdits;
      const own = hostImplementationFiles(repo, head, headSource, [name]);
      return hostEdits.filter((rel) => own.has(rel));
    };
    const edits = new Map(names.map((name) => [name, editsOf(name)]));
    const covered = names.filter((name) => edits.get(name).length);
    const uncovered = names.filter((name) => !edits.get(name).length);
    const part = (subset) => (subset.length === names.length ? served
      : countServed(measureChannels(hostServedRows(coverage).filter((row) => subset.includes(row.channel)), [])));
    result.served.hostChanges = [...new Set(covered.flatMap((name) => edits.get(name)))];
    if (covered.length) {
      const reviewed = part(covered);
      result.notices.push({ check: 'host-served', net: reviewed.net, files: reviewed.files, channels: reviewed.channels.slice(0, 6), hostChanges: result.served.hostChanges });
    }
    if (uncovered.length || !covered.length) {
      const missing = part(uncovered);
      if (missing.net > config.allowanceLines && missing.files.length) {
        const hostScope = covered.length ? hostImplementationFiles(repo, head, headSource, uncovered) : scope;
        result.violations.push({ check: 'host-served', net: missing.net, files: missing.files, channels: missing.channels.slice(0, 6), hostFiles: [...hostScope].filter((rel) => rel.startsWith('apps/host/')).slice(0, 4), otherHostChanges: result.served.hostChanges });
      }
    }
  }
  for (const rel of touchedSet) {
    if (!desktopOnly(rel)) continue;
    const from = toBasePath(rel);
    const after = writeSites(rel, headSource.read(rel) ?? '', helpers);
    const beforeText = from ? readBase(from) : null;
    const before = beforeText ? writeSites(from, beforeText, helpers) : { sqlite: [], profile: [] };
    for (const kind of ['sqlite', 'profile']) {
      const keyOf = kind === 'sqlite' ? (site) => `${site.verb} ${site.table ?? '?'}` : () => '';
      const tally = (list) => list.reduce((map, site) => map.set(keyOf(site), (map.get(keyOf(site)) ?? 0) + 1), new Map());
      const prior = tally(before[kind]);
      const grown = [...tally(after[kind])].filter(([key, n]) => n > (prior.get(key) ?? 0));
      const delta = grown.reduce((sum, [key, n]) => sum + n - (prior.get(key) ?? 0), 0);
      if (delta <= 0) continue;
      const known = new Set(before[kind].map((site) => site.text));
      const grownKeys = new Set(grown.map(([key]) => key));
      const added = after[kind].filter((site) => grownKeys.has(keyOf(site))).sort((x, y) => known.has(x.text) - known.has(y.text));
      const entry = { check: kind, file: rel, delta, sites: added.slice(0, 5) };
      if (kind === 'sqlite') entry.sharedWriters = [...new Set(added.flatMap((site) => sharedWritersOf(site.table, headSource, reachable).map((rel) => `${site.table}: ${rel}`)))].slice(0, 4);
      result.writes.push(entry);
      if (exempt(config, rel, kind)) result.notices.push({ ...entry, exempted: true });
      else result.violations.push(entry);
    }
  }
  const proposed = (file, check) => config.proposedExemptions.find((entry) => entry.file === file && (entry.check === check || entry.check === '*'));
  for (const violation of result.violations) {
    for (const file of violation.files ? violation.files.map((item) => item.file) : [violation.file]) {
      const entry = proposed(file, violation.check);
      if (entry && !result.proposedExemptions.includes(entry)) result.proposedExemptions.push(entry);
    }
  }
  return result;
}

export function renderReport(result) {
  if (!result.triggered) return '[host-migration-direction] 未改动桌面主进程源码，跳过。';
  const lines = [];
  if (result.incomplete.length) {
    lines.push('⚠ 分析未完成，下面的结果不完整，不能据此放行：');
    for (const reason of result.incomplete.slice(0, 8)) lines.push(`  - ${reason}`);
    lines.push('');
  }
  const net = result.aImpl.net;
  const served = result.served?.net ?? 0;
  lines.push(`[host-migration-direction] 桌面专属文件中 Host 待迁通道实现净变化 ${net >= 0 ? '+' : ''}${net} 行，Host 已接管通道的桌面实现净变化 ${served >= 0 ? '+' : ''}${served} 行（容差各 ${result.allowanceLines}）；新增持久化写入点 ${result.writes.reduce((sum, entry) => sum + entry.delta, 0)} 处。`);
  for (const violation of result.violations) {
    if (violation.check === 'a-impl') {
      lines.push('', `✗ Host 待迁通道的实现在桌面专属文件里净增 ${violation.net} 行。`);
      for (const file of violation.files) lines.push(`  - ${file.file}：${file.before} → ${file.after} 行`);
      for (const channel of violation.channels) lines.push(`    · ${channel.channels.slice(0, 3).join('、')}（${channel.site}）+${channel.delta}`);
      lines.push('  怎么改：把新增的业务逻辑写进 Host 能 import 的共享模块（同目录新建或复用 `*Core.ts`，或 `packages/*`），',
        '  桌面处理函数只留「校验发送方 → 调共享函数 → 返回结果」的转接；共享模块不得 import electron 或 *.desktop。',
        '  这一步只抽共享模块，不要顺手改 Host 路由或 manifest（黄灯通道还卡在旧桌面独占、多进程双写或外部资源交接上）。',
        '  只修几行的 bug 不会触发；确有必要留在桌面时，在 docs/host/migration-direction-baseline.json 的 exemptions 写明文件、check: "a-impl" 和原因。');
    } else if (violation.check === 'host-served') {
      lines.push('', `✗ Host 已经接管的通道，本 PR 只在桌面那份实现里净增 ${violation.net} 行，Host 那份没有跟着改。`);
      for (const file of violation.files) lines.push(`  - ${file.file}：${file.before} → ${file.after} 行`);
      for (const channel of violation.channels) lines.push(`    · ${channel.channels.slice(0, 3).join('、')}（${channel.site}）+${channel.delta}`);
      lines.push('  这些通道在 Host 模式下由 Host 处理，只写在桌面这份里的新逻辑，Host 用户用不到。',
        '  怎么改：把新增逻辑写进 Host 也在用的共享模块（同目录新建或复用 `*Core.ts`，或 `packages/*`），桌面和 Host 的处理函数都调用它；',
        `  或者在同一张单里把 Host 那份一起补上${violation.hostFiles?.length ? `（Host 处理这些通道的代码在 ${violation.hostFiles.join('、')}）` : ''}。`,
        ...(violation.otherHostChanges?.length ? [`  本 PR 改到的 Host 代码（${violation.otherHostChanges.slice(0, 3).join('、')}）只对应别的通道，不算这几条通道的 Host 那份已经跟着改。`] : []),
        '  只修几行的 bug 不会触发；只属于窗口的部分（窗口、对话框、托盘等）不计入；确属桌面独有的，在 docs/host/migration-direction-baseline.json 的 exemptions 写明文件、check: "host-served" 和原因。');
    } else {
      const label = violation.check === 'sqlite' ? 'SQLite 写入' : 'profile 目录文件写入';
      lines.push('', `✗ ${violation.file} 新增 ${violation.delta} 处${label}，该文件不在 Host 的 import 图里。`);
      for (const site of violation.sites) lines.push(`  - 第 ${site.line} 行${site.verb ? `（${site.verb} ${site.table ?? '?'}）` : ''}：${site.text}`);
      if (violation.check === 'sqlite') {
        lines.push(`  怎么改：同一张表只能有一个写入方。调用该表已有的共享写入函数${violation.sharedWriters?.length ? `（例如 ${violation.sharedWriters.join('、')}）` : ''}，`,
          '  或把写入写进 Host 可 import 的 `*Core.ts` / 共享服务，再让桌面和 Host 都调用它。');
      } else {
        lines.push('  怎么改：profile 目录里的文件由拥有它的共享服务读写。把读写放进 Host 可 import 的 store 模块（`*Core.ts` 或 `packages/*`），',
          '  桌面只调用它；纯窗口本地的设置（窗口位置、外观等）在 exemptions 里登记 check: "profile" 和原因。');
      }
    }
  }
  for (const notice of result.notices) {
    if (notice.check === 'host-served') lines.push('', `· Host 已接管的通道${notice.channels?.length ? `（${[...new Set(notice.channels.flatMap((entry) => entry.channels))].slice(0, 3).join('、')}）` : ''}，桌面那份净增 ${notice.net} 行；本 PR 同时改了 Host 那份（${notice.hostChanges.slice(0, 3).join('、')}），请评审确认两边行为一致。`);
    else lines.push('', `· 已豁免：${notice.file} 的 ${notice.check} 新增 ${notice.delta} 处。`);
  }
  for (const entry of result.proposedExemptions ?? []) {
    lines.push('', `· 本 PR 在 ${CONFIG_REL_PATH} 新增了 ${entry.file} 的 ${entry.check} 豁免。豁免只按合入前的主干生效，`,
      '  这次需要 MagicLizi 或 zqchris（不能是作者本人）按下方「急修放行」确认一次；合入后，之后的 PR 自动适用这条豁免。');
  }
  for (const entry of result.adoptable) {
    lines.push('', `· 绿灯：${entry.channel} 可以整条迁到 Host（${entry.access === 'read' ? '只读' : '有写入，先过设计评审'}）。${entry.conditions ? `准入：${entry.conditions}` : ''}做法见 docs/dev-rules/architecture-invariants.md「改到旧路径时往共用核心挪」。`);
  }
  for (const entry of result.pending) lines.push('', `· 黄灯：${entry.channel} 只抽核心，暂不整条迁到 Host。解封前提：${entry.conditions}`);
  if (!result.violations.length && !result.incomplete.length) lines.push('✓ 方向正确：没有在桌面专属文件里加 Host 该有的实现或新写入方。');
  return lines.join('\n');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

const coverageHint = (error) => (/信号/.test(error)
  ? `${error}。本 PR 没改覆盖清单脚本时先重跑一次；仍然失败请找 Host 迁移负责人处理，线上急修可按急修放行合入`
  : `${error}，先修 pnpm check:host-channels 报出的问题`);

function runCoverage(repo, coveragePath, base) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--max-old-space-size=8192', path.join(repo, 'scripts/host-channel-coverage.mjs'), '--stdout', '--base', base, '--json', coveragePath], { cwd: repo, stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, GITHUB_STEP_SUMMARY: '' } });
    child.on('error', (error) => resolve(`覆盖清单脚本没能启动（${error.message}）`));
    child.on('exit', (code, signal) => resolve(signal ? `覆盖清单脚本被信号 ${signal} 终止${signal === 'SIGABRT' ? '（多半是内存不够）' : ''}` : code === 0 ? undefined : `覆盖清单脚本退出码 ${code}`));
  });
}

if (isMain) {
  const args = process.argv.slice(2);
  const option = (name) => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };
  const repo = option('--repo') ?? scriptRoot;
  const head = option('--head');
  const base = option('--base') ?? execFileSync('git', ['-C', repo, 'merge-base', 'origin/main', head ?? 'HEAD'], { encoding: 'utf8' }).trim();
  const root = option('--root') ?? repo;
  const jsonPath = option('--json');
  const finish = (result) => {
    if (jsonPath) fs.writeFileSync(jsonPath, `${JSON.stringify(result, null, 2)}\n`);
    console.log(renderReport(result));
    if (result.incomplete.length) process.exitCode = 2;
    else if (result.violations.length && !args.includes('--report-only')) process.exitCode = 1;
  };
  try {
    const quick = touchedMainSources(repo, base, head);
    if (!quick.touched.length && !quick.unreadable.some((name) => name.startsWith(MAIN))) {
      finish({ base, head: head ?? 'WORKTREE', triggered: false, incomplete: [], violations: [] });
    } else {
      let coveragePath = option('--coverage-json');
      let tempDir = null;
      try {
        let pending = Promise.resolve(undefined);
        if (!coveragePath) {
          tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-migration-direction-'));
          coveragePath = path.join(tempDir, 'coverage.json');
          pending = runCoverage(repo, coveragePath, base);
        }
        const prepared = prepare({ repo, base, head, root });
        const coverageError = await pending;
        if (!fs.existsSync(coveragePath)) {
          console.log(`[host-migration-direction] ⚠ 分析未完成：${coverageError ? coverageHint(coverageError) : '找不到覆盖清单'}。`);
          process.exitCode = 2;
        } else {
          finish(analyze({ repo, base, head, root, prepared, coverage: JSON.parse(fs.readFileSync(coveragePath, 'utf8')), coverageError: coverageError && coverageHint(coverageError) }));
        }
      } finally {
        if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }
  } catch (error) {
    console.log(`[host-migration-direction] ⚠ 分析未完成：检查器出错（${String(error?.message ?? error).split('\n')[0].slice(0, 200)}）。先把分支和主干同步一次再推；仍然出错请找 Host 迁移负责人。`);
    process.exitCode = 2;
  }
}
