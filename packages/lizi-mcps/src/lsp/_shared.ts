import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { LspToolResult } from './registry.js';
import { LspMcpError } from './errors.js';
import type {
  CallHierarchyItem,
  DocumentSymbol,
  Location,
  LocationLink,
  Position,
  SymbolInformation,
} from './server/lsp-server-process.js';

export const LANGUAGE = 'typescript';

export const FILE_SIZE_LIMIT_BYTES = 10 * 1024 * 1024;

export const MAX_OUTPUT_CHARS = 100_000;

const SYMBOL_KIND_NAMES: Record<number, string> = {
  1: 'File',
  2: 'Module',
  3: 'Namespace',
  4: 'Package',
  5: 'Class',
  6: 'Method',
  7: 'Property',
  8: 'Field',
  9: 'Constructor',
  10: 'Enum',
  11: 'Interface',
  12: 'Function',
  13: 'Variable',
  14: 'Constant',
  15: 'String',
  16: 'Number',
  17: 'Boolean',
  18: 'Array',
  19: 'Object',
  20: 'Key',
  21: 'Null',
  22: 'EnumMember',
  23: 'Struct',
  24: 'Event',
  25: 'Operator',
  26: 'TypeParameter',
};

export function symbolKindName(kind: number): string {
  return SYMBOL_KIND_NAMES[kind] ?? 'Unknown';
}

export function buildTextResult(text: string, isError = false): LspToolResult {
  return {
    content: [{ type: 'text', text: truncateOutput(text) }],
    ...(isError ? { isError: true } : {}),
  };
}

export function buildErrorTextResult(errorCode: string, message: string): LspToolResult {
  return buildTextResult(`Error [${errorCode}]: ${message}`, true);
}

export function truncateOutput(text: string, max = MAX_OUTPUT_CHARS): string {
  if (text.length <= max) return text;
  const suffix = `\n\n... (truncated; output exceeded ${max} chars)`;
  return text.slice(0, max - suffix.length) + suffix;
}

export function resolveFileInWorkdir(workdir: string, file: string): string {
  const abs = path.isAbsolute(file) ? path.resolve(file) : path.resolve(workdir, file);
  const rel = path.relative(path.resolve(workdir), abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new LspMcpError('INVALID_POSITION', `file is outside workdir: ${file}`);
  }
  return abs;
}

export function uriToPath(uri: string): string | null {
  try {
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}

export function toLspPosition(line: number, character: number): Position {
  return { line: line - 1, character: character - 1 };
}

export function relativeFilePath(uri: string, workdir: string): string {
  if (!uri) return '<unknown location>';
  let abs = uri.replace(/^file:\/\//, '');
  try {
    abs = decodeURIComponent(abs);
  } catch {
  }
  if (/^\/[A-Za-z]:/.test(abs)) abs = abs.slice(1);
  if (workdir) {
    const rel = path.relative(path.resolve(workdir), abs).replaceAll('\\', '/');
    if (rel && !rel.startsWith('../') && rel !== '..') return rel;
  }
  return abs.replaceAll('\\', '/');
}

export function formatLocationText(loc: Location, workdir: string): string {
  const rel = relativeFilePath(loc.uri, workdir);
  const line = loc.range.start.line + 1;
  const character = loc.range.start.character + 1;
  return `${rel}:${line}:${character}`;
}

export function formatCallHierarchyItemText(item: CallHierarchyItem, workdir: string): string {
  if (!item.uri) return `${item.name} (${symbolKindName(item.kind)}) - <unknown location>`;
  const rel = relativeFilePath(item.uri, workdir);
  const line = item.range.start.line + 1;
  const kind = symbolKindName(item.kind);
  let out = `${item.name} (${kind}) - ${rel}:${line}`;
  if (item.detail) out += ` [${item.detail}]`;
  return out;
}

export function formatDocumentSymbolHierarchical(symbol: DocumentSymbol, depth = 0): string[] {
  const indent = '  '.repeat(depth);
  const kind = symbolKindName(symbol.kind);
  let line = `${indent}${symbol.name} (${kind})`;
  if (symbol.detail) line += ` ${symbol.detail}`;
  line += ` - Line ${symbol.range.start.line + 1}`;
  const out = [line];
  if (symbol.children && symbol.children.length > 0) {
    for (const child of symbol.children) {
      out.push(...formatDocumentSymbolHierarchical(child, depth + 1));
    }
  }
  return out;
}

export function groupLocationsByFile<T extends { uri?: string; location?: { uri: string } }>(
  items: T[],
  workdir: string,
): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const uri = 'uri' in item && item.uri ? item.uri : item.location?.uri;
    if (!uri) continue;
    const file = relativeFilePath(uri, workdir);
    const bucket = groups.get(file);
    if (bucket) bucket.push(item);
    else groups.set(file, [item]);
  }
  return groups;
}

export function normalizeLocations(
  result: Location | LocationLink | Array<Location | LocationLink> | null,
): Location[] {
  if (!result) return [];
  const items = Array.isArray(result) ? result : [result];
  return items.map((item) => {
    if ('targetUri' in item) {
      return { uri: item.targetUri, range: item.targetSelectionRange || item.targetRange };
    }
    return item;
  });
}

export function hoverContentsToText(contents: unknown): string {
  if (typeof contents === 'string') return contents;
  if (Array.isArray(contents)) {
    return contents
      .map((entry) => (typeof entry === 'string' ? entry : (entry as { value?: string })?.value ?? ''))
      .filter(Boolean)
      .join('\n\n');
  }
  if (contents && typeof contents === 'object') {
    const value = (contents as { value?: unknown }).value;
    if (typeof value === 'string') return value;
  }
  return contents == null ? '' : String(contents);
}

