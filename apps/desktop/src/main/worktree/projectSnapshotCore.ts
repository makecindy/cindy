import fs from 'node:fs/promises';
import path from 'node:path';
import { readFileChunk } from '@cindy/file-browser-core';
import { GHOST_FS_WRITE_MAX_BYTES, isSafeGhostRelativePath } from '../../shared/ghost.js';
import { isReviewSensitiveCredentialPath } from '@cindy/maker-core';
import { GitExecError, gitExec } from './gitExec.js';

const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const maxBytes = 24 * 1024;
const maxReadItemBytes = 12 * 1024;
const maxPluginPageBytes = 8192;
const maxFileBytes = 4 * 1024 * 1024;
type Item = { path: string; kind: 'file' | 'directory' } | { path: string; line: number; text: string; part?: number };

function safePath(value: string): boolean {
  if (Buffer.byteLength(value) > 2048 || /[\\:\p{Cc}\p{Cf}\uFFFD]/u.test(value)) return false;
  if (value.split('/').some(part => !part || /[. ]$/.test(part) || /^(?:\.git|git~1)$/i.test(part))) return false;
  return !isReviewSensitiveCredentialPath('/' + value);
}

function pageNumber(value: unknown, fallback: number, min: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) throw new Error('Invalid snapshot page');
  return value;
}

function* entries(output: string, directory: string) {
  for (const entry of output.split('\0')) {
    const match = /^(040000 tree|100(?:644|755) blob) ([a-f0-9]+)\t(.+)$/.exec(entry);
    if (!match || !sha.test(match[2])) continue;
    const path = directory ? directory + '/' + match[3] : match[3];
    if (safePath(path)) yield { path, oid: match[2], directory: match[1] === '040000 tree' };
  }
}

function sanitizeLine(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, ' ');
}

function snippet(text: string, match: number): string {
  const start = Math.max(0, match - 240);
  const end = start + 1024;
  return (start ? '…' : '') + sanitizeLine(text.slice(start, end)) + (end < text.length ? '…' : '');
}

function clampChunkEnd(value: string, start: number, end: number): number {
  const minEnd = start + ((value.codePointAt(start) ?? 0) > 0xffff ? 2 : 1);
  const clamped = Math.min(value.length, Math.max(minEnd, end));
  if (clamped >= value.length || clamped <= minEnd) return clamped;
  const last = value.charCodeAt(clamped - 1);
  const next = value.charCodeAt(clamped);
  return last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? clamped - 1 : clamped;
}

function* chunkLine(path: string, line: number, text: string): Generator<Item> {
  const clean = sanitizeLine(text);
  const whole: Item = { path, line, text: clean };
  if (Buffer.byteLength(JSON.stringify(whole)) <= maxReadItemBytes) {
    yield whole;
    return;
  }
  let pos = 0;
  let part = 1;
  while (pos < clean.length) {
    let end = clampChunkEnd(clean, pos, pos + maxReadItemBytes);
    let chunk = clean.slice(pos, end);
    let size = Buffer.byteLength(JSON.stringify({ path, line, part, text: chunk }));
    while (size > maxReadItemBytes && end > pos + 1) {
      const nextEnd = Math.floor(pos + (end - pos) * (maxReadItemBytes * 0.9 / size));
      const shrunk = clampChunkEnd(clean, pos, nextEnd < end ? nextEnd : end - 1);
      end = shrunk < end ? shrunk : Math.max(pos + 1, end - 1);
      chunk = clean.slice(pos, end);
      size = Buffer.byteLength(JSON.stringify({ path, line, part, text: chunk }));
    }
    yield { path, line, part: part++, text: chunk };
    pos = end;
  }
}

function* matchingLines(output: string, commit: string, query: string, scope: string): Generator<Item> {
  for (let from = 0; from < output.length;) {
    const separator = output.indexOf('\0', from);
    const body = output.indexOf('\0', separator + 1);
    const end = output.indexOf('\n', body + 1);
    if (separator < 0 || body < 0 || end < 0) throw new Error('Invalid snapshot match');
    const name = output.slice(from, separator);
    const line = Number(output.slice(separator + 1, body));
    const text = output.slice(body + 1, end);
    from = end + 1;
    if (!name.startsWith(commit + ':') || !Number.isSafeInteger(line) || line < 1 || text.includes('\0')) continue;
    const path = name.slice(commit.length + 1);
    const index = text.indexOf(query);
    if (index === -1 || !safePath(path) || (scope && path !== scope && !path.startsWith(scope + '/'))) continue;
    yield { path, line, text: snippet(text, index) };
  }
}

