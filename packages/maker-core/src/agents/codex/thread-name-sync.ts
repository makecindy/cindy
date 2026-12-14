import type { Logger } from '../../interfaces/logger.js';
import {
  JSONRPC_ERROR_CODE,
  Method,
  type ThreadNameSetParams,
  type ThreadNameSetResponse,
} from './app-server/protocol.js';

export const CODEX_THREAD_NAME_SYNC_TIMEOUT_MS = 5_000;
const MAX_SYNC_ATTEMPTS_PER_PASS = 8;
const unsupportedProcesses = new WeakSet<object>();

export interface CodexThreadNameTarget {
  readonly threadId: string;
  readonly historyHome?: string;
  readonly sqliteHome?: string;
  readonly processToken?: object | null;
}

export interface CodexThreadNameRequestOptions {
  timeoutMs?: number;
  existingProcess?: object;
  beforeDispatch?: (process: object) => void;
}

export interface CodexThreadNameSyncDeps {
  initialTitle?: string | null;
  isActive: () => boolean;
  getCurrentTarget: () => CodexThreadNameTarget | null;
  request: (
    method: typeof Method.ThreadNameSet,
    params: ThreadNameSetParams,
    opts?: CodexThreadNameRequestOptions,
  ) => Promise<ThreadNameSetResponse>;
  logger: Logger;
  timeoutMs?: number;
}

export interface CodexThreadNameSync {
  getDesiredTitle(): string | null;
  seedAppliedName(target: CodexThreadNameTarget, rawName: string | null | undefined): void;
  setTitle(rawTitle: string | null | undefined): Promise<void>;
  syncCurrentThread(opts?: {
    readLatestTitle?: () => string | null | undefined | Promise<string | null | undefined>;
    signal?: AbortSignal;
  }): Promise<void>;
  dispose(): void;
}

interface SyncedThreadRecord {
  threadId: string;
  historyHome: string;
  sqliteHome: string;
  processToken: object | null;
  name: string;
}

class CodexThreadNameTargetChangedError extends Error {
  constructor() {
    super('Codex thread name target changed before dispatch');
    this.name = 'CodexThreadNameTargetChangedError';
  }
}

export function normalizeCodexThreadName(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeTarget(target: CodexThreadNameTarget): Omit<SyncedThreadRecord, 'name'> {
  return {
    threadId: target.threadId,
    historyHome: target.historyHome ?? '',
    sqliteHome: target.sqliteHome ?? '',
    processToken: target.processToken ?? null,
  };
}

function sameTarget(
  left: Omit<SyncedThreadRecord, 'name'> | CodexThreadNameTarget | null,
  right: Omit<SyncedThreadRecord, 'name'> | CodexThreadNameTarget | null,
): boolean {
  if (!left || !right) return false;
  return (
    left.threadId === right.threadId &&
    (left.historyHome ?? '') === (right.historyHome ?? '') &&
    (left.sqliteHome ?? '') === (right.sqliteHome ?? '') &&
    (left.processToken ?? null) === (right.processToken ?? null)
  );
}

function isMethodNotFoundError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === JSONRPC_ERROR_CODE.METHOD_NOT_FOUND) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /-32601\b|method not found|unknown method/i.test(message);
}

