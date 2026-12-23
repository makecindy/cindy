import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { EXEC_SERVER_NOT_FOUND_CODE } from './execServerShortcut';
import { rpcEnvelope } from './linkActivity';

const MANIFEST_DIRS = ['.codex-plugin', '.claude-plugin', '.cursor-plugin'];
const AGENT_INSTRUCTION_FILES = ['AGENTS.override.md', 'AGENTS.md'];
const SKILL_ROOT_DIRS = ['.agents', '.codex'];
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

type ProbeFamily = 'manifest' | 'git' | 'agents' | 'skills';

function classifyStartupProbe(target: string): { family: ProbeFamily; startDir: string } | null {
  const base = path.basename(target);
  const parent = path.dirname(target);
  if (base === 'plugin.json' && MANIFEST_DIRS.includes(path.basename(parent))) {
    return { family: 'manifest', startDir: path.dirname(parent) };
  }
  if (base === '.git') return { family: 'git', startDir: parent };
  if (AGENT_INSTRUCTION_FILES.includes(base)) return { family: 'agents', startDir: parent };
  if (base === 'skills' && SKILL_ROOT_DIRS.includes(path.basename(parent))) {
    return { family: 'skills', startDir: path.dirname(parent) };
  }
  return null;
}

function candidatesForFamily(family: ProbeFamily, dir: string): string[] {
  if (family === 'manifest') return MANIFEST_DIRS.map(marker => path.join(dir, marker, 'plugin.json'));
  if (family === 'git') return [path.join(dir, '.git')];
  if (family === 'agents') return AGENT_INSTRUCTION_FILES.map(name => path.join(dir, name));
  return SKILL_ROOT_DIRS.map(marker => path.join(dir, marker, 'skills'));
}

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
  const familyStates = new Map<ProbeFamily, { probedDirs: Set<string>; levelsProbed: number }>();
  const waiters = new Map<string, string[]>();
  let scope: string | undefined;
  let active = deps.initialActive ?? true;
  let generation = 0;
  let nextSeq = 0;

  function stateOf(family: ProbeFamily): { probedDirs: Set<string>; levelsProbed: number } {
    let state = familyStates.get(family);
    if (!state) {
      state = { probedDirs: new Set<string>(), levelsProbed: 0 };
      familyStates.set(family, state);
    }
    return state;
  }

  function finish(): void {
    active = false;
    generation += 1;
    scope = undefined;
    absent.clear();
    familyStates.clear();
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
    const probe = classifyStartupProbe(target);
    if (!probe) return false;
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

    const familyState = stateOf(probe.family);
    const { startDir } = probe;
    if (familyState.levelsProbed < MAX_LEVELS && !familyState.probedDirs.has(startDir)) {
      scope ??= currentScope;
      const batch: string[] = [];
      let dir = startDir;
      while (familyState.levelsProbed < MAX_LEVELS && !familyState.probedDirs.has(dir)) {
        familyState.probedDirs.add(dir);
        familyState.levelsProbed += 1;
        for (const candidatePath of candidatesForFamily(probe.family, dir)) {
          const candidate = pathToFileURL(candidatePath).href;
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
