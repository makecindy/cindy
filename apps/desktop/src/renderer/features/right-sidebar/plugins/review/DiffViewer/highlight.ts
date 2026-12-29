import type { DiffRenderRow } from './diffRows';
import { detectRenderable } from '../../../../../lib/textPreview';
import type {
  HighlightBatchRequest,
  HighlightSingleRequest,
  HighlightWorkerResponse,
} from '../../../../../lib/highlight.worker';

export const HIGHLIGHT_MAX_LINE_LENGTH = 1000;
export const HIGHLIGHT_MAX_DIFF_CHARS = 200_000;
export const HIGHLIGHT_MAX_DIFF_LINES = 400;
export const HIGHLIGHT_WORKER_BATCH_SIZE = 500;

export interface HighlightLineEntry {
  key: string;
  content: string;
}

export interface HighlightPlan {
  lines: HighlightLineEntry[];
  skip: boolean;
}

type PendingWorkerCallback =
  | { kind: 'single'; resolve: (html: string) => void; reject: (err: Error) => void }
  | {
      kind: 'batch';
      expectedLength: number;
      resolve: (results: string[]) => void;
      reject: (err: Error) => void;
    };

export class LruCache<K, V> {
  private readonly map = new Map<K, V>();

  constructor(private readonly limit: number) {}

