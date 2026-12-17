import path from 'node:path';

import type { AgentKind, Session } from '@cindy/maker-core';
import { trackTurnEndSnapshot } from './turnEndSnapshot.js';
import {
  currentOperationBudget,
  OperationBudget,
  operationCheckpoint,
  operationWait,
  SnapshotDispatchIntentDeadlineError,
  SnapshotOperationDeadlineError,
} from '../utils/operationBudget';
import { GitExecError } from '../worktree/gitExec';

import { deterministicLabel } from './gitSnapshotLabeler';
import { enqueueGitRepoWrite } from './gitRepoWriteQueue';
import { SnapshotGitIsolationError } from './isolatedGitExec';
import { SnapshotCaptureBudgetExceededError } from './snapshotFileFilter';
import type {
  CreateShadowMarkerInput,
  CreateShadowSavepointInput,
  ShadowSavepointResult,
  SkippedFileFingerprint,
} from './gitSnapshotService';

const AUTO_CAPTURE_BUDGET = {
  maxFiles: 10_000,
  maxTotalBytes: 256 * 1024 * 1024,
  timeoutMs: 5_000,
};

interface CoordinatorLogger {
  info: (msg: string, meta?: Record<string, unknown>) => void;
  warn: (msg: string, meta?: Record<string, unknown>) => void;
  debug: (msg: string, meta?: Record<string, unknown>) => void;
}

export interface GitSnapshotSessionContext {
  workingDir: string;
  agentKind: AgentKind;
  workspaceKind?: string | null;
  remoteHostId?: string | null;
  savepointRewind?: boolean;
}

export interface TurnStartOptions {
  anchor?: string;
}

export interface TurnAttemptTrace {
  stage?: string;
  anchorSource?: 'caller' | 'db';
}

export interface GitSnapshotCoordinatorDeps {
  deferWslTurn?: (id: string, begin: (signal: AbortSignal) => Promise<void>) => (() => void) | undefined;
  wslRoot?: (id: string, cwd: string) => Promise<string | null> | undefined;
  recordTurnAttempt?: (
    sessionId: string,
    options?: TurnStartOptions,
    trace?: TurnAttemptTrace,
  ) => Promise<TurnStartMetadata>;
  shouldSkipDispatchIntent?: (sessionId: string) => boolean;
  dispatchIntentTimeoutMs?: number;
  snapshotTimeoutMs?: number;
  readAutoSnapshotEnabled: () => boolean;
  readAutoInitProjectGit?: () => boolean;
  detectRepoRoot: (workingDir: string) => Promise<string | null>;
  initializeProjectGit?: (
    sessionId: string,
    context: GitSnapshotSessionContext,
    opts: { autoSnapshotEnabled: boolean; autoInitProjectGit?: boolean },
  ) => Promise<{ repoRoot?: string | null } | null>;
  getSessionContext: (sessionId: string) => Promise<GitSnapshotSessionContext | null>;
  resolveAnchor?: (sessionId: string) => Promise<string | undefined>;
  createShadowSavepoint: (
    repoPath: string,
    input: CreateShadowSavepointInput,
  ) => Promise<ShadowSavepointResult>;
  createShadowMarker: (
    repoPath: string,
    input: CreateShadowMarkerInput,
  ) => Promise<string | null>;
  logger: CoordinatorLogger;
}

interface ResolvedSnapshotSession {
  repoRoot: string;
  savepointRewind: boolean;
}

interface TurnStartState {
  repoRoot: string;
  turnStartCommit: string;
  turnStartSkippedFingerprints: SkippedFileFingerprint[];
  metadata: TurnStartMetadata;
}

interface TurnStartRecord extends Partial<TurnStartState> {
  cancelPendingWsl?: () => void;
  operation?: OperationBudget;
  intentOperation?: OperationBudget;
  aborted?: boolean;
  rewindGapRecorded?: boolean;
  autoSnapshotEnabled: boolean;
  autoInitProjectGit: boolean;
  promise: Promise<void>;
  ownerSessionId?: string;
  overlappedWithPeer?: boolean;
}

