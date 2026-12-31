import fsSync from 'node:fs';
import path from 'node:path';

interface ActiveBaseRefreshEntry {
  readonly sessionId: string;
  readonly pathKey: string;
  readonly promise: Promise<void>;
}

const activeBaseRefreshes = new Map<symbol, ActiveBaseRefreshEntry>();
const quarantinedRefreshPaths = new Set<string>();

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const error = new Error(typeof reason === 'string' && reason ? reason : 'Operation aborted');
  error.name = 'AbortError';
  return error;
}

function normalizeRefreshPathKey(rawPath: string): string {
  let cursor = path.resolve(rawPath);
  const suffix: string[] = [];
  let resolved = cursor;
  for (;;) {
    try {
      resolved = path.join(fsSync.realpathSync.native(cursor), ...suffix);
      break;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      suffix.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSameOrNestedKey(parentKey: string, candidateKey: string): boolean {
  const rel = path.relative(parentKey, candidateKey);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function markWorktreeBaseRefreshQuarantined(worktreePath: string): void {
  quarantinedRefreshPaths.add(normalizeRefreshPathKey(worktreePath));
}

export function isWorktreeBaseRefreshQuarantined(target: { workDir?: string }): boolean {
  if (quarantinedRefreshPaths.size === 0 || !target.workDir) return false;
  const normalizedWorkDir = normalizeRefreshPathKey(target.workDir);
  for (const quarantinedKey of quarantinedRefreshPaths) {
    if (isSameOrNestedKey(quarantinedKey, normalizedWorkDir)) {
      return true;
    }
  }
  return false;
}

export function _clearWorktreeBaseRefreshQuarantineForTests(): void {
  quarantinedRefreshPaths.clear();
}

export async function withWorktreeBaseRefreshFence<T>(
  worktreePath: string,
  sessionId: string,
  run: () => Promise<T>,
): Promise<T> {
  const token = Symbol('worktree-base-refresh');
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  activeBaseRefreshes.set(token, {
    sessionId,
    pathKey: normalizeRefreshPathKey(worktreePath),
    promise,
  });
  try {
    return await run();
  } finally {
    activeBaseRefreshes.delete(token);
    release();
  }
}

export async function awaitActiveWorktreeBaseRefresh(
  target: { sessionId?: string; workDir?: string },
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw createAbortError(signal.reason);
  if (isWorktreeBaseRefreshQuarantined(target)) {
    throw new Error('Git process cleanup unconfirmed; repository writes disabled until restart');
  }
  if (activeBaseRefreshes.size === 0) return;

  const normalizedWorkDir = target.workDir ? normalizeRefreshPathKey(target.workDir) : null;
  for (;;) {
    if (signal?.aborted) throw createAbortError(signal.reason);
    if (isWorktreeBaseRefreshQuarantined(target)) {
      throw new Error('Git process cleanup unconfirmed; repository writes disabled until restart');
    }
    let match: ActiveBaseRefreshEntry | undefined;
    for (const entry of activeBaseRefreshes.values()) {
      const matchesSession = Boolean(target.sessionId && entry.sessionId === target.sessionId);
      const matchesPath = Boolean(normalizedWorkDir && isSameOrNestedKey(entry.pathKey, normalizedWorkDir));
      if (matchesSession || matchesPath) {
        match = entry;
        break;
      }
    }
    if (!match) return;
    if (!signal) {
      await match.promise;
      continue;
    }
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        match.promise,
        new Promise<never>((_, reject) => {
          onAbort = () => reject(createAbortError(signal.reason));
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }
}