  get(key: K): V | undefined {
    const value = this.map.get(key);
    if (value === undefined) return undefined;
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.limit) {
      const oldest = this.map.keys().next().value as K | undefined;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  get size(): number {
    return this.map.size;
  }
}

const highlightCache = new LruCache<string, string>(2000);
const pending = new Map<string, Promise<string | null>>();
const callbacks = new Map<string, PendingWorkerCallback>();
let worker: Worker | null = null;
let nextRequestId = 0;

export function languageFromPath(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  const map: Record<string, string> = {
    cjs: 'javascript',
    css: 'css',
    cshtml: 'xml',
    go: 'go',
    h: 'cpp',
    hpp: 'cpp',
    html: 'xml',
    java: 'java',
    js: 'javascript',
    json: 'json',
    jsx: 'javascript',
    kt: 'kotlin',
    kts: 'kotlin',
    less: 'css',
    m: 'objectivec',
    md: 'markdown',
    mdx: 'markdown',
    mjs: 'javascript',
    mm: 'objectivec',
    py: 'python',
    razor: 'xml',
    rb: 'ruby',
    rs: 'rust',
    scss: 'scss',
    sh: 'bash',
    sql: 'sql',
    swift: 'swift',
    ts: 'typescript',
    tsx: 'typescript',
    vue: 'xml',
    xml: 'xml',
    yaml: 'yaml',
    yml: 'yaml',
  };
  const renderable = detectRenderable(path);
  return map[ext] ?? (renderable.kind === 'code' ? renderable.lang : ext);
}

export function shouldSkipHighlightLine(content: string): boolean {
  return content.length === 0 || content.length > HIGHLIGHT_MAX_LINE_LENGTH;
}

export function highlightLineKey(hunkIndex: number, lineIndex: number): string {
  return `${hunkIndex}:${lineIndex}`;
}

export function collectHighlightLines(rows: readonly DiffRenderRow[]): HighlightLineEntry[] {
  const out = new Map<string, string>();
  for (const row of rows) {
    if (row.type === 'line') {
      if (!shouldSkipHighlightLine(row.line.content)) {
        out.set(highlightLineKey(row.hunk.index, row.originalLineIndex), row.line.content);
      }
    } else if (row.type === 'split-line') {
      for (const cell of [row.left, row.right]) {
        if (cell && !shouldSkipHighlightLine(cell.line.content)) {
          out.set(highlightLineKey(row.hunk.index, cell.originalLineIndex), cell.line.content);
        }
      }
    }
  }
  return Array.from(out, ([key, content]) => ({ key, content }));
}

export function collectHighlightPlan(rows: readonly DiffRenderRow[]): HighlightPlan {
  const out = new Map<string, string>();
  let charCount = 0;
  const record = (key: string, content: string): boolean => {
    const previous = out.get(key);
    if (previous !== undefined) {
      charCount -= previous.length;
    }
    out.set(key, content);
    charCount += content.length;
    return out.size > HIGHLIGHT_MAX_DIFF_LINES || charCount > HIGHLIGHT_MAX_DIFF_CHARS;
  };
  for (const row of rows) {
    if (row.type === 'line') {
      if (!shouldSkipHighlightLine(row.line.content)) {
        if (record(highlightLineKey(row.hunk.index, row.originalLineIndex), row.line.content)) {
          return { lines: [], skip: true };
        }
      }
    } else if (row.type === 'split-line') {
      for (const cell of [row.left, row.right]) {
        if (cell && !shouldSkipHighlightLine(cell.line.content)) {
          if (record(highlightLineKey(row.hunk.index, cell.originalLineIndex), cell.line.content)) {
            return { lines: [], skip: true };
          }
        }
      }
    }
  }
  return {
    lines: Array.from(out, ([key, content]) => ({ key, content })),
    skip: false,
  };
}

export function shouldSkipHighlightDiff(rows: readonly DiffRenderRow[]): boolean {
  return collectHighlightPlan(rows).skip;
}

export function getCachedHighlight(language: string, content: string): string | undefined {
  return highlightCache.get(`${language}\0${content}`);
}

export async function highlightLine(language: string, content: string): Promise<string | null> {
  if (shouldSkipHighlightLine(content)) return null;
  const cacheKey = `${language}\0${content}`;
  const cached = getCachedHighlight(language, content);
  if (cached !== undefined) return cached;
  const existing = pending.get(cacheKey);
  if (existing) return existing;

  const promise = requestWorkerHighlight(language, content)
    .then((html) => {
      highlightCache.set(cacheKey, html);
      return html;
    })
    .catch(() => null)
    .finally(() => {
      if (pending.get(cacheKey) === promise) {
        pending.delete(cacheKey);
      }
    });
  pending.set(cacheKey, promise);
  return promise;
}

export async function highlightLines(
  language: string,
  contents: readonly string[],
): Promise<Map<string, string>> {
  const resolved = new Map<string, string>();
  const pendingEntries: Array<{ content: string; promise: Promise<string | null> }> = [];
  const missing: string[] = [];
  const seen = new Set<string>();

  for (const content of contents) {
    if (shouldSkipHighlightLine(content) || seen.has(content)) continue;
    seen.add(content);
    const cacheKey = `${language}\0${content}`;
    const cached = highlightCache.get(cacheKey);
    if (cached !== undefined) {
      resolved.set(content, cached);
      continue;
    }
    const existing = pending.get(cacheKey);
    if (existing) {
      pendingEntries.push({ content, promise: existing });
      continue;
    }
    missing.push(content);
  }

  for (let offset = 0; offset < missing.length; offset += HIGHLIGHT_WORKER_BATCH_SIZE) {
    const chunk = missing.slice(offset, offset + HIGHLIGHT_WORKER_BATCH_SIZE);
    const batchPromise = requestWorkerHighlightBatch(language, chunk).catch(() => null);
    for (let index = 0; index < chunk.length; index += 1) {
      const content = chunk[index];
      const cacheKey = `${language}\0${content}`;
      const linePromise = batchPromise
        .then((results) => {
          const html = results?.[index];
          if (typeof html !== 'string') return null;
          highlightCache.set(cacheKey, html);
          return html;
        })
        .finally(() => {
          if (pending.get(cacheKey) === linePromise) {
            pending.delete(cacheKey);
          }
        });
      pending.set(cacheKey, linePromise);
      pendingEntries.push({ content, promise: linePromise });
    }
  }

  if (pendingEntries.length > 0) {
    const values = await Promise.all(pendingEntries.map((entry) => entry.promise));
    for (let index = 0; index < pendingEntries.length; index += 1) {
      const html = values[index];
      if (html !== null) {
        resolved.set(pendingEntries[index].content, html);
      }
    }
  }

  return resolved;
}

function requestWorkerHighlight(language: string, code: string): Promise<string> {
  if (typeof Worker === 'undefined') return Promise.reject(new Error('Worker is not available'));
  const currentWorker = getWorker();
  const id = `diff-highlight-${Date.now()}-${nextRequestId++}`;
  const message: HighlightSingleRequest = { id, code, lang: language };
  return new Promise((resolve, reject) => {
    callbacks.set(id, { kind: 'single', resolve, reject });
    try {
      currentWorker.postMessage(message);
    } catch (err) {
      callbacks.delete(id);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function requestWorkerHighlightBatch(language: string, lines: string[]): Promise<string[]> {
  if (typeof Worker === 'undefined') return Promise.reject(new Error('Worker is not available'));
  const currentWorker = getWorker();
  const id = `diff-highlight-batch-${Date.now()}-${nextRequestId++}`;
  const message: HighlightBatchRequest = { id, lines, lang: language };
  return new Promise((resolve, reject) => {
    callbacks.set(id, { kind: 'batch', expectedLength: lines.length, resolve, reject });
    try {
      currentWorker.postMessage(message);
    } catch (err) {
      callbacks.delete(id);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function getWorker(): Worker {
  if (worker) return worker;
  const currentWorker = new Worker(new URL('../../../../../lib/highlight.worker.ts', import.meta.url), { type: 'module' });
  worker = currentWorker;
  currentWorker.addEventListener('message', (event: MessageEvent<HighlightWorkerResponse>) => {
    const response = event.data;
    if (!response || typeof response.id !== 'string') return;
    const callback = callbacks.get(response.id);
    if (!callback) return;
    callbacks.delete(response.id);
    if (!response.ok) {
      callback.reject(new Error(response.error));
      return;
    }
    if (callback.kind === 'batch') {
      if ('results' in response && Array.isArray(response.results) && response.results.length === callback.expectedLength) {
        callback.resolve(response.results);
      } else {
        callback.reject(new Error('Invalid batch highlight response'));
      }
      return;
    }
    if ('html' in response && typeof response.html === 'string') {
      callback.resolve(response.html);
    } else {
      callback.reject(new Error('Invalid highlight response'));
    }
  });
  currentWorker.addEventListener('error', (event) => {
    const error = new Error(event.message || 'Highlight worker failed');
    for (const callback of callbacks.values()) callback.reject(error);
    callbacks.clear();
    currentWorker.terminate();
    if (worker === currentWorker) worker = null;
  });
  return currentWorker;
}
