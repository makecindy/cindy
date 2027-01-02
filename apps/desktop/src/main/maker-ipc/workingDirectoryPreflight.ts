import path from 'node:path';
import type { AgentKind, EngineKind } from '@cindy/maker-core';
import { isIpcError } from '../../shared/ipc-errors.js';
import type { Logger } from '../logger.js';
import type { createWorkingDirectoryRecovery } from './workingDirectoryRecovery.js';
import { workdirDiagnosticContext, workdirDiagnosticErrorCode, workdirDiagnosticId } from '../workdirDiagnostics.js';
import { probeSessionWorkingDirectory, workdirErrorCode, type SessionWorkingDirectoryStat } from './sessionWorkingDirectoryProbe.js';

export class WorkingDirectoryNotReadyError extends Error {
  readonly code = 'WORKDIR_MISSING' as const;

  constructor(sessionId: string, options?: ErrorOptions) {
    super(`[WORKDIR_MISSING] working directory is not ready for session ${sessionId}`, options);
    this.name = 'WorkingDirectoryNotReadyError';
  }
}

export function isWorkingDirectoryNotReadyError(error: unknown): error is WorkingDirectoryNotReadyError {
  return error instanceof WorkingDirectoryNotReadyError;
}

export type SwitchWorkingDirPreflight = (
  sessionId: string,
  workingDir: string | undefined,
  agentKind: EngineKind,
  remoteHostId: string | null | undefined,
  opts?: { preferFallbackOnMissing?: boolean; assertWritable?: () => void },
) => Promise<boolean>;

export async function assertWorkingDirReadyForSwitch(params: {
  sessionId: string;
  workingDir: string | undefined;
  agentKind: EngineKind;
  remoteHostId: string | null | undefined;
  preferFallbackOnMissing?: boolean;
  prepareWorkingDirForStart: SwitchWorkingDirPreflight;
  assertCurrent?: () => void;
  log: { warn(message: string, meta?: Record<string, unknown>): void };
  logMessage: string;
}): Promise<void> {
  const {
    sessionId,
    workingDir,
    agentKind,
    remoteHostId,
    preferFallbackOnMissing,
    prepareWorkingDirForStart,
    assertCurrent,
    log,
    logMessage,
  } = params;
  let workingDirReady: boolean;
  try {
    workingDirReady = await prepareWorkingDirForStart(
      sessionId,
      workingDir,
      agentKind,
      remoteHostId,
      preferFallbackOnMissing || assertCurrent
        ? {
            ...(preferFallbackOnMissing ? { preferFallbackOnMissing: true } : {}),
            ...(assertCurrent ? { assertWritable: assertCurrent } : {}),
          }
        : undefined,
    );
  } catch (err: unknown) {
    assertCurrent?.();
    if (err instanceof WorkingDirectoryNotReadyError || isIpcError(err)) throw err;
    if (!workdirErrorCode(err)) throw err;
    log.warn(logMessage, {
      sessionId,
      code: workdirDiagnosticErrorCode(err),
    });
    throw new WorkingDirectoryNotReadyError(sessionId, { cause: err });
  }
  assertCurrent?.();
  if (!workingDirReady) {
    throw new WorkingDirectoryNotReadyError(sessionId);
  }
}

export type AttachedWorktreeReadiness =
  | { status: 'ready' }
  | { status: 'retry'; worktreePath?: string };

export interface WorkingDirectoryPreflightDeps {
  workingDirectoryRecovery: ReturnType<typeof createWorkingDirectoryRecovery>;
  statWorkingDirectory(dir: string): Promise<SessionWorkingDirectoryStat>;
  readBoundWorkingDir(sessionId: string): Promise<string | null | readonly (string | null)[]>;
  getUserDataPath(): string;
  isCindyMakeWorktreePath(userData: string, dir: string): boolean;
  assertCindyMakeWorkspace(userData: string, dir: string): Promise<unknown>;
  getManagedWorktreeBasePath(dir: string): string | null;
  getManagedWorktreeReadinessForSession(sessionId: string, dir: string): Promise<'ready' | 'gone' | 'retry'>;
  ensureAttachedWorktreeReadyForSession(sessionId: string, dir: string): Promise<AttachedWorktreeReadiness>;
  findSimilarDirOnDisk(dir: string): Promise<string | null>;
  listActiveSessions(): { id: string; workDir: string; remoteHostId?: string | null }[];
  emitWorkDirMissingError(sessionId: string, dir: string, source: AgentKind | undefined, reason: 'not-exist' | 'not-dir', similar?: string | null): void;
  workdirLog: Pick<Logger, 'debug' | 'warn'>;
  log: Pick<Logger, 'debug' | 'warn'>;
}

