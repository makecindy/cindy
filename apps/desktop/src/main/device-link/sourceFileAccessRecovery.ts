import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { stat } from 'node:fs/promises';
import { createSourceFileAccessError, isSourceFileAccessError } from './sourceFileError';

interface SourceFileAccessRecovery {
  selectFile(source: string): Promise<string | null>;
  assertCurrent(): void;
  signal?: AbortSignal;
}
interface SourceFileAccessRecoveryScope extends SourceFileAccessRecovery {
  attempted: Set<string>;
  authorized: Set<string>;
  discard: Set<() => void>;
  selectChain: Promise<void>;
  selectFailed: boolean;
}
const recoveryContext = new AsyncLocalStorage<SourceFileAccessRecoveryScope>();

export function withSourceFileAccessRecovery<T>(recovery: SourceFileAccessRecovery, operation: () => Promise<T>): Promise<T> {
  const discard = new Set<() => void>();
  const discardUploads = () => {
    for (const cleanup of discard) cleanup();
    discard.clear();
  };
  recovery.signal?.addEventListener('abort', discardUploads, { once: true });
  return recoveryContext.run(
    { ...recovery, attempted: new Set(), authorized: new Set(), discard, selectChain: Promise.resolve(), selectFailed: false },
    async () => {
    try {
      return await operation();
    } catch (error) {
      discardUploads();
      try {
        recovery.assertCurrent();
      } catch (assertError) {
        if (isScopeTeardownSymptom(error, recovery.signal)) {
          attachDiagnosticCause(assertError, error);
          throw assertError;
        }
        attachDiagnosticCause(error, assertError);
      }
      throw error;
    } finally {
      recovery.signal?.removeEventListener('abort', discardUploads);
      discard.clear();
    }
  });
}

function attachDiagnosticCause(error: unknown, cause: unknown): void {
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) return;
  try {
    const current = (error as { cause?: unknown }).cause;
    if (current === undefined || current === null) (error as { cause?: unknown }).cause = cause;
  } catch {
  }
}

const CANCELLED_SENTINELS = new Set(['UPLOAD_CANCELLED', 'FILE_PEER_CANCELLED']);

function unwrapIpcMessage(message: string): string {
  const match = /^\[[A-Z0-9_]+\]\s+([\s\S]*)$/.exec(message);
  return (match ? match[1] : message).trim();
}

function isCancellationSentinel(message: unknown): boolean {
  if (typeof message !== 'string') return false;
  return CANCELLED_SENTINELS.has(unwrapIpcMessage(message));
}

export function isScopeTeardownSymptom(error: unknown, signal?: AbortSignal): boolean {
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) return false;
  const candidate = error as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
  if (isAbortMarker(candidate)) return true;
  if (signal && error === signal.reason) return true;
  if (signal?.aborted !== true) return false;
  return chainHasAbortMarker(candidate.cause, 0);
}

function isAbortMarker(error: { name?: unknown; code?: unknown; message?: unknown }): boolean {
  if (error.name === 'AbortError' || error.code === 'ABORT_ERR') return true;
  return isCancellationSentinel(error.message);
}

function chainHasAbortMarker(cause: unknown, depth: number): boolean {
  if (depth > 3 || cause === null || (typeof cause !== 'object' && typeof cause !== 'function')) return false;
  const candidate = cause as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
  if (isAbortMarker(candidate)) return true;
  return chainHasAbortMarker(candidate.cause, depth + 1);
}

export function sourceFileAccessTransferOptions(): { assertCurrent?: () => void; signal?: AbortSignal } {
  const scope = recoveryContext.getStore();
  return scope ? { assertCurrent: scope.assertCurrent, signal: scope.signal } : {};
}

export function onSourceFileAccessDiscard(cleanup: () => void): boolean {
  const scope = recoveryContext.getStore();
  if (!scope) return false;
  if (scope.signal?.aborted) cleanup();
  else scope.discard.add(cleanup);
  return true;
}

export function releaseSourceFileAccessUploads(): void {
  recoveryContext.getStore()?.discard.clear();
}

async function isSelectedSource(source: string, selected: string): Promise<boolean> {
  if (selected === source) return true;
  if (process.platform !== 'win32'
    || path.win32.normalize(selected).toLowerCase() !== path.win32.normalize(source).toLowerCase()) return false;
  try {
    const [original, confirmed] = await Promise.all([stat(source, { bigint: true }), stat(selected, { bigint: true })]);
    return original.isFile() && confirmed.isFile() && original.ino !== 0n
      && original.dev === confirmed.dev && original.ino === confirmed.ino;
  } catch {
    return false;
  }
}

