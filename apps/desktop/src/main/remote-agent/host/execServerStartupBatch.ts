import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { EXEC_SERVER_NOT_FOUND_CODE } from './execServerShortcut';
import { rpcEnvelope } from './linkActivity';

const MANIFEST_DIRS = ['.codex-plugin', '.claude-plugin', '.cursor-plugin'];
const MAX_LEVELS = 64;
const MAX_MESSAGE_CHARS = 16 * 1024;
const MAX_READ_CACHE_ENTRIES = 512;
const MAX_READ_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_READ_CACHE_ENTRY_BYTES = 256 * 1024;
const MAX_SKILL_PREFETCH_ENTRIES = 256;
const MAX_WAITERS_PER_KEY = 16;
const READ_ONLY = new Set([
  'fs/getMetadata',
  'fs/getMetadataBatch',
  'fs/canonicalize',
  'fs/readFile',
  'fs/readDirectory',
  'fs/readDir',
  'fs/listDirectory',
  'fs/walk',
  'environmentConfig/read',
]);
const CACHEABLE_READ_ONLY = new Set([
  'fs/getMetadata',
  'fs/getMetadataBatch',
  'fs/canonicalize',
  'fs/walk',
  'fs/readDirectory',
  'fs/readFile',
  'environmentConfig/read',
]);

interface Rpc {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string };
}

