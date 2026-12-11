import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  SUPPORTED_TEXT_EXTS,
  KNOWN_TEXT_FILENAMES,
} from '../textFileExts.js';
import type { SearchEvent, SearchMatch, SearchQuery } from './types.js';

const TEXT_FILE_GLOB_ARGS: string[] = (() => {
  const args: string[] = [];
  for (const ext of SUPPORTED_TEXT_EXTS) {
    args.push('--iglob', `*${ext}`);
  }
  for (const name of KNOWN_TEXT_FILENAMES) {
    args.push('--iglob', name);
  }
  return args;
})();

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

interface ActiveSearch {
  child: ChildProcessWithoutNullStreams;
  reader: ReadlineInterface;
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

    const args = [
      '--json',
      '-F',
      '--max-count=200',
      '--hidden',
      ...TEXT_FILE_GLOB_ARGS,
    ];
    if (!query.caseSensitive) args.push('-i');
    if (this.projectRootOnly) args.push('--no-config', '--no-follow');
    args.push('--', query.query, this.projectRootOnly ? '.' : query.workdir);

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

    const reader = createInterface({ input: child.stdout });
    const seenFiles = new Set<string>();

    const state: ActiveSearch = {
      child,
      reader,
      query,
      matchCount: 0,
      fileCount: 0,
      ended: false,
    };
    this.active.set(searchId, state);

    reader.on('line', (line) => {
      if (state.ended) return;
      if (!line) return;
      let parsed: RgJsonLine;
      try {
        parsed = JSON.parse(line) as RgJsonLine;
      } catch {
        return;
      }
      if (parsed.type === 'begin') {
        const p = extractPath((parsed as RgJsonBegin).data.path);
        if (p && !seenFiles.has(p)) {
          seenFiles.add(p);
          state.fileCount += 1;
        }
        return;
      }
      if (parsed.type === 'match') {
        const m = toSearchMatch(searchId, parsed as RgJsonMatch, query.workdir, this.projectRootOnly);
        if (!m) return;
        state.matchCount += 1;
        this.emit('event', { type: 'match', ...m } satisfies SearchEvent);
        if (state.matchCount >= query.maxMatches) {
          this.log.debug('rg cap reached', { searchId, cap: query.maxMatches });
          this.finalize(searchId, true);
        }
        return;
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text) this.log.warn('rg stderr', { searchId, text });
    });

    child.on('error', (err) => {
      if (state.ended) return;
      this.log.error('rg child error', { searchId, error: String(err) });
      this.emit('event', {
        type: 'error',
        searchId,
        message: String(err),
      } satisfies SearchEvent);
      this.finalize(searchId, false);
    });

    child.on('close', (code, signal) => {
      if (state.ended) return;
      if (signal !== null) {
        this.log.warn('rg killed by signal', { searchId, signal });
        this.emitError(searchId, `ripgrep killed by signal ${signal}`);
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

function toSearchMatch(
  searchId: string,
  m: RgJsonMatch,
  workdir: string,
  projectRootOnly: boolean,
): SearchMatch | null {
  const absPath = extractPath(m.data.path);
  if (!absPath) return null;
  const target = projectRootOnly ? path.resolve(workdir, absPath) : absPath;
  const relative = path.relative(workdir, target);
  if (projectRootOnly && (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))) return null;
  const rel = relative.split(path.sep).join('/');
  const lineText = extractText(m.data.lines).replace(/\r?\n$/, '');
  return {
    searchId,
    relPath: rel,
    lineNumber: m.data.line_number,
    lineText,
    submatches: m.data.submatches.map((s) => ({ start: s.start, end: s.end })),
  };
}