function* readLines(path: string, source: string): Generator<Item> {
  if (source.includes('\0') || source.includes('\uFFFD')) throw new Error('Snapshot file is not UTF-8 text');
  let line = 0;
  for (let start = 0; start < source.length;) {
    const end = source.indexOf('\n', start);
    const text = source.slice(start, end === -1 ? undefined : end).replace(/\r$/, '');
    yield* chunkLine(path, ++line, text);
    if (end === -1) break;
    start = end + 1;
  }
}

export async function readPluginResult(root: string, args: Record<string, unknown>): Promise<string> {
  const file = args.path;
  if (!isSafeGhostRelativePath(file) || !safePath(file)
    || Object.keys(args).some(key => !['path', 'source', 'offset', 'limit'].includes(key))) {
    throw new Error('Invalid plugin result request');
  }
  const offset = pageNumber(args.offset, 0, 0);
  const limit = Math.min(maxPluginPageBytes, pageNumber(args.limit, maxPluginPageBytes, 4));
  const target = path.join(root, file);
  const stat = await fs.lstat(target, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(GHOST_FS_WRITE_MAX_BYTES)
    || await fs.realpath(target) !== target) throw new Error('Invalid plugin result file');
  const chunk = await readFileChunk(root, file, offset, limit);
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(chunk.data, { stream: !chunk.eof });
  if (text.includes('\0') || (!text && !chunk.eof)) throw new Error('Invalid plugin result text');
  const nextOffset = chunk.eof ? null : offset + Buffer.byteLength(text);
  return JSON.stringify({ source: 'plugin', path: file, text, offset, nextOffset });
}

export async function readProjectSnapshot(
  baseRepo: string, commit: string, operation: string, args: Record<string, unknown>,
): Promise<string> {
  const search = operation === 'snapshot_search';
  if (!sha.test(commit) || (!search && operation !== 'snapshot_list' && operation !== 'snapshot_read')
    || Object.keys(args).some(key => !['path', 'limit', 'offset'].includes(key) && !(search && key === 'query'))) {
    throw new Error('Invalid project snapshot request');
  }
  const path = args.path === undefined || args.path === '.' ? '' : args.path;
  if (typeof path !== 'string' || (path && !safePath(path)) || (!path && operation === 'snapshot_read')) {
    throw new Error('Invalid project snapshot path');
  }
  const limit = Math.min(200, pageNumber(args.limit, 80, 1));
  const offset = pageNumber(args.offset, 0, 0);
  const deadlineAtMs = performance.now() + 30_000;
  async function git(argv: string[], maxBuffer = 16 * 1024 * 1024): Promise<string> {
    try {
      return (await gitExec(['--literal-pathspecs', '--no-replace-objects', ...argv], baseRepo, {
        disableFsMonitor: true, disableAutoMaintenance: true, repairSafeDirectory: false, deadlineAtMs, maxBuffer,
        extraEnv: { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' },
      })).stdout;
    } catch (error) {
      if (argv[0] === 'grep' && error instanceof GitExecError && error.exitCode === 1 && !error.stderr) return '';
      throw new Error('Project snapshot unavailable or too large. Narrow the path or query.');
    }
  }
  if ((await git(['cat-file', '-t', commit])).trim() !== 'commit') throw new Error('Snapshot requires a commit');
  let result: Iterable<Item>;
  if (operation === 'snapshot_list') {
    const tree = await git(['ls-tree', '-z', path ? commit + ':' + path : commit]);
    result = (function* (): Generator<Item> {
      for (const entry of entries(tree, path)) yield { path: entry.path, kind: entry.directory ? 'directory' : 'file' };
    })();
  } else if (operation === 'snapshot_read') {
    const tree = await git(['ls-tree', '-z', commit, '--', path]);
    const file = [...entries(tree, '')].find(entry => entry.path === path && !entry.directory);
    if (!file) throw new Error('Snapshot file not found');
    result = readLines(path, await git(['cat-file', 'blob', file.oid], maxFileBytes));
  } else {
    const query = args.query;
    if (typeof query !== 'string' || !query.trim() || query.length > 512 || /[\r\n\0]/.test(query)) {
      throw new Error('Invalid project snapshot search');
    }
    result = matchingLines(await git(['grep', '--no-color', '--no-textconv', '--no-recurse-submodules',
      '--no-column', '--full-name', '-n', '-z', '-I', '-F', '-e', query, commit, '--', ...(path ? [path] : [])]), commit, query, path);
  }
  const items: Item[] = [];
  let seen = 0;
  let bytes = Buffer.byteLength(path) + 256;
  let nextOffset: number | null = null;
  for (const item of result) {
    if (seen++ < offset) continue;
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes > maxBytes || items.length >= limit) {
      nextOffset = offset + items.length;
      break;
    }
    items.push(item);
  }
  return JSON.stringify({ commit, path, offset, items, nextOffset });
}
