import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { EXEC_SERVER_NOT_FOUND_CODE } from './execServerShortcut';
import { rpcEnvelope } from './linkActivity';

const MANIFEST_DIRS = ['.codex-plugin', '.claude-plugin', '.cursor-plugin'];
const MAX_LEVELS = 64;
const MAX_MESSAGE_CHARS = 16 * 1024;
const READ_ONLY = new Set([
  'fs/getMetadata',
  'fs/getMetadataBatch',
  'fs/canonicalize',
  'fs/readFile',
  'fs/readDirectory',
  'fs/readDir',
  'fs/listDirectory',
  'fs/walk',
]);

interface Rpc {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  error?: { code?: number };
}

function parse(data: string): Rpc | null {
  try {
    const value = JSON.parse(data);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

interface BatchDeps {
  shortcut(data: string): string | null;
  forward(data: string): void;
  answer(data: string): void;
  onProgress?(): void;
  initialActive?: boolean;
}

export function createExecServerStartupBatch(deps: BatchDeps) {
  const prefix = `cindy-startup-${randomUUID()}-`;
  const pending = new Map<string, { uri: string; generation: number }>();
  const pendingUris = new Map<string, number>();
  const absent = new Set<string>();
  const probedDirs = new Set<string>();
  const waiters = new Map<string, string[]>();
  let scope: string | undefined;
  let active = deps.initialActive ?? true;
  let generation = 0;
  let levelsProbed = 0;
  let nextSeq = 0;

  function finish(): void {
    active = false;
    generation += 1;
    scope = undefined;
    levelsProbed = 0;
    absent.clear();
    probedDirs.clear();
    pendingUris.clear();
    for (const messages of waiters.values()) for (const message of messages) deps.forward(message);
    waiters.clear();
  }

  function beginWindow(): void {
    finish();
    active = true;
  }

  function request(data: string): boolean {
    if (!active) return false;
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
    if (rpc.method !== 'fs/getMetadata' || (typeof rpc.id !== 'string' && typeof rpc.id !== 'number')) return false;
    const uri = rpc.params?.path;
    if (typeof uri !== 'string' || !uri.startsWith('file://')) return false;
    let target: string;
    try { target = fileURLToPath(uri); } catch { return false; }
    if (path.basename(target) !== 'plugin.json' || !MANIFEST_DIRS.includes(path.basename(path.dirname(target)))) return false;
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
      if (messages.length >= 16) return false;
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

  function response(data: string): boolean {
    if (!pending.size || !data.includes(prefix)) return false;
    const rpc = parse(data);
    if (!rpc || rpc.method !== undefined || typeof rpc.id !== 'string') return false;
    const entry = pending.get(rpc.id);
    if (entry === undefined) return false;
    pending.delete(rpc.id);
    deps.onProgress?.();
    if (entry.generation !== generation) return true;
    const remaining = (pendingUris.get(entry.uri) ?? 1) - 1;
    if (remaining <= 0) pendingUris.delete(entry.uri);
    else pendingUris.set(entry.uri, remaining);
    if (active && rpc.error?.code === EXEC_SERVER_NOT_FOUND_CODE) absent.add(entry.uri);
    const messages = waiters.get(entry.uri) ?? [];
    waiters.delete(entry.uri);
    for (const message of messages) {
      if (active) {
        deps.answer(JSON.stringify({ ...rpc, id: parse(message)!.id }));
      } else deps.forward(message);
    }
    return true;
  }

  return { request, response, finish, beginWindow };
}
