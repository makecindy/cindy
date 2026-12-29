import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  SUPPORTED_TEXT_EXTS,
  KNOWN_TEXT_FILENAMES,
} from '../textFileExts.js';
import { createRipgrepStderrTracker } from '../ripgrepStderr.js';
import type { SearchEvent, SearchMatch, SearchQuery } from './types.js';

const BRACE_UNSAFE_GLOB_CHARS = /[{},\\/*?[\]!]/u;
const MAX_BRACE_GLOB_ARG_LENGTH = 4096;

function appendBraceGlobs(
  args: string[],
  items: readonly string[],
  prefix: string,
  maxLength = MAX_BRACE_GLOB_ARG_LENGTH,
): void {
  if (items.length === 0) return;
  if (items.length === 1) {
    args.push('--iglob', `${prefix}${items[0]}`);
    return;
  }
  const wrapperLength = prefix.length + 2;
  let chunk: string[] = [];
  let chunkLength = wrapperLength;
  const flush = () => {
    if (chunk.length === 0) return;
    args.push('--iglob', chunk.length === 1 ? `${prefix}${chunk[0]}` : `${prefix}{${chunk.join(',')}}`);
    chunk = [];
    chunkLength = wrapperLength;
  };
  for (const item of items) {
    const addedLength = item.length + (chunk.length > 0 ? 1 : 0);
    if (chunk.length > 0 && chunkLength + addedLength > maxLength) {
      flush();
    }
    chunk.push(item);
    chunkLength += item.length + (chunk.length > 1 ? 1 : 0);
  }
  flush();
}

export function buildTextFileGlobArgs(
  exts: Iterable<string>,
  filenames: Iterable<string>,
  maxArgLength = MAX_BRACE_GLOB_ARG_LENGTH,
): string[] {
  const args: string[] = [];
  const seenExts = new Set<string>();
  const braceExtSuffixes: string[] = [];
  const fallbackExts: string[] = [];
  for (const ext of exts) {
    if (!ext || seenExts.has(ext)) continue;
    seenExts.add(ext);
    if (ext.startsWith('.') && ext.length > 1 && !BRACE_UNSAFE_GLOB_CHARS.test(ext.slice(1))) {
      braceExtSuffixes.push(ext.slice(1));
    } else {
      fallbackExts.push(ext);
    }
  }
  appendBraceGlobs(args, braceExtSuffixes, '*.', maxArgLength);
  for (const ext of fallbackExts) {
    args.push('--iglob', `*${ext}`);
  }

  const seenNames = new Set<string>();
  const braceNames: string[] = [];
  const fallbackNames: string[] = [];
  for (const name of filenames) {
    if (!name || seenNames.has(name)) continue;
    seenNames.add(name);
    if (!BRACE_UNSAFE_GLOB_CHARS.test(name)) {
      braceNames.push(name);
    } else {
      fallbackNames.push(name);
    }
  }
  appendBraceGlobs(args, braceNames, '', maxArgLength);
  for (const name of fallbackNames) {
    args.push('--iglob', name);
  }
  return args;
}

export const TEXT_FILE_GLOB_ARGS: readonly string[] = buildTextFileGlobArgs(
  SUPPORTED_TEXT_EXTS,
  KNOWN_TEXT_FILENAMES,
);

const DEFAULT_CASE_INSENSITIVE_PATHS = process.platform === 'darwin' || process.platform === 'win32';
const GLOB_AMBIGUOUS_PATH = /[\\*?[\]{}\r\n]|\s$/u;

export function normalizeScanRelPath(relPath: string): string {
  const normalized = process.platform === 'win32' ? relPath.replace(/\\/g, '/') : relPath;
  let start = normalized.startsWith('./') ? 2 : 0;
  while (start < normalized.length && normalized.charCodeAt(start) === 47) start += 1;
  let end = normalized.length;
  while (end > start && normalized.charCodeAt(end - 1) === 47) end -= 1;
  return normalized.slice(start, end);
}

export function excludedPathArgs(
  paths: readonly string[] = [],
  caseInsensitive = DEFAULT_CASE_INSENSITIVE_PATHS,
): string[] {
  const flag = caseInsensitive ? '--iglob' : '--glob';
  return paths
    .map((relPath) => normalizeScanRelPath(relPath))
    .filter((relPath) => relPath.length > 0 && !GLOB_AMBIGUOUS_PATH.test(relPath))
    .flatMap((relPath) => [flag, `!/${relPath}`, flag, `!/${relPath}/**`]);
}

export function createScanPathFilter(
  exclude?: readonly string[],
  accepts?: (relPath: string) => boolean,
  caseInsensitive = DEFAULT_CASE_INSENSITIVE_PATHS,
): ((relPath: string) => boolean) | undefined {
  const prefixes = exclude
    ?.map((relPath) => normalizeScanRelPath(relPath))
    .filter((relPath) => relPath.length > 0)
    .map((relPath) => (caseInsensitive ? relPath.toLowerCase() : relPath));
  if (!prefixes?.length) return accepts;
  return (relPath: string) => {
    const clean = normalizeScanRelPath(relPath);
    const key = caseInsensitive ? clean.toLowerCase() : clean;
    if (prefixes.some((ex) => key === ex || key.startsWith(`${ex}/`))) return false;
    return accepts ? accepts(clean) : true;
  };
}

interface RgJsonBegin {
  type: 'begin';
  data: { path: { text?: string } | { bytes: string } };
}
interface RgJsonMatch {
  type: 'match';
  data: {
    path: { text?: string } | { bytes: string };
    lines: { text?: string } | { bytes: string };
    line_number: number;
    submatches: Array<{
      match: { text?: string } | { bytes: string };
      start: number;
      end: number;
    }>;
  };
}
interface RgJsonSummary {
  type: 'summary';
  data: { stats: { matches: number }; elapsed_total: { human: string } };
}
type RgJsonLine = RgJsonBegin | RgJsonMatch | RgJsonSummary | { type: string };

export interface SearcherLogger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

export function readLfLines(input: Readable, onLine: (line: string) => void): { close(): void } {
  let parts: string[] = [];
  let closed = false;
  const onData = (chunk: string) => {
    let start = 0;
    for (let end = chunk.indexOf('\n'); end >= 0 && !closed; end = chunk.indexOf('\n', start)) {
      parts.push(chunk.slice(start, end));
      const line = parts.join('');
      parts = [];
      start = end + 1;
      onLine(line);
    }
    if (!closed && start < chunk.length) parts.push(chunk.slice(start));
  };
  const onEnd = () => {
    if (closed || parts.length === 0) return;
    const line = parts.join('');
    parts = [];
    onLine(line);
  };
  input.setEncoding('utf8');
  input.on('data', onData);
  input.on('end', onEnd);
  return {
    close() {
      closed = true;
      input.off('data', onData);
      input.off('end', onEnd);
    },
  };
}

interface ActiveSearch {
  child: ChildProcessWithoutNullStreams;
  reader: { close(): void };
  query: SearchQuery;
  matchCount: number;
  fileCount: number;
  ended: boolean;
}

const KILL_GRACE_MS = 200;

export interface RipgrepSearcherOptions {
  rgPath: string;
  projectRootOnly?: boolean;
  logger: SearcherLogger;
}

export class RipgrepSearcher extends EventEmitter {
  private readonly projectRootOnly: boolean;
  private readonly rgPath: string;
  private readonly log: SearcherLogger;
  private readonly active = new Map<string, ActiveSearch>();

  constructor(opts: RipgrepSearcherOptions) {
    super();
    this.projectRootOnly = opts.projectRootOnly === true;
    this.rgPath = opts.rgPath;
    this.log = opts.logger;
  }

  start(query: SearchQuery): string {
    const searchId = randomUUID();

    const acceptsPath = createScanPathFilter(query.exclude, query.accepts, query.excludeCaseInsensitive);
    const args = [
      '--json',
      '-F',
      `--max-count=${query.maxMatches}`,
      '--hidden',
      ...TEXT_FILE_GLOB_ARGS,
      ...excludedPathArgs(query.exclude, query.excludeCaseInsensitive),
    ];
    if (!query.caseSensitive) args.push('-i');
    if (this.projectRootOnly) args.push('--no-config', '--no-follow');
    const target = this.projectRootOnly ? '.' : query.workdir;
    args.push('--', query.query, target);

    this.log.debug('rg spawn', { searchId, ...(!this.projectRootOnly && { query: query.query }), caseSensitive: query.caseSensitive });

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.rgPath, args, {
        cwd: query.workdir,
        windowsHide: true,
      });
    } catch (err) {
      this.log.error('rg spawn failed', { searchId, error: String(err) });
      queueMicrotask(() => {
        this.emit('event', {
          type: 'error',
          searchId,
          message: `rg spawn failed: ${String(err)}`,
        } satisfies SearchEvent);
      });
      return searchId;
    }

    const seenFiles = new Set<string>();

    const state: ActiveSearch = {
      child,
      reader: { close: () => {} },
      query,
      matchCount: 0,
      fileCount: 0,
      ended: false,
    };
    this.active.set(searchId, state);

    state.reader = readLfLines(child.stdout, (line) => {
      if (state.ended) return;
      if (!line) return;
      let parsed: RgJsonLine;
      try {
        parsed = JSON.parse(line) as RgJsonLine;
      } catch {
        return;
      }
      if (parsed.type === 'begin') {
        const raw = extractPath((parsed as RgJsonBegin).data.path);
        const rel = raw ? normalizeMatchRelPath(raw, query.workdir, this.projectRootOnly) : null;
        if (rel && acceptsPath?.(rel) !== false && !seenFiles.has(rel)) {
          seenFiles.add(rel);
          state.fileCount += 1;
        }
        return;
      }
      if (parsed.type === 'match') {
        const m = toSearchMatch(searchId, parsed as RgJsonMatch, query.workdir, this.projectRootOnly);
        if (!m || acceptsPath?.(m.relPath) === false) return;
        state.matchCount += 1;
        this.emit('event', { type: 'match', ...m } satisfies SearchEvent);
        if (state.matchCount >= query.maxMatches) {
          this.log.debug('rg cap reached', { searchId, cap: query.maxMatches });
          this.finalize(searchId, true);
        }
        return;
      }
    });

    const stderr = createRipgrepStderrTracker(target);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr.push(chunk);
      const text = chunk.trim();
      if (text) this.log.warn('rg stderr', { searchId, text });
    });

    child.on('error', (err) => {
      if (state.ended) return;
      this.log.error('rg child error', { searchId, error: String(err) });
      this.emitError(searchId, String(err));
    });

    child.on('close', (code, signal) => {
      if (state.ended) return;
      if (signal !== null) {
        this.log.warn('rg killed by signal', { searchId, signal });
        this.emitError(searchId, `ripgrep killed by signal ${signal}`);
        return;
      }
      if (code === 2 && stderr.onlySkippedPaths()) {
        this.log.warn('rg skipped unreadable paths', { searchId });
        this.finalize(searchId, false);
        return;
      }
      if (code === 2) {
        this.log.warn('rg exited with fatal error', { searchId, code });
        this.emitError(searchId, `ripgrep exited with fatal error (code ${code})`);
        return;
      }
      if (code !== 0 && code !== 1) {
        this.log.warn('rg exited non-zero', { searchId, code });
      }
      this.finalize(searchId, false);
    });

    return searchId;
  }

  cancel(searchId: string): void {
    const state = this.active.get(searchId);
    if (!state || state.ended) return;
    this.log.debug('rg cancel', { searchId });
    this.killChild(state.child);
    this.finalize(searchId, false);
  }

  cancelAll(): void {
    for (const id of Array.from(this.active.keys())) this.cancel(id);
  }

  private emitError(searchId: string, message: string): void {
    const state = this.active.get(searchId);
    if (!state || state.ended) return;
    state.ended = true;
    try { state.reader.close(); } catch { }
    this.killChild(state.child);
    this.active.delete(searchId);
    this.emit('event', {
      type: 'error',
      searchId,
      message,
    } satisfies SearchEvent);
  }

  private finalize(searchId: string, truncated: boolean): void {
    const state = this.active.get(searchId);
    if (!state || state.ended) return;
    state.ended = true;
    try { state.reader.close(); } catch { }
    if (truncated) this.killChild(state.child);
    this.active.delete(searchId);
    this.emit('event', {
      type: 'end',
      searchId,
      truncated,
      totalMatches: state.matchCount,
      totalFiles: state.fileCount,
    } satisfies SearchEvent);
  }

  private killChild(child: ChildProcessWithoutNullStreams): void {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try { child.kill('SIGTERM'); } catch { }
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { }
      }
    }, KILL_GRACE_MS).unref();
  }
}

function extractPath(p: { text?: string } | { bytes: string }): string | null {
  if ('text' in p && typeof p.text === 'string') return p.text;
  if ('bytes' in p) {
    try {
      return Buffer.from(p.bytes, 'base64').toString('utf8');
    } catch {
      return null;
    }
  }
  return null;
}

function extractText(t: { text?: string } | { bytes: string }): string {
  if ('text' in t && typeof t.text === 'string') return t.text;
  if ('bytes' in t) {
    try {
      return Buffer.from(t.bytes, 'base64').toString('utf8');
    } catch {
      return '';
    }
  }
  return '';
}

function normalizeMatchRelPath(
  absPath: string,
  workdir: string,
  projectRootOnly: boolean,
): string | null {
  const target = projectRootOnly ? path.resolve(workdir, absPath) : absPath;
  const relative = path.relative(workdir, target);
  if (projectRootOnly && (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))) return null;
  return relative.split(path.sep).join('/');
}

function toSearchMatch(
  searchId: string,
  m: RgJsonMatch,
  workdir: string,
  projectRootOnly: boolean,
): SearchMatch | null {
  const absPath = extractPath(m.data.path);
  if (!absPath) return null;
  const rel = normalizeMatchRelPath(absPath, workdir, projectRootOnly);
  if (rel === null) return null;
  const lineText = extractText(m.data.lines).replace(/\r?\n$/, '');
  return {
    searchId,
    relPath: rel,
    lineNumber: m.data.line_number,
    lineText,
    submatches: m.data.submatches.map((s) => ({ start: s.start, end: s.end })),
  };
}