export function createCodexThreadNameSync(deps: CodexThreadNameSyncDeps): CodexThreadNameSync {
  const timeoutMs = deps.timeoutMs ?? CODEX_THREAD_NAME_SYNC_TIMEOUT_MS;
  let desiredTitle: string | null = normalizeCodexThreadName(deps.initialTitle);
  let titleRevision = 0;
  let lastSynced: SyncedThreadRecord | null = null;
  let disposed = false;
  let inFlight: Promise<void> | null = null;
  let unsupportedWithoutProcessToken = false;

  const isUnsupportedFor = (processToken: object | null): boolean =>
    processToken ? unsupportedProcesses.has(processToken) : unsupportedWithoutProcessToken;

  const markUnsupportedFor = (processToken: object | null): void => {
    if (processToken) unsupportedProcesses.add(processToken);
    else unsupportedWithoutProcessToken = true;
  };

  const runLoop = async (signal?: AbortSignal): Promise<void> => {
    for (let attempt = 0; attempt < MAX_SYNC_ATTEMPTS_PER_PASS; attempt += 1) {
      if (disposed || signal?.aborted || !deps.isActive()) return;
      const rawTarget = deps.getCurrentTarget();
      if (!rawTarget?.threadId) return;
      const target = normalizeTarget(rawTarget);
      const name = desiredTitle;
      if (!name) return;
      if (isUnsupportedFor(target.processToken)) return;
      if (lastSynced && lastSynced.name === name && sameTarget(lastSynced, target)) return;

      try {
        await deps.request(
          Method.ThreadNameSet,
          { threadId: target.threadId, name },
          {
            timeoutMs,
            ...(target.processToken ? { existingProcess: target.processToken } : {}),
            beforeDispatch: (dispatchedProcess: object) => {
              if (
                disposed ||
                signal?.aborted ||
                !deps.isActive() ||
                !sameTarget(deps.getCurrentTarget(), target) ||
                (target.processToken !== null && dispatchedProcess !== target.processToken)
              ) {
                throw new CodexThreadNameTargetChangedError();
              }
            },
          },
        );
        if (!disposed && deps.isActive() && sameTarget(deps.getCurrentTarget(), target)) {
          lastSynced = { ...target, name };
        }
      } catch (error) {
        if (error instanceof CodexThreadNameTargetChangedError) {
          if (disposed || signal?.aborted || !deps.isActive()) return;
          continue;
        }
        if (isMethodNotFoundError(error)) {
          markUnsupportedFor(target.processToken);
          deps.logger.debug('codex thread/name/set unsupported on current app-server', {
            threadId: target.threadId,
          });
          return;
        }
        deps.logger.warn('codex thread/name/set failed (non-fatal)', {
          threadId: target.threadId,
          error: error instanceof Error ? error.message : String(error),
        });
        if (
          disposed ||
          signal?.aborted ||
          !deps.isActive() ||
          (desiredTitle === name && sameTarget(deps.getCurrentTarget(), target))
        ) {
          return;
        }
      }
    }
  };

  const scheduleSync = (signal?: AbortSignal): Promise<void> => {
    if (disposed || signal?.aborted || !deps.isActive()) return Promise.resolve();
    if (inFlight) {
      return inFlight.then(() => {
        if (disposed || signal?.aborted || !deps.isActive()) return;
        const currentTarget = deps.getCurrentTarget();
        if (!currentTarget?.threadId || !desiredTitle) return;
        if (isUnsupportedFor(currentTarget.processToken ?? null)) return;
        if (
          lastSynced &&
          lastSynced.name === desiredTitle &&
          sameTarget(lastSynced, currentTarget)
        ) {
          return;
        }
        return scheduleSync(signal);
      });
    }
    const pass = runLoop(signal).finally(() => {
      if (inFlight === pass) inFlight = null;
    });
    inFlight = pass;
    return pass;
  };

  return {
    getDesiredTitle(): string | null {
      return desiredTitle;
    },

    seedAppliedName(target: CodexThreadNameTarget, rawName: string | null | undefined): void {
      const normalized = normalizeCodexThreadName(rawName);
      if (!normalized || !target.threadId) return;
      lastSynced = { ...normalizeTarget(target), name: normalized };
    },

    setTitle(rawTitle: string | null | undefined): Promise<void> {
      titleRevision += 1;
      desiredTitle = normalizeCodexThreadName(rawTitle);
      if (!desiredTitle) return Promise.resolve();
      return scheduleSync();
    },

    async syncCurrentThread(opts): Promise<void> {
      if (disposed || opts?.signal?.aborted || !deps.isActive()) return;
      if (opts?.readLatestTitle) {
        const revisionBeforeRead = titleRevision;
        try {
          const latest = await opts.readLatestTitle();
          if (disposed || opts.signal?.aborted || !deps.isActive()) return;
          if (titleRevision === revisionBeforeRead) {
            const normalized = normalizeCodexThreadName(latest);
            if (normalized !== null) desiredTitle = normalized;
          }
        } catch (error) {
          deps.logger.debug('codex readLatestTitle failed (non-fatal)', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      await scheduleSync(opts?.signal);
    },

    dispose(): void {
      disposed = true;
    },
  };
}