function parse(data: string): Rpc | null {
  try {
    const value = JSON.parse(data);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`).join(',')}}`;
}

function readCacheKey(method: string, params: Record<string, unknown> | undefined): string {
  return `${method}:${stableJson(params ?? null)}`;
}

function isSkillWalkUri(uri: unknown): boolean {
  if (typeof uri !== 'string' || !uri.startsWith('file://')) return false;
  try {
    return path.basename(fileURLToPath(uri)) === 'skills';
  } catch {
    return false;
  }
}

function isSkillPrefetchFileUri(uri: string): boolean {
  return uri.startsWith('file://') && /(?:^|\/)(?:skill\.md|agents\/openai\.yaml)$/i.test(uri);
}

interface BatchDeps {
  shortcut(data: string): string | null;
  forward(data: string): void;
  answer(data: string): void;
  onProgress?(): void;
  initialActive?: boolean;
  cacheReadOnly?: boolean;
  now?: () => number;
}

interface PendingRead {
  key: string;
  generation: number;
  method: string;
  params: Record<string, unknown> | undefined;
}

interface CachedReply {
  payload: { result: unknown } | { error: { code?: number; message?: string } };
  bytes: number;
}

export function createExecServerStartupBatch(deps: BatchDeps) {
  const now = deps.now ?? Date.now;
  const cacheReadOnly = deps.cacheReadOnly === true;
  const prefix = `cindy-startup-${randomUUID()}-`;
  const pending = new Map<string, { uri: string; generation: number }>();
  const pendingUris = new Map<string, number>();
  const absent = new Set<string>();
  const probedDirs = new Set<string>();
  const waiters = new Map<string, string[]>();
  const pendingReads = new Map<string, PendingRead>();
  const pendingReadKeys = new Map<string, number>();
  const readWaiters = new Map<string, Array<{ id: string | number; raw: string }>>();
  const readCache = new Map<string, CachedReply>();
  let readCacheBytes = 0;
  let scope: string | undefined;
  let active = deps.initialActive ?? true;
  let handoffDeadline: number | undefined;
  let handoffTimer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let levelsProbed = 0;
  let nextSeq = 0;

  function clearHandoff(): void {
    if (handoffTimer !== undefined) {
      clearTimeout(handoffTimer);
      handoffTimer = undefined;
    }
    handoffDeadline = undefined;
  }

  function finish(): void {
    clearHandoff();
    active = false;
    generation += 1;
    scope = undefined;
    levelsProbed = 0;
    absent.clear();
    probedDirs.clear();
    pendingUris.clear();
    for (const messages of waiters.values()) for (const message of messages) deps.forward(message);
    waiters.clear();
    pendingReadKeys.clear();
    readCache.clear();
    readCacheBytes = 0;
    for (const list of readWaiters.values()) for (const waiter of list) deps.forward(waiter.raw);
    readWaiters.clear();
  }

  function beginWindow(options?: { reuseHandoff?: boolean }): void {
    if (options?.reuseHandoff && active && handoffDeadline !== undefined && now() <= handoffDeadline) {
      clearHandoff();
      return;
    }
    finish();
    active = true;
  }

  function armHandoff(ttlMs: number): void {
    if (!active || ttlMs <= 0) {
      finish();
      return;
    }
    clearHandoff();
    handoffDeadline = now() + ttlMs;
    handoffTimer = setTimeout(() => { finish(); }, ttlMs);
    (handoffTimer as { unref?: () => void }).unref?.();
  }

  function rememberRead(key: string, rpc: Rpc, dataLength: number): void {
    if (readCache.has(key) || readCache.size >= MAX_READ_CACHE_ENTRIES) return;
    if (dataLength > MAX_READ_CACHE_ENTRY_BYTES || readCacheBytes + dataLength > MAX_READ_CACHE_BYTES) return;
    if ('result' in rpc && rpc.result !== undefined) {
      readCache.set(key, { payload: { result: rpc.result }, bytes: dataLength });
      readCacheBytes += dataLength;
    } else if (rpc.error?.code === EXEC_SERVER_NOT_FOUND_CODE) {
      readCache.set(key, { payload: { error: rpc.error }, bytes: dataLength });
      readCacheBytes += dataLength;
    }
  }

  function rememberBatchMetadataItems(entry: PendingRead, result: unknown): void {
    if (entry.method !== 'fs/getMetadataBatch' || !result || typeof result !== 'object' || Array.isArray(result)) return;
    const paths = entry.params?.paths;
    const results = (result as { results?: unknown }).results;
    if (!Array.isArray(paths) || !Array.isArray(results) || paths.length !== results.length) return;
    const baseParams: Record<string, unknown> = { ...entry.params };
    delete baseParams.paths;
    for (let index = 0; index < paths.length; index += 1) {
      const target = paths[index];
      const item = results[index];
      if (typeof target !== 'string' || !item || typeof item !== 'object' || Array.isArray(item)) continue;
      const itemKey = readCacheKey('fs/getMetadata', { ...baseParams, path: target });
      const record = item as { Ok?: unknown; Err?: { code?: number; message?: string } };
      if (record.Ok !== undefined) {
        const bytes = JSON.stringify(record.Ok).length;
        rememberRead(itemKey, { result: record.Ok }, bytes);
      } else if (record.Err?.code === EXEC_SERVER_NOT_FOUND_CODE) {
        const bytes = JSON.stringify(record.Err).length;
        rememberRead(itemKey, { error: record.Err }, bytes);
      }
    }
  }

  function cachedBatchMetadataReply(rpc: Rpc): string | null {
    if (rpc.method !== 'fs/getMetadataBatch' || !Array.isArray(rpc.params?.paths) || rpc.params.paths.length === 0) return null;
    const baseParams: Record<string, unknown> = { ...rpc.params };
    delete baseParams.paths;
    const results: Array<{ Ok: unknown } | { Err: { code?: number; message?: string } }> = [];
    for (const target of rpc.params.paths) {
      if (typeof target !== 'string') return null;
      const itemKey = readCacheKey('fs/getMetadata', { ...baseParams, path: target });
      const cached = readCache.get(itemKey);
      if (cached) {
        results.push('result' in cached.payload ? { Ok: cached.payload.result } : { Err: cached.payload.error });
        continue;
      }
      const shortcutReply = deps.shortcut(JSON.stringify({ id: 0, method: 'fs/getMetadata', params: { ...baseParams, path: target } }));
      if (!shortcutReply) return null;
      const parsed = parse(shortcutReply);
      if (!parsed?.error) return null;
      results.push({ Err: parsed.error });
    }
    return JSON.stringify({ id: rpc.id, result: { results } });
  }

  function prefetchWalkSkillEntries(entry: PendingRead, result: unknown): void {
    if (!cacheReadOnly || !active || entry.method !== 'fs/walk' || !isSkillWalkUri(entry.params?.path)) return;
    if (!result || typeof result !== 'object' || Array.isArray(result)) return;
    const entries = (result as { entries?: unknown }).entries;
    if (!Array.isArray(entries)) return;
    const sandbox = entry.params?.sandbox;
    const uris: string[] = [];
    for (const item of entries) {
      if (uris.length >= MAX_SKILL_PREFETCH_ENTRIES) break;
      if (!item || typeof item !== 'object') continue;
      const record = item as { path?: unknown; kind?: unknown };
      if (record.kind === 'file' && typeof record.path === 'string' && isSkillPrefetchFileUri(record.path)) {
        uris.push(record.path);
      }
    }
    for (const uri of uris) {
      const params: Record<string, unknown> = sandbox !== undefined ? { path: uri, sandbox } : { path: uri };
      for (const method of ['fs/canonicalize', 'fs/readFile'] as const) {
        const key = readCacheKey(method, params);
        if (readCache.has(key) || pendingReadKeys.has(key)) continue;
        const id = `${prefix}r-${nextSeq++}`;
        const message = JSON.stringify({ id, method, params });
        if (deps.shortcut(message) !== null) continue;
        pendingReads.set(id, { key, generation, method, params });
        pendingReadKeys.set(key, (pendingReadKeys.get(key) ?? 0) + 1);
        deps.forward(message);
      }
    }
  }

  function request(data: string): boolean {
    if (!active) return false;
    if (handoffDeadline !== undefined && now() > handoffDeadline) {
      finish();
      return false;
    }
    if (data.length > MAX_MESSAGE_CHARS) {
      const method = rpcEnvelope(data)?.method;
      if (method && READ_ONLY.has(method)) return false;
      finish();
      return false;
    }
    const rpc = parse(data);
    if (!rpc) { finish(); return false; }
    if (typeof rpc.method !== 'string') return false;
    if (rpc.method === 'process/start' || (rpc.method.startsWith('fs/') && !READ_ONLY.has(rpc.method))) {
      finish();
      return false;
    }
    if (typeof rpc.id !== 'string' && typeof rpc.id !== 'number') return false;

    if (rpc.method === 'fs/getMetadata') {
      const uri = rpc.params?.path;
      if (typeof uri === 'string' && uri.startsWith('file://')) {
        let target: string | null = null;
        try { target = fileURLToPath(uri); } catch { target = null; }
        if (target && path.basename(target) === 'plugin.json' && MANIFEST_DIRS.includes(path.basename(path.dirname(target)))) {
          const canonicalUri = pathToFileURL(target).href;
          const rest = { ...rpc.params };
          delete rest.path;
          const currentScope = JSON.stringify(rest);
          if (scope !== undefined && currentScope !== scope) return false;

          if (absent.has(canonicalUri)) {
            deps.answer(JSON.stringify({ id: rpc.id, error: { code: EXEC_SERVER_NOT_FOUND_CODE, message: 'No such file or directory (os error 2)' } }));
            return true;
          }
          if (pendingUris.has(canonicalUri)) {
            const messages = waiters.get(canonicalUri) ?? [];
            if (messages.length >= MAX_WAITERS_PER_KEY) return false;
            messages.push(data);
            waiters.set(canonicalUri, messages);
            return true;
          }

          const startDir = path.dirname(path.dirname(target));
          if (levelsProbed < MAX_LEVELS && !probedDirs.has(startDir)) {
            scope ??= currentScope;
            const batch: string[] = [];
            let dir = startDir;
            while (levelsProbed < MAX_LEVELS && !probedDirs.has(dir)) {
              probedDirs.add(dir);
              levelsProbed += 1;
              for (const marker of MANIFEST_DIRS) {
                const candidate = pathToFileURL(path.join(dir, marker, 'plugin.json')).href;
                if (absent.has(candidate) || pendingUris.has(candidate)) continue;
                const id = `${prefix}${nextSeq++}`;
                const message = JSON.stringify({ ...rpc, id, params: { ...rpc.params, path: candidate } });
                if (deps.shortcut(message) !== null) continue;
                pending.set(id, { uri: candidate, generation });
                pendingUris.set(candidate, (pendingUris.get(candidate) ?? 0) + 1);
                batch.push(message);
              }
              const parent = path.dirname(dir);
              if (parent === dir) break;
              dir = parent;
            }
            const held = pendingUris.has(canonicalUri);
            if (held) waiters.set(canonicalUri, [data]);
            for (const message of batch) deps.forward(message);
            return held;
          }
          return false;
        }
      }
    }

    if (!cacheReadOnly || !CACHEABLE_READ_ONLY.has(rpc.method)) return false;
    const key = readCacheKey(rpc.method, rpc.params);
    const cached = readCache.get(key);
    if (cached) {
      deps.answer(JSON.stringify({ id: rpc.id, ...cached.payload }));
      return true;
    }
    const batchReply = cachedBatchMetadataReply(rpc);
    if (batchReply) {
      deps.answer(batchReply);
      return true;
    }
    if (pendingReadKeys.has(key)) {
      const list = readWaiters.get(key) ?? [];
      if (list.length >= MAX_WAITERS_PER_KEY) return false;
      list.push({ id: rpc.id, raw: data });
      readWaiters.set(key, list);
      return true;
    }
    const id = `${prefix}r-${nextSeq++}`;
    pendingReads.set(id, { key, generation, method: rpc.method, params: rpc.params });
    pendingReadKeys.set(key, 1);
    readWaiters.set(key, [{ id: rpc.id, raw: data }]);
    deps.forward(JSON.stringify({ ...rpc, id }));
    return true;
  }

  function response(data: string): boolean {
    if ((!pending.size && !pendingReads.size) || !data.includes(prefix)) return false;
    const rpc = parse(data);
    if (!rpc || rpc.method !== undefined || typeof rpc.id !== 'string') return false;
    const manifestEntry = pending.get(rpc.id);
    if (manifestEntry !== undefined) {
      pending.delete(rpc.id);
      deps.onProgress?.();
      if (manifestEntry.generation !== generation) return true;
      const remaining = (pendingUris.get(manifestEntry.uri) ?? 1) - 1;
      if (remaining <= 0) pendingUris.delete(manifestEntry.uri);
      else pendingUris.set(manifestEntry.uri, remaining);
      if (active && rpc.error?.code === EXEC_SERVER_NOT_FOUND_CODE) absent.add(manifestEntry.uri);
      const messages = waiters.get(manifestEntry.uri) ?? [];
      waiters.delete(manifestEntry.uri);
      for (const message of messages) {
        if (active) {
          deps.answer(JSON.stringify({ ...rpc, id: parse(message)!.id }));
        } else deps.forward(message);
      }
      return true;
    }
    const readEntry = pendingReads.get(rpc.id);
    if (readEntry === undefined) return false;
    pendingReads.delete(rpc.id);
    deps.onProgress?.();
    if (readEntry.generation !== generation) return true;
    const remaining = (pendingReadKeys.get(readEntry.key) ?? 1) - 1;
    if (remaining <= 0) pendingReadKeys.delete(readEntry.key);
    else pendingReadKeys.set(readEntry.key, remaining);
    if (active) {
      rememberRead(readEntry.key, rpc, data.length);
      if ('result' in rpc && rpc.result !== undefined) {
        rememberBatchMetadataItems(readEntry, rpc.result);
        prefetchWalkSkillEntries(readEntry, rpc.result);
      }
    }
    const list = readWaiters.get(readEntry.key) ?? [];
    readWaiters.delete(readEntry.key);
    for (const waiter of list) {
      if (active) {
        deps.answer(JSON.stringify({ ...rpc, id: waiter.id }));
      } else deps.forward(waiter.raw);
    }
    return true;
  }

  return { request, response, finish, beginWindow, armHandoff };
}