export function isDocumentSymbol(symbol: DocumentSymbol | SymbolInformation): symbol is DocumentSymbol {
  return 'selectionRange' in symbol;
}

const MAX_IGNORE_BYTES = 4 * 1024 * 1024;

function gitRoot(workdir: string): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    execFile('git', ['rev-parse', '--show-toplevel'], { cwd: workdir, timeout: 5_000, windowsHide: true },
      (error, stdout) => resolve(error ? null : stdout.replace(/\n$/, '')));
  }).catch(() => null);
}

function outside(relative: string): boolean {
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

async function checkoutAlias(workdir: string, root: string): Promise<string | null> {
  if (!outside(path.relative(root, workdir))) return null;
  let dir = path.resolve(workdir);
  while (true) {
    const resolved = await realpath(dir).catch(() => null);
    if (!resolved) return null;
    const relative = path.relative(root, resolved);
    if (!relative) return dir;
    if (outside(relative)) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export async function filterGitIgnoredUris(workdir: string, uris: string[]): Promise<Set<string>> {
  const uriToAbs = new Map<string, string>();
  let root: string | null | undefined;
  let alias: string | null = null;
  async function checkoutRoot() {
    if (root === undefined) {
      root = await gitRoot(workdir);
      if (root) alias = await checkoutAlias(workdir, root);
    }
    return root;
  }

  async function submodulePrefix(rejected: string, modulePath: string): Promise<string | null> {
    if (!modulePath) return null;
    const segment = path.sep + modulePath.split('/').join(path.sep) + path.sep;
    const index = rejected.indexOf(segment);
    if (index < 0) return null;
    if (index === rejected.lastIndexOf(segment)) return rejected.slice(0, index + segment.length);
    const repo = await checkoutRoot();
    for (const base of [repo, alias]) {
      if (!base) continue;
      const prefix = path.join(base, modulePath) + path.sep;
      if (rejected.startsWith(prefix)) return prefix;
    }
    return null;
  }

  for (const uri of uris) {
    if (!uri || uriToAbs.has(uri)) continue;
    let abs = uriToPath(uri);
    if (!abs || abs.includes('\0')) continue;
    const relative = path.relative(workdir, abs);
    if (!relative || path.isAbsolute(relative)) continue;
    if (outside(relative)) {
      const repo = root === undefined ? await checkoutRoot() : root;
      if (!repo) continue;
      if (alias) {
        const fromAlias = path.relative(alias, abs);
        if (!outside(fromAlias)) abs = path.join(repo, fromAlias);
      }
      if (outside(path.relative(repo, abs))) continue;
    }
    uriToAbs.set(uri, abs);
  }

  const ignoredAbs = new Set<string>();
  let batch: string[] = [];
  let bytes = 0;
  for (const file of new Set(uriToAbs.values())) {
    const size = Buffer.byteLength(file) + 1;
    if (size > MAX_IGNORE_BYTES) continue;
    if (bytes + size > MAX_IGNORE_BYTES) {
      await runGitCheckIgnore(workdir, batch, ignoredAbs, submodulePrefix);
      batch = [];
      bytes = 0;
    }
    batch.push(file);
    bytes += size;
  }
  if (batch.length) await runGitCheckIgnore(workdir, batch, ignoredAbs, submodulePrefix);

  const ignoredUris = new Set<string>();
  for (const [uri, abs] of uriToAbs) {
    if (ignoredAbs.has(abs)) ignoredUris.add(uri);
  }
  return ignoredUris;
}

function runGitCheckIgnore(
  workdir: string,
  batch: string[],
  ignored: Set<string>,
  submodulePrefix: (rejected: string, modulePath: string) => Promise<string | null>,
  retry = true,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let failed = false;
    let stdinClosedEarly = false;
    const child = execFile(
      'git',
      ['check-ignore', '--stdin', '-z'],
      {
        cwd: workdir, timeout: 5_000, windowsHide: true, encoding: 'buffer', maxBuffer: MAX_IGNORE_BYTES,
        env: { ...process.env, LC_ALL: 'C' },
      },
      (error, stdout, stderr) => {
        if (!failed && retry && error?.code === 128 && batch.length > 1) {
          const message = stderr.toString('utf8');
          const rejected = batch.find((file) => message.includes(`'${file}'`));
          if (rejected) {
            const marker = `'${rejected}' is in submodule '`;
            const start = message.indexOf(marker);
            const modulePath = start < 0 ? '' : message.slice(start + marker.length, message.lastIndexOf("'"));
            resolve(submodulePrefix(rejected, modulePath).then((prefix) => {
              const remaining = batch.filter((file) => prefix ? !file.startsWith(prefix) : file !== rejected);
              if (remaining.length) return runGitCheckIgnore(workdir, remaining, ignored, submodulePrefix, prefix !== null);
            }));
            return;
          }
        }
        if (!error && !failed && !stdinClosedEarly) {
          for (const file of stdout.toString('utf8').split('\0')) {
            if (file) ignored.add(file);
          }
        }
        resolve();
      },
    );
    const abort = () => {
      failed = true;
      child.kill();
    };
    child.stdout?.on('error', abort);
    child.stderr?.on('error', abort);
    child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EPIPE' || error.code === 'EOF') stdinClosedEarly = true;
      else abort();
    });
    child.stdin?.end(batch.join('\0') + '\0');
  }).catch(() => undefined);
}

export function fileToUri(workdir: string, file: string): string {
  return pathToFileURL(resolveFileInWorkdir(workdir, file)).toString();
}