export interface TurnStartMetadata {
  anchor?: string;
  attemptId?: string;
}

const TURN_SNAPSHOT_BUDGET_MS = 8_000;
const TURN_DISPATCH_INTENT_BUDGET_MS = 15_000;
const TIMEOUT_BACKOFF_BASE_MS = 60_000;
const TIMEOUT_BACKOFF_MAX_MS = 15 * 60_000;
const MAX_TIMEOUT_BACKOFF_REPOS = 256;

interface RepoTimeoutBackoff {
  consecutiveTimeouts: number;
  untilMs: number;
}

function normalizeRepoBackoffKey(repoRoot: string): string {
  const resolved = path.resolve(repoRoot);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSnapshotTimeoutError(err: unknown): boolean {
  if (err instanceof GitExecError && err.timedOut) return true;
  if (err instanceof SnapshotCaptureBudgetExceededError && err.reason === 'deadline') return true;
  if (
    err instanceof SnapshotOperationDeadlineError &&
    !(err instanceof SnapshotDispatchIntentDeadlineError)
  ) {
    return true;
  }
  if (err instanceof SnapshotGitIsolationError) {
    return isSnapshotTimeoutError((err as Error & { cause?: unknown }).cause);
  }
  return false;
}

export class GitSnapshotCoordinator {
  private readonly sessionCache = new Map<string, ResolvedSnapshotSession>();
  private readonly turnStartQueues = new Map<string, TurnStartRecord[]>();
  private readonly activeTurnRecordsByRepo = new Map<string, Set<TurnStartRecord>>();
  private readonly operations = new Map<string, Set<OperationBudget>>();
  private readonly repoTimeoutBackoff = new Map<string, RepoTimeoutBackoff>();

  constructor(private readonly deps: GitSnapshotCoordinatorDeps) {}

  async onTurnStart(
    sessionId: string,
    signal?: AbortSignal,
    options?: TurnStartOptions,
  ): Promise<void> {
    if (this.deps.shouldSkipDispatchIntent?.(sessionId)) {
      return;
    }
    const autoSnapshotEnabled = this.deps.readAutoSnapshotEnabled();
    const record: TurnStartRecord = {
      autoSnapshotEnabled,
      autoInitProjectGit: this.deps.readAutoInitProjectGit?.() ?? autoSnapshotEnabled,
      promise: Promise.resolve(),
      ownerSessionId: sessionId,
    };
    if (autoSnapshotEnabled && this.deps.deferWslTurn) {
      record.cancelPendingWsl = this.deps.deferWslTurn(sessionId, async checkoutSignal => {
        checkoutSignal.throwIfAborted();
        if (record.aborted || !this.turnStartQueues.get(sessionId)?.includes(record)) {
          throw new Error('WSL checkout turn ended');
        }
        this.sessionCache.delete(sessionId);
        record.cancelPendingWsl = undefined;
        await this.startSnapshotRecord(sessionId, record, checkoutSignal, options);
      });
    }
    this.pushTurnStartRecord(sessionId, record);
    if (!record.cancelPendingWsl) await this.startSnapshotRecord(sessionId, record, signal, options);
  }

  private async startSnapshotRecord(
    sessionId: string, record: TurnStartRecord, signal?: AbortSignal, options?: TurnStartOptions,
  ): Promise<void> {
    const snapshotTimeoutMs = this.deps.snapshotTimeoutMs ?? TURN_SNAPSHOT_BUDGET_MS;
    const intentTimeoutMs =
      this.deps.dispatchIntentTimeoutMs ??
      this.deps.snapshotTimeoutMs ??
      TURN_DISPATCH_INTENT_BUDGET_MS;
    let intentRecorded = !this.deps.recordTurnAttempt;
    const trace: TurnAttemptTrace = {};
    const intentStartedAtMs = performance.now();
    record.promise = (async () => {
      if (this.deps.recordTurnAttempt) {
        const intentOperation = new OperationBudget(intentTimeoutMs);
        record.intentOperation = intentOperation;
        await this.runOperation(
          sessionId,
          intentOperation,
          async () => {
            record.metadata = await operationWait(
              this.deps.recordTurnAttempt!(sessionId, options, trace),
            );
            intentRecorded = true;
          },
          signal,
          () => !intentRecorded,
          () => ({
            stage: trace.stage ?? 'record-turn-attempt',
            ...(trace.anchorSource ? { anchorSource: trace.anchorSource } : {}),
            elapsedMs: Math.round(performance.now() - intentStartedAtMs),
            timeoutMs: intentTimeoutMs,
          }),
        );
      }
      if (record.aborted || signal?.aborted) {
        return;
      }
      const snapshotOperation = new OperationBudget(snapshotTimeoutMs);
      record.operation = snapshotOperation;
      await this.runOperation(
        sessionId,
        snapshotOperation,
        () => this.captureTurnStart(sessionId, record),
        signal,
      );
    })();
    try {
      await record.promise;
    } catch (error) {
      const queue = this.turnStartQueues.get(sessionId);
      const index = queue?.indexOf(record) ?? -1;
      if (index >= 0) queue!.splice(index, 1);
      if (queue?.length === 0) this.turnStartQueues.delete(sessionId);
      if (error instanceof SnapshotOperationDeadlineError) {
        throw new SnapshotDispatchIntentDeadlineError(error);
      }
      throw error;
    }
  }

  hasPendingTurnStart(sessionId: string): boolean {
    return (this.turnStartQueues.get(sessionId)?.length ?? 0) > 0;
  }

  private async captureTurnStart(sessionId: string, record: TurnStartRecord): Promise<void> {
    try {
      if (!record.autoSnapshotEnabled) {
        return;
      }

      const resolved = await this.resolveSession(
        sessionId,
        record.autoSnapshotEnabled,
        record.autoInitProjectGit,
      );
      if (!resolved) {
        return;
      }

      operationCheckpoint();
      record.repoRoot = resolved.repoRoot;
      this.registerActiveTurn(resolved.repoRoot, record);
      const metadataPromise = record.metadata ? Promise.resolve(record.metadata) : this.resolveTurnStartMetadata(sessionId);
      void metadataPromise.catch(() => {});
      await enqueueGitRepoWrite(resolved.repoRoot, async () => {
        const metadata = await operationWait(metadataPromise);
        record.metadata = metadata;
        try {
          const backoff = this.getActiveTimeoutBackoff(resolved.repoRoot);
          if (backoff) {
            this.deps.logger.debug('[git-snapshot] repo in timeout backoff, skip turn-start baseline', {
              sessionId,
              repoRoot: resolved.repoRoot,
              consecutiveTimeouts: backoff.consecutiveTimeouts,
              retryAfterMs: Math.max(0, backoff.untilMs - Date.now()),
            });
          } else {
            const turnStart = await operationWait(this.createTurnStartSavepoint(
              sessionId,
              resolved.repoRoot,
              metadata,
            ));
            this.clearTimeoutBackoff(resolved.repoRoot);
            record.turnStartCommit = turnStart.commit;
            record.turnStartSkippedFingerprints = turnStart.skippedFingerprints;
          }
        } catch (err) {
          if (isSnapshotTimeoutError(err)) {
            this.recordTimeoutBackoff(resolved.repoRoot, sessionId);
          }
          throw err;
        } finally {
          if (!record.turnStartCommit && resolved.savepointRewind) {
            record.rewindGapRecorded = await this.createRewindBlockedMarker(
              sessionId, resolved.repoRoot,
              'File rewind gap: turn-start baseline unavailable',
              '[git-snapshot] rewind gap marker created', metadata,
            );
          }
        }
      });
      record.metadata ??= await operationWait(metadataPromise);
    } catch (err) {
      this.deps.logger.warn('[git-snapshot] onTurnStart failed (swallowed)', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async onTurnEnd(sessionId: string, session?: Session, generation?: number): Promise<void> {
    const turnStart = this.shiftTurnStartRecord(sessionId);
    const budget = new OperationBudget(this.deps.snapshotTimeoutMs ?? TURN_SNAPSHOT_BUDGET_MS);
    const release = session && trackTurnEndSnapshot(session, generation ?? session.getTurnGeneration(), budget.signal);
    try {
      await this.runOperation(sessionId, budget, () => this.captureTurnEnd(sessionId, turnStart));
    } finally {
      release?.();
    }
  }

  private async captureTurnEnd(sessionId: string, turnStart: TurnStartRecord | undefined): Promise<void> {
    if (turnStart?.cancelPendingWsl) return;
    try {
      const autoSnapshotEnabled = turnStart?.autoSnapshotEnabled ?? this.deps.readAutoSnapshotEnabled();
      const autoInitProjectGit = turnStart
        ? turnStart.autoInitProjectGit
        : this.deps.readAutoInitProjectGit?.() ?? autoSnapshotEnabled;
      if (!autoSnapshotEnabled) return;
      if (turnStart && !turnStart.repoRoot) {
        await operationWait(turnStart.promise);
      }

      const resolved = await this.resolveSession(
        sessionId,
        autoSnapshotEnabled,
        autoInitProjectGit,
      );
      if (!resolved) return;

      await enqueueGitRepoWrite(resolved.repoRoot, async () => {
        if (turnStart) await operationWait(turnStart.promise);
        await this.snapshotAfterEdit(sessionId, resolved, turnStart);
      });
    } catch (err) {
      this.deps.logger.warn('[git-snapshot] onTurnEnd failed (swallowed)', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  onTurnAbort(sessionId: string): void {
    const record = this.shiftTurnStartRecord(sessionId);
    if (record) {
      record.aborted = true;
      record.intentOperation?.cancel();
      record.operation?.cancel();
    }
    for (const operation of this.operations.get(sessionId) ?? []) operation.cancel();
  }

  onSessionClosed(sessionId: string): void {
    for (const operation of this.operations.get(sessionId) ?? []) operation.cancel();
    this.sessionCache.delete(sessionId);
    const queue = this.turnStartQueues.get(sessionId);
    if (queue) {
      for (const record of queue) {
        record.cancelPendingWsl?.();
        record.aborted = true;
        record.intentOperation?.cancel();
        record.operation?.cancel();
        if (record.repoRoot) {
          this.unregisterActiveTurn(record.repoRoot, record);
        }
      }
    }
    this.turnStartQueues.delete(sessionId);
  }

  private async resolveSession(
    sessionId: string,
    autoSnapshotEnabled: boolean = this.deps.readAutoSnapshotEnabled(),
    autoInitProjectGit: boolean = this.deps.readAutoInitProjectGit?.() ?? autoSnapshotEnabled,
  ): Promise<ResolvedSnapshotSession | null> {
    const cached = this.sessionCache.get(sessionId);
    if (cached) return cached;

    operationCheckpoint();
    const ctx = await operationWait(this.deps.getSessionContext(sessionId));
    if (!ctx?.workingDir) return null;

    const managed = this.deps.wslRoot?.(sessionId, ctx.workingDir);
    let repoRoot = await operationWait(managed ?? this.deps.detectRepoRoot(ctx.workingDir));
    if (managed && !repoRoot) return null;
    if (!repoRoot && autoInitProjectGit && this.deps.initializeProjectGit) {
      const bootstrap = await operationWait(this.deps.initializeProjectGit(sessionId, ctx, {
        autoSnapshotEnabled,
        autoInitProjectGit,
      }));
      repoRoot = bootstrap?.repoRoot ?? null;
      if (!repoRoot) {
        repoRoot = await operationWait(this.deps.detectRepoRoot(ctx.workingDir));
      }
    }
    if (!repoRoot) return null;

    const resolved = {
      repoRoot,
      savepointRewind: ctx.agentKind === 'codex' || ctx.agentKind === 'pi' || ctx.savepointRewind === true,
    };
    operationCheckpoint();
    if (!managed) this.sessionCache.set(sessionId, resolved);
    return resolved;
  }

  private async snapshotAfterEdit(
    sessionId: string,
    { repoRoot, savepointRewind }: ResolvedSnapshotSession,
    turnStart: TurnStartRecord | undefined,
  ): Promise<void> {
    const baseline =
      turnStart?.repoRoot === repoRoot ? turnStart.turnStartCommit : undefined;
    if (!baseline) {
      this.deps.logger.debug('[git-snapshot] missing turn-start baseline, skip', {
        sessionId,
        repoRoot,
      });
      if (savepointRewind && !turnStart?.rewindGapRecorded) {
        await this.createRewindBlockedMarker(
          sessionId,
          repoRoot,
          'File rewind gap: turn-start baseline unavailable',
          '[git-snapshot] rewind gap marker created',
          turnStart?.metadata ?? {},
        );
      }
      return;
    }

    const metadata = turnStart?.metadata ?? await this.resolveTurnStartMetadata(sessionId);

    if (turnStart?.overlappedWithPeer) {
      this.deps.logger.warn('[git-snapshot] concurrent session turn on the same repo', {
        sessionId,
        repoRoot,
      });
      if (savepointRewind) {
        await this.createRewindBlockedMarker(
          sessionId,
          repoRoot,
          'File rewind gap: concurrent session activity in the same repository',
          '[git-snapshot] rewind gap marker created',
          metadata,
        );
      }
      return;
    }

    let result: ShadowSavepointResult;
    try {
      result = await operationWait(this.deps.createShadowSavepoint(repoRoot, {
        sessionId,
        captureBudget: AUTO_CAPTURE_BUDGET,
        label: deterministicLabel,
        meta: {
          kind: 'after-edit',
          baselineCommit: baseline,
          ...(metadata.anchor ? { anchor: metadata.anchor } : {}),
          ...(metadata.attemptId ? { attemptId: metadata.attemptId } : {}),
        },
        skipIfTreeEquals: baseline,
        recordUnchanged: true,
        baselineSkippedFingerprints: turnStart?.turnStartSkippedFingerprints ?? [],
      }));
      this.clearTimeoutBackoff(repoRoot);
    } catch (err) {
      if (isSnapshotTimeoutError(err)) {
        this.recordTimeoutBackoff(repoRoot, sessionId);
      }
      this.deps.logger.warn('[git-snapshot] after-edit savepoint failed', {
        sessionId,
        repoRoot,
        error: err instanceof Error ? err.message : String(err),
      });
      if (savepointRewind) {
        await this.createRewindBlockedMarker(
          sessionId,
          repoRoot,
          'File rewind gap: after-edit savepoint failed',
          '[git-snapshot] rewind gap marker created',
          metadata,
        );
      }
      return;
    }

    if (result.commit) {
      this.deps.logger.info('[git-snapshot] after-edit savepoint created', {
        sessionId,
        repoRoot,
        commit: result.commit.slice(0, 8),
      });
    } else {
      this.deps.logger.debug('[git-snapshot] worktree unchanged since turn start, skip', {
        sessionId,
        repoRoot,
      });
    }

    if (savepointRewind) {
      const baseline = new Map(
        (turnStart?.turnStartSkippedFingerprints ?? []).map((fp) => [fp.path, fp]),
      );
      const after = new Map(result.skippedFingerprints.map((fp) => [fp.path, fp]));
      const changedSkips: string[] = [];
      for (const [skippedPath, fp] of after) {
        const base = baseline.get(skippedPath);
        if (
          !base ||
          base.sizeBytes !== fp.sizeBytes ||
          base.mtimeMs !== fp.mtimeMs ||
          base.ctimeMs !== fp.ctimeMs ||
          base.ino !== fp.ino
        ) {
          changedSkips.push(skippedPath);
        }
      }
      for (const skippedPath of baseline.keys()) {
        if (!after.has(skippedPath)) changedSkips.push(skippedPath);
      }
      if (changedSkips.length > 0) {
        this.deps.logger.warn('[git-snapshot] turn changes partially filtered', {
          sessionId,
          repoRoot,
          skipped: changedSkips.slice(0, 5),
        });
        await this.createRewindBlockedMarker(
          sessionId,
          repoRoot,
          'File rewind gap: turn changes were partially filtered',
          '[git-snapshot] rewind gap marker created',
          metadata,
        );
      }
    }
  }

  private async createTurnStartSavepoint(
    sessionId: string,
    repoRoot: string,
    metadata: TurnStartMetadata,
  ): Promise<{ commit: string | undefined; skippedFingerprints: SkippedFileFingerprint[] }> {
    operationCheckpoint();
    const result = await operationWait(this.deps.createShadowSavepoint(repoRoot, {
      sessionId,
      captureBudget: AUTO_CAPTURE_BUDGET,
      label: '本轮开始时的工作区基线',
      meta: {
        kind: 'turn-start',
        ...(metadata.anchor ? { anchor: metadata.anchor } : {}),
        ...(metadata.attemptId ? { attemptId: metadata.attemptId } : {}),
      },
    }));

    if (result.commit) {
      this.deps.logger.info('[git-snapshot] turn-start baseline created', {
        sessionId,
        repoRoot,
        commit: result.commit.slice(0, 8),
        ...(metadata.anchor ? { anchor: metadata.anchor } : {}),
      });
      return { commit: result.commit, skippedFingerprints: result.skippedFingerprints };
    }

    this.deps.logger.warn('[git-snapshot] turn-start baseline missing commit', {
      sessionId,
      repoRoot,
    });
    return { commit: undefined, skippedFingerprints: result.skippedFingerprints };
  }

  private async resolveTurnStartMetadata(sessionId: string): Promise<TurnStartMetadata> {
    const anchor = await this.resolveOptional(sessionId, 'resolveAnchor', this.deps.resolveAnchor);
    return anchor ? { anchor } : {};
  }

  private async resolveOptional<T>(
    sessionId: string,
    name: string,
    fn: ((sessionId: string) => Promise<T | undefined>) | undefined,
  ): Promise<T | undefined> {
    if (!fn) return undefined;
    try {
      operationCheckpoint();
      return await operationWait(fn(sessionId));
    } catch (err) {
      this.deps.logger.debug('[git-snapshot] optional metadata unavailable, continuing', {
        sessionId,
        name,
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  private async createRewindBlockedMarker(
    sessionId: string,
    repoRoot: string,
    label: string,
    logMessage: string,
    metadata: TurnStartMetadata,
  ): Promise<boolean> {
    operationCheckpoint();
    const deadlineAtMs = currentOperationBudget()?.deadlineAtMs;
    const commit = await operationWait(this.deps.createShadowMarker(repoRoot, {
      sessionId,
      label,
      meta: {
        kind: 'rewind-blocked',
        ...(metadata.anchor ? { anchor: metadata.anchor } : {}),
      },
      ...(deadlineAtMs !== undefined ? { deadlineAtMs } : {}),
    }));
    if (!commit) {
      return false;
    }
    this.deps.logger.info(logMessage, {
      sessionId,
      repoRoot,
      commit: commit.slice(0, 8),
      ...(metadata.anchor ? { anchor: metadata.anchor } : {}),
    });
    return true;
  }

  private pushTurnStartRecord(sessionId: string, record: TurnStartRecord): void {
    const queue = this.turnStartQueues.get(sessionId);
    if (queue) {
      queue.push(record);
    } else {
      this.turnStartQueues.set(sessionId, [record]);
    }
  }

  private async runOperation(
    sessionId: string,
    operation: OperationBudget,
    task: () => Promise<void>,
    signal?: AbortSignal,
    mustReject?: () => boolean,
    rejectMeta?: () => Record<string, unknown>,
  ): Promise<void> {
    const active = this.operations.get(sessionId) ?? new Set<OperationBudget>();
    active.add(operation);
    this.operations.set(sessionId, active);
    try {
      await operation.run(task, signal);
    } catch (error) {
      if (mustReject?.()) {
        this.deps.logger.warn('[git-snapshot] dispatch intent unavailable; send not authorized', {
          sessionId,
          ...(rejectMeta?.() ?? {}),
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
      this.deps.logger.warn('[git-snapshot] snapshot unavailable; continuing without file rewind coverage', {
        sessionId, error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      active.delete(operation);
      if (active.size === 0 && this.operations.get(sessionId) === active) this.operations.delete(sessionId);
    }
  }

  private shiftTurnStartRecord(sessionId: string): TurnStartRecord | undefined {
    const queue = this.turnStartQueues.get(sessionId);
    const record = queue?.shift();
    record?.cancelPendingWsl?.();
    if (queue && queue.length === 0) {
      this.turnStartQueues.delete(sessionId);
    }
    if (record?.repoRoot) {
      this.unregisterActiveTurn(record.repoRoot, record);
    }
    return record;
  }

  private registerActiveTurn(repoRoot: string, record: TurnStartRecord): void {
    const peers = this.activeTurnRecordsByRepo.get(repoRoot);
    if (!peers) {
      this.activeTurnRecordsByRepo.set(repoRoot, new Set([record]));
      return;
    }
    const foreignPeers = [...peers].filter(
      (peer) => peer.ownerSessionId !== record.ownerSessionId,
    );
    if (foreignPeers.length > 0) {
      record.overlappedWithPeer = true;
      for (const peer of foreignPeers) {
        peer.overlappedWithPeer = true;
      }
    }
    peers.add(record);
  }

  private unregisterActiveTurn(repoRoot: string, record: TurnStartRecord): void {
    const peers = this.activeTurnRecordsByRepo.get(repoRoot);
    if (!peers) return;
    peers.delete(record);
    if (peers.size === 0) {
      this.activeTurnRecordsByRepo.delete(repoRoot);
    }
  }

  private getActiveTimeoutBackoff(repoRoot: string): RepoTimeoutBackoff | null {
    const entry = this.repoTimeoutBackoff.get(normalizeRepoBackoffKey(repoRoot));
    if (!entry) return null;
    return Date.now() < entry.untilMs ? entry : null;
  }

  private recordTimeoutBackoff(repoRoot: string, sessionId: string): void {
    const key = normalizeRepoBackoffKey(repoRoot);
    const prev = this.repoTimeoutBackoff.get(key);
    const consecutiveTimeouts = (prev?.consecutiveTimeouts ?? 0) + 1;
    const backoffMs = Math.min(
      TIMEOUT_BACKOFF_MAX_MS,
      TIMEOUT_BACKOFF_BASE_MS * 2 ** Math.min(consecutiveTimeouts - 1, 10),
    );
    if (prev) this.repoTimeoutBackoff.delete(key);
    while (this.repoTimeoutBackoff.size >= MAX_TIMEOUT_BACKOFF_REPOS) {
      const oldestKey = this.repoTimeoutBackoff.keys().next().value;
      if (oldestKey === undefined) break;
      this.repoTimeoutBackoff.delete(oldestKey);
    }
    this.repoTimeoutBackoff.set(key, {
      consecutiveTimeouts,
      untilMs: Date.now() + backoffMs,
    });
    this.deps.logger.warn('[git-snapshot] snapshot timed out; entering repo timeout backoff', {
      sessionId,
      repoRoot,
      consecutiveTimeouts,
      backoffMs,
    });
  }

  private clearTimeoutBackoff(repoRoot: string): void {
    this.repoTimeoutBackoff.delete(normalizeRepoBackoffKey(repoRoot));
  }
}
