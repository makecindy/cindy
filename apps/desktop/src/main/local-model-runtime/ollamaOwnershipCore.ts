import path from 'node:path';
import { lstatSync, readFileSync } from 'node:fs';
import os from 'node:os';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import { createHash } from 'node:crypto';
import { isAppSessionBoundaryPending, onAppSessionInvalidated } from '../appSessionState.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { workdirDiagnosticErrorCode } from '../workdirDiagnostics.js';
import type { LocalModelOwnerScope } from './service.js';

export type ModelWriteScope = {
  owner?: LocalModelOwnerScope | null;
  ownerStillActive?: () => boolean;
  signal?: AbortSignal;
  beforeDispatch?: () => void;
  installation?: (value: import('../../shared/localModelRuntime.js').LocalRuntimeInstallProgress) => void;
  pulling?: (value: import('../../shared/localModelRuntime.js').LocalModelPullProgress) => void;
};

export function ownerKey(owner?: LocalModelOwnerScope | null) {
  if (!owner) return undefined;
  if (!owner.dataOwnerId) refused();
  return createHash('sha256').update(owner.dataOwnerId).digest('hex');
}

function refused(): never {
  throwIpcError('PRECONDITION_FAILED', 'local model request is no longer current');
}

export function assertModelWrite(scope?: ModelWriteScope) {
  if (scope?.owner && (!scope.owner.dataOwnerId || !scope.ownerStillActive)) refused();
  if (scope?.ownerStillActive && !scope.ownerStillActive()) refused();
}

export function matchOperation(owner: LocalModelOwnerScope | null, scope?: ModelWriteScope) {
  assertModelWrite(scope);
  if (owner?.dataOwnerId !== scope?.owner?.dataOwnerId || owner?.generation !== scope?.owner?.generation) refused();
}

export function checkpointSaveErrorCode(error: unknown): string {
  try {
    let current = error;
    for (let depth = 0; current && typeof current === 'object' && depth <= 4; depth += 1) {
      const code = workdirDiagnosticErrorCode(current);
      if (code !== 'UNKNOWN') return code;
      current = (current as { cause?: unknown }).cause;
    }
  } catch {
    return 'UNKNOWN';
  }
  return 'UNKNOWN';
}

export function shouldSaveFailedPullCheckpoint(input: { checkpointArmed: boolean; ownerChanged: boolean; ownerStillActive?: () => boolean }): boolean {
  return input.checkpointArmed && !input.ownerChanged && input.ownerStillActive?.() !== false;
}

export function shouldDiscardPausedOnAbort(reason: 'pause' | 'cancel', hasPaused: () => boolean): boolean {
  return reason === 'cancel' && hasPaused();
}

export function decideAbortPullFailure(input: { ownerChanged: boolean; aborted: boolean; reason: 'pause' | 'cancel'; hasPaused: () => boolean }): 'cleanup' | 'rethrow' | 'ok' {
  if (input.ownerChanged) return 'rethrow';
  if (input.reason === 'cancel') {
    if (input.aborted || input.hasPaused()) return 'cleanup';
    return 'rethrow';
  }
  return input.aborted ? 'ok' : 'rethrow';
}

export function createModelWrites(read: (() => LocalModelOwnerScope) | undefined, authorize: (event: unknown) => void) {
  let writer: ReturnType<typeof sharedWriter> | undefined;
  const shutdown = new AbortController();
  async function run<T>(event: unknown, work: (scope: ModelWriteScope, check: () => void) => Promise<T>, lifetime?: AbortSignal): Promise<T> {
    authorize(event);
    const owner = read && { ...read() };
    if (shutdown.signal.aborted || isAppSessionBoundaryPending() || !owner?.dataOwnerId) refused();
    const stopped = new AbortController();
    const signal = AbortSignal.any([shutdown.signal, stopped.signal, ...(lifetime ? [lifetime] : [])]);
    const off = onAppSessionInvalidated(() => stopped.abort());
    while (writer?.users === 0) await writer.completion;
    if (signal.aborted) {
      off();
      refused();
    }
    const lease = writer ??= sharedWriter();
    lease.users++;
    const ownerStillActive = () => {
      if (signal.aborted || isAppSessionBoundaryPending() || !lease.current()) return false;
      try { authorize(event); } catch { return false; }
      const now = read?.();
      return !!owner?.dataOwnerId && owner.dataOwnerId === now?.dataOwnerId && owner.generation === now.generation;
    };
    const check = () => { if (!ownerStillActive()) refused(); };
    const scope = { owner, ownerStillActive, beforeDispatch: check, signal };
    try {
      await lease.acquired;
      check();
      return await work(scope, check);
    } finally {
      off();
      if (--lease.users === 0) {
        lease.release();
        await lease.completion;
        writer = undefined;
      }
    }
  }
  return Object.assign(run, {
    async close() {
      shutdown.abort();
      await writer?.completion;
    },
  });
}

function sharedWriter() {
  const acquired = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const file = path.join(os.homedir(), '.cindy-ollama-writer.lock');
  let current = () => false;
  const completion = withCrossProcessLock(file,
    { label: 'Ollama model writer', waitMs: 0 }, async lock => {
      if (!lock.held) throwIpcError('SESSION_RUNNING', 'Ollama resources busy');
      const original = lstatSync(file, { bigint: true });
      if (!original.isFile() || !original.ino || original.size > 1024n) refused();
      const record = readFileSync(file, 'utf8');
      if (JSON.parse(record).pid !== process.pid) refused();
      current = () => {
        try {
          const now = lstatSync(file, { bigint: true });
          return now.dev === original.dev && now.ino === original.ino && now.birthtimeNs === original.birthtimeNs &&
            now.size === original.size && readFileSync(file, 'utf8') === record;
        } catch { return false; }
      };
      acquired.resolve();
      await release.promise;
    }).catch(error => acquired.reject(error));
  return { acquired: acquired.promise, release: release.resolve, completion, current: () => current(), users: 0 };
}