export function createWorkingDirectoryPreflight(deps: WorkingDirectoryPreflightDeps) {
  const {
    workingDirectoryRecovery, statWorkingDirectory, readBoundWorkingDir, getUserDataPath,
    isCindyMakeWorktreePath, assertCindyMakeWorkspace, getManagedWorktreeBasePath,
    getManagedWorktreeReadinessForSession, ensureAttachedWorktreeReadyForSession, findSimilarDirOnDisk, listActiveSessions,
    emitWorkDirMissingError, workdirLog, log,
  } = deps;
  return async function checkWorkDirExists(
    sessionId: string,
    requestedWorkingDir: string | undefined | null,
    agentKind: EngineKind | undefined,
    remoteHostId?: string | null,
    opts?: {
      suppressMissingBroadcast?: boolean;
      preferFallbackOnMissing?: boolean;
      allowMissingRecovery?: boolean;
      assertWritable?: () => void;
    },
  ): Promise<boolean> {
    if (remoteHostId) return true;
    if (!requestedWorkingDir?.trim()) return true;
    const cindyMakeWorkspace = isCindyMakeWorktreePath(getUserDataPath(), requestedWorkingDir);
    if (cindyMakeWorkspace) workingDirectoryRecovery.discard(sessionId);
    let workingDir = workingDirectoryRecovery.resolve(sessionId, requestedWorkingDir);
    const source: AgentKind | undefined = agentKind === 'acp'
      ? undefined
      : agentKind === 'codex' || agentKind === 'pi' ? agentKind : 'claude-code';
    const suppress = opts?.suppressMissingBroadcast === true;
    const startedAt = Date.now();
    const diagnosticContext = {
      ...workdirDiagnosticContext(sessionId, workingDir),
      suppressMissingBroadcast: suppress,
      usingFallback: workingDirectoryRecovery.isFallback(sessionId, workingDir),
    };
    try {
      if (cindyMakeWorkspace) await assertCindyMakeWorkspace(getUserDataPath(), workingDir);
      if (!cindyMakeWorkspace &&
        !workingDirectoryRecovery.isFallback(sessionId, workingDir) &&
        getManagedWorktreeBasePath(path.resolve(workingDir).replace(/\\/g, '/')) === null) {
        if (!await workingDirectoryRecovery.recover(sessionId, workingDir, undefined, [], 'ordinary', { existingFallbackOnly: true })) {
          workdirLog.debug('workdir preflight rejected', { ...diagnosticContext, reason: 'saved-recovery-lookup-failed' });
          return false;
        }
        workingDir = workingDirectoryRecovery.resolve(sessionId, workingDir);
      }
      const normalizedWorkingDir = path.resolve(workingDir).replace(/\\/g, '/');
      const managedWorktree = getManagedWorktreeBasePath(normalizedWorkingDir) !== null;
      const ensureManagedWorktreeReady = async (): Promise<boolean> => {
        if (!managedWorktree) {
          if (cindyMakeWorkspace) return true;
          const attached = await ensureAttachedWorktreeReadyForSession(sessionId, workingDir);
          if (attached.status === 'ready') return true;
          const missingPath = attached.worktreePath ?? workingDir;
          (suppress ? workdirLog.debug : workdirLog.warn)('workdir preflight rejected', {
            ...diagnosticContext,
            reason: 'attached-worktree-not-ready',
          });
          if (suppress) {
            log.debug('send: attached managed worktree not ready (broadcast suppressed, caller has fallback)', {
              sessionId,
              workingDir,
              worktreePath: attached.worktreePath,
            });
          } else {
            emitWorkDirMissingError(sessionId, missingPath, source, 'not-exist');
          }
          return false;
        }
        const ready = await getManagedWorktreeReadinessForSession(sessionId, workingDir);
        if (ready === 'ready') return true;
        (suppress ? workdirLog.debug : workdirLog.warn)('workdir preflight rejected', { ...diagnosticContext, reason: 'managed-worktree-not-ready' });
        if (suppress) {
          log.debug('send: managed worktree not ready (broadcast suppressed, caller has fallback)', {
            sessionId,
            workingDir,
          });
        } else {
          emitWorkDirMissingError(sessionId, workingDir, source, 'not-exist');
        }
        return false;
      };
      const probe = await probeSessionWorkingDirectory(workingDir, {
        stat: statWorkingDirectory,
        readBoundWorkingDir: async () => {
          const boundWorkingDir = await readBoundWorkingDir(sessionId);
          const resolveBoundWorkingDir = (dir: string | null) =>
            dir ? workingDirectoryRecovery.resolve(sessionId, dir) : null;
          if (typeof boundWorkingDir === 'string' || boundWorkingDir === null) {
            return resolveBoundWorkingDir(boundWorkingDir);
          }
          return boundWorkingDir.map(resolveBoundWorkingDir);
        },
      });
      if (probe.kind === 'bound-timeout') {
        if (!await ensureManagedWorktreeReady()) return false;
        workingDirectoryRecovery.deferObservationUntilNextProbe(sessionId, workingDir);
        workdirLog.debug('workdir preflight timeout tolerated for bound session', {
          ...diagnosticContext, code: 'WORKDIR_PROBE_TIMEOUT', reason: 'bound-directory',
          elapsedMs: Date.now() - startedAt,
        });
        return true;
      }
      const stat = probe.stat;
      if (!stat.isDirectory()) {
        (suppress ? workdirLog.debug : workdirLog.warn)('workdir preflight rejected', { ...diagnosticContext, reason: 'not-directory' });
        if (suppress) {
          log.debug('send: workdir not a directory (broadcast suppressed, caller has fallback)', {
            sessionId,
            workingDir,
          });
        } else {
          emitWorkDirMissingError(sessionId, workingDir, source, 'not-dir');
        }
        return false;
      }
      if (!await ensureManagedWorktreeReady()) return false;
      const preferFallbackOnMissing = opts?.preferFallbackOnMissing === true;
      const assertWritable = opts?.assertWritable;
      if (!cindyMakeWorkspace && getManagedWorktreeBasePath(normalizedWorkingDir) === null) {
        if (!await workingDirectoryRecovery.recover(
          sessionId,
          workingDir,
          undefined,
          [],
          'ordinary',
          preferFallbackOnMissing || assertWritable
            ? {
                ...(preferFallbackOnMissing ? { preferFallbackOnMissing: true } : {}),
                ...(assertWritable ? { assertWritable } : {}),
              }
            : undefined,
        )) {
          (suppress ? workdirLog.debug : workdirLog.warn)('workdir preflight rejected', { ...diagnosticContext, reason: 'recovery-failed-after-stat' });
          return false;
        }
        await workingDirectoryRecovery.observe(sessionId, workingDir, stat);
      }
      return true;
    } catch (error) {
      const errorCode = workdirErrorCode(error);
      const reportProbeFailure = suppress || errorCode === 'WORKDIR_PROBE_TIMEOUT' ? workdirLog.debug : workdirLog.warn;
      reportProbeFailure('workdir preflight failed', {
        ...diagnosticContext, code: workdirDiagnosticErrorCode(error), elapsedMs: Date.now() - startedAt,
      });
      if (errorCode === 'WORKDIR_PROBE_TIMEOUT') {
        if (suppress) {
          log.debug('send: workdir probe timed out (broadcast suppressed, caller has fallback)', {
            sessionId, workingDir,
          });
          return false;
        }
        throw error;
      }
      if (errorCode === 'ENOTDIR') {
        (suppress ? workdirLog.debug : workdirLog.warn)('workdir preflight rejected', { ...diagnosticContext, reason: 'not-directory' });
        if (suppress) {
          log.debug('send: workdir not a directory (broadcast suppressed, caller has fallback)', {
            sessionId,
            workingDir,
          });
        } else {
          emitWorkDirMissingError(sessionId, workingDir, source, 'not-dir');
        }
        return false;
      }
      if (errorCode !== 'ENOENT') {
        if (suppress) {
          log.debug('send: workdir probe unavailable (broadcast suppressed, caller has fallback)', {
            sessionId, workingDir, code: workdirDiagnosticErrorCode(error),
          });
          return false;
        }
        throw error;
      }
      if (cindyMakeWorkspace) {
        if (!suppress) emitWorkDirMissingError(sessionId, workingDir, source, 'not-exist');
        return false;
      }
      const restored = await getManagedWorktreeReadinessForSession(sessionId, workingDir);
      if (restored === 'ready') {
        workdirLog.debug('workdir preflight recovered', { ...diagnosticContext, action: 'managed-worktree-restored' });
        log.debug('send: restored missing managed worktree', { sessionId, workingDir });
        return true;
      }
      let similar: string | null = null;
      const preferFallbackOnMissing = opts?.preferFallbackOnMissing === true;
      const assertWritable = opts?.assertWritable;
      const allowMissingRecovery = opts?.allowMissingRecovery ?? !suppress;
      if (
        allowMissingRecovery &&
        errorCode === 'ENOENT' &&
        getManagedWorktreeBasePath(path.resolve(workingDir).replace(/\\/g, '/')) === null &&
        await (preferFallbackOnMissing
          ? (assertWritable
              ? workingDirectoryRecovery.recover(sessionId, workingDir, undefined, [], 'missing-directory', { assertWritable })
              : workingDirectoryRecovery.recover(sessionId, workingDir, undefined, [], 'missing-directory'))
          : (assertWritable
              ? workingDirectoryRecovery.recover(sessionId, workingDir, async () => {
                  similar = await findSimilarDirOnDisk(workingDir!);
                  return similar;
                },
                  listActiveSessions()
                    .filter((session) => !session.remoteHostId)
                    .map((session) => ({ id: session.id, workingDir: session.workDir })),
                  'ordinary',
                  { assertWritable })
              : workingDirectoryRecovery.recover(sessionId, workingDir, async () => {
                  similar = await findSimilarDirOnDisk(workingDir!);
                  return similar;
                },
                  listActiveSessions()
                    .filter((session) => !session.remoteHostId)
                    .map((session) => ({ id: session.id, workingDir: session.workDir })))))
      ) {
        const resolvedDir = workingDirectoryRecovery.resolve(sessionId, workingDir);
        workdirLog.debug('workdir preflight recovered', {
          ...diagnosticContext, code: workdirDiagnosticErrorCode(error),
          resolvedDirectoryRef: workdirDiagnosticId(resolvedDir),
          usingFallback: workingDirectoryRecovery.isFallback(sessionId, workingDir),
          sameDirectory: path.resolve(workingDir) === path.resolve(resolvedDir),
          elapsedMs: Date.now() - startedAt,
        });
        log.debug('send: working directory recovery completed', { sessionId, workingDir });
        return true;
      }
      if (suppress) {
        log.debug('send: workdir missing (broadcast suppressed, caller has fallback)', {
          sessionId,
          workingDir,
        });
        return false;
      }
      workdirLog.warn('workdir preflight blocked', {
        ...diagnosticContext, code: workdirDiagnosticErrorCode(error), reportedReason: 'not-exist',
        recoveryEligible: errorCode === 'ENOENT',
        managedWorktree: getManagedWorktreeBasePath(path.resolve(workingDir).replace(/\\/g, '/')) !== null,
        similarPathFound: !!similar, elapsedMs: Date.now() - startedAt,
      });
      emitWorkDirMissingError(sessionId, workingDir, source, 'not-exist', similar);
      return false;
    }
  };
}