function normalizeSourceKey(source: string): string {
  return process.platform === 'win32'
    ? path.win32.normalize(source)
    : path.normalize(source);
}

function awaitWithAbort<T>(work: Promise<T>, ...signals: Array<AbortSignal | undefined>): Promise<T> {
  const active = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  if (active.some((signal) => signal.aborted)) {
    void work.catch(() => undefined);
    return Promise.reject(new Error('UPLOAD_CANCELLED'));
  }
  if (active.length === 0) return work;
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      for (const signal of active) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      void work.catch(() => undefined);
      reject(new Error('UPLOAD_CANCELLED'));
    };
    for (const signal of active) signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

async function hasAuthorizedEquivalent(
  scope: SourceFileAccessRecoveryScope,
  source: string,
  sourceKey: string,
): Promise<boolean> {
  if (scope.authorized.has(sourceKey)) return true;
  if (process.platform !== 'win32') return false;
  for (const granted of scope.authorized) {
    if (await isSelectedSource(source, granted)) return true;
  }
  return false;
}

async function confirmSourceAccessSerialized(
  scope: SourceFileAccessRecoveryScope,
  source: string,
  sourceKey: string,
  originalError: unknown,
  batchSignal?: AbortSignal,
): Promise<void> {
  if (scope.signal?.aborted || batchSignal?.aborted) throw new Error('UPLOAD_CANCELLED');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const previous = scope.selectChain;
  scope.selectChain = previous.then(() => gate);
  try {
    await awaitWithAbort(previous, scope.signal, batchSignal);
    try {
      scope.assertCurrent();
    } catch (assertError) {
      attachDiagnosticCause(originalError, assertError);
      throw originalError;
    }
    if (scope.signal?.aborted || batchSignal?.aborted) throw new Error('UPLOAD_CANCELLED');
    if (scope.selectFailed) throw createSourceFileAccessError();
    if (await awaitWithAbort(hasAuthorizedEquivalent(scope, source, sourceKey), scope.signal, batchSignal)) {
      if (scope.signal?.aborted || batchSignal?.aborted) throw new Error('UPLOAD_CANCELLED');
      scope.authorized.add(sourceKey);
      return;
    }
    try {
      scope.assertCurrent();
    } catch (assertError) {
      attachDiagnosticCause(originalError, assertError);
      throw originalError;
    }
    if (scope.signal?.aborted || batchSignal?.aborted) throw new Error('UPLOAD_CANCELLED');
    if (scope.attempted.has(sourceKey)) throw originalError;
    scope.attempted.add(sourceKey);
    let selected: string | null;
    try {
      selected = await awaitWithAbort(scope.selectFile(source), scope.signal, batchSignal);
    } catch (selectError) {
      if (!scope.signal?.aborted && !batchSignal?.aborted) {
        scope.selectFailed = true;
      }
      throw selectError;
    }
    scope.assertCurrent();
    if (scope.signal?.aborted || batchSignal?.aborted) throw new Error('UPLOAD_CANCELLED');
    if (!selected || !(await awaitWithAbort(isSelectedSource(source, selected), scope.signal, batchSignal))) {
      if (!scope.signal?.aborted && !batchSignal?.aborted) {
        scope.selectFailed = true;
      }
      throw createSourceFileAccessError();
    }
    scope.authorized.add(sourceKey);
    const selectedKey = normalizeSourceKey(selected);
    if (selectedKey !== sourceKey) scope.authorized.add(selectedKey);
  } finally {
    release();
  }
}

export async function readWithSourceFileAccessRecovery<T>(
  source: string,
  read: () => Promise<T>,
  batchSignal?: AbortSignal,
): Promise<T> {
  const scope = recoveryContext.getStore();
  scope?.assertCurrent();
  const sourceKey = normalizeSourceKey(source);
  const alreadyAuthorizedBeforeRead = scope?.authorized.has(sourceKey) === true;
  try {
    const result = await read();
    scope?.assertCurrent();
    return result;
  } catch (error) {
    if (!scope || !isSourceFileAccessError(error, source)
      || !(process.platform === 'win32' ? path.win32 : path).isAbsolute(source) || alreadyAuthorizedBeforeRead) throw error;
    await confirmSourceAccessSerialized(scope, source, sourceKey, error, batchSignal);
    scope.assertCurrent();
    const result = await read();
    scope.assertCurrent();
    return result;
  }
}
