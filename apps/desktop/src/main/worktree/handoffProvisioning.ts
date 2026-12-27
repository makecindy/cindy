import fs from 'node:fs';
import path from 'node:path';

import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';

import { createLogger } from '../logger.js';
import { redactLocalPathText } from '../maker-ipc/coldPiRehydrationFailure.js';
import { describeErrorChain } from '../utils/errorChain.js';
import type { PrepareHandoffWorktreeResult } from '../maker-ipc/handoffWorktree.js';
import type { WorktreeMeta } from './types.js';
import {
  WORKTREE_PROVISIONING_LOCK_ID,
  type WorktreeProvisioningFailureInput,
  type WorktreeProvisioningProgress,
  type WorktreeProvisioningSnapshot,
  type WorktreeProvisioningStage,
} from '../../shared/worktreeProvisioning.js';

export { WORKTREE_PROVISIONING_LOCK_ID };

const log = createLogger('worktree-provisioning');

const FILE_NAME = 'worktree-provisioning.json';
const FOREIGN_ENTRY_TTL_MS = 7 * 24 * 60 * 60_000;
const ERROR_MAX_CHARS = 300;
export const DEFAULT_FAST_WAIT_MS = 3_000;

export const INTERRUPTED_PROVISIONING_MESSAGE =
  '应用重启导致 worktree 创建中断，请重试创建或删除该任务。';
const CORRUPT_RECORD_MESSAGE = '该任务的 worktree 创建记录已损坏，无法重试，请选择在原项目里运行。';

export interface PersistedProvisioningEntry {
  sessionId: string;
  baseRepo: string;
  workingDir: string;
  dispatcherSessionId?: string;
  sourceRef?: string;
  onDemand?: true;
  agentKind?: string;
  sparseProfile?: string;
  name?: string;
  status: 'provisioning' | 'failed';
  stage?: WorktreeProvisioningStage;
  startedAt: number;
  error?: string;
  interruptedOnRestart?: boolean;
  ownerScopeKey?: string;
}

export interface HandoffProvisioningPorts {
  getUserDataDir: () => string | null;
  getOwnerScopeKey: () => string | null;
  captureOwnerToken: () => object | null;
  isOwnerTokenCurrent: (token: object | null) => boolean;
  readSessionLifecycle: (
    sessionId: string,
  ) => Promise<{
    state: 'active' | 'terminal' | 'missing';
    boundWorktreePath?: string | null;
    localProjectDir?: string | null;
  }>;
  getRegisteredWorktree?: (sessionId: string) => WorktreeMeta | null;
  canReplaceRegisteredWorktree?: (meta: WorktreeMeta) => Promise<boolean>;
  bindWorktreeToSession: (sessionId: string, meta: WorktreeMeta, assertCurrent?: () => void) => Promise<void>;
  updateQueuedWorkingDir?: (sessionId: string, worktreePath: string) => void;
  setProvisioningLock: (sessionId: string, locked: boolean) => void;
  createWorktree: (input: {
    sessionId: string;
    baseRepo: string;
    workingDir: string;
    dispatcherSessionId?: string;
    sourceRef?: string;
    onDemand?: true;
    agentKind?: string;
    sparseProfile?: string;
    signal: AbortSignal;
    assertWriteAllowed?: () => void;
    onStageChange: (stage: WorktreeProvisioningStage) => void;
    onProgress?: (progress: WorktreeProvisioningProgress) => void;
    onNameSelected: (name: string) => void;
  }) => Promise<PrepareHandoffWorktreeResult>;
  discardOrphanWorktree: (sessionId: string, worktreePath: string, assertCurrent?: () => void) => Promise<void>;
  isQueueBusy: (baseRepo: string) => Promise<boolean>;
  onChanged?: (sessionId: string, snapshot: WorktreeProvisioningSnapshot | null) => void;
  onWorktreeBound?: (sessionId: string, meta: WorktreeMeta) => void;
  requiresAdmissionLease?: boolean;
  fastWaitMs?: number;
  now?: () => number;
}

export type BeginProvisioningOutcome =
  | { state: 'ready'; meta: WorktreeMeta; staleBaseReason?: string }
  | { state: 'failed'; message: string; cancelled?: true }
  | { state: 'provisioning'; snapshot: WorktreeProvisioningSnapshot };

export type RetryProvisioningResult =
  | { ok: true; snapshot?: WorktreeProvisioningSnapshot }
  | { ok: false; errorCode: 'NOT_FOUND' | 'PRECONDITION_FAILED' | 'INTERNAL'; message: string };

interface ActiveAttempt {
  controller: AbortController;
  ownerToken: object | null;
  handedOffToBackground: boolean;
  cancelled: boolean;
  orphanDiscarded?: boolean;
  yieldedToOtherOwner?: boolean;
  bound?: boolean;
  assertCurrent?: () => void;
  progress?: WorktreeProvisioningProgress;
  lastProgressEmitAt?: number;
  fastOutcome?: PrepareHandoffWorktreeResult;
  promise: Promise<void>;
}

function optionalAdmission(check?: () => void): [] | [() => void] {
  return check ? [check] : [];
}

function normalizeRepoPath(repoPath: string): string {
  const resolved = path.resolve(repoPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function getRegisteredWorktreeRejection(
  meta: WorktreeMeta | null | undefined,
  expectedBaseRepo?: string,
  expectedOwnerScope?: string | null,
): string | null {
  if (!meta || !meta.path || meta.backgroundCheckoutPending || meta.quarantinePath) {
    return '该任务的 worktree 尚未完成检出或正待清理，无法自动复用。';
  }
  if (
    expectedBaseRepo &&
    (!meta.baseRepo || normalizeRepoPath(meta.baseRepo) !== normalizeRepoPath(expectedBaseRepo))
  ) {
    return '该任务的已登记 worktree 与当前项目不匹配，无法自动复用。';
  }
  if (
    expectedOwnerScope &&
    meta.ownerStamp &&
    meta.ownerStamp.dataOwnerId !== expectedOwnerScope
  ) {
    return '该任务的已登记 worktree 不属于当前账号，无法自动复用。';
  }
  return null;
}

function isUsableRegisteredWorktree(
  meta: WorktreeMeta | null | undefined,
  expectedBaseRepo?: string,
  expectedOwnerScope?: string | null,
): meta is WorktreeMeta {
  return getRegisteredWorktreeRejection(meta, expectedBaseRepo, expectedOwnerScope) === null;
}

function isSameProgress(
  a: WorktreeProvisioningProgress | undefined,
  b: WorktreeProvisioningProgress | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.phase === b.phase &&
    a.percent === b.percent &&
    a.filesDone === b.filesDone &&
    a.filesTotal === b.filesTotal &&
    a.bytesText === b.bytesText
  );
}

function sanitizeProvisioningError(raw: string): string {
  const cleaned = redactLocalPathText(redactSensitiveText(raw)).replace(/\s+/gu, ' ').trim();
  if (!cleaned) return 'Worktree creation failed';
  const chars = Array.from(cleaned);
  return chars.length <= ERROR_MAX_CHARS
    ? cleaned
    : `${chars.slice(0, ERROR_MAX_CHARS - 1).join('')}…`;
}

function toSnapshot(
  entry: PersistedProvisioningEntry,
  isLiveInProcess = true,
  progress?: WorktreeProvisioningProgress,
): WorktreeProvisioningSnapshot {
  const effectiveStatus =
    entry.status === 'provisioning' && !isLiveInProcess ? 'failed' : entry.status;
  const interrupted =
    entry.interruptedOnRestart || (entry.status === 'provisioning' && !isLiveInProcess);
  const error =
    effectiveStatus === 'failed'
      ? entry.error ?? (interrupted ? INTERRUPTED_PROVISIONING_MESSAGE : 'Worktree creation failed')
      : undefined;
  return {
    sessionId: entry.sessionId,
    status: effectiveStatus,
    ...(effectiveStatus === 'provisioning' && entry.stage ? { stage: entry.stage } : {}),
    ...(entry.name ? { name: entry.name } : {}),
    startedAt: entry.startedAt,
    ...(effectiveStatus === 'provisioning' && progress ? { progress } : {}),
    ...(error ? { error } : {}),
    ...(interrupted ? { interruptedOnRestart: true } : {}),
  };
}

function isEntryOwnedByCurrent(
  entry: PersistedProvisioningEntry,
  currentOwnerScope: string | null,
): boolean {
  if (!currentOwnerScope || !entry.ownerScopeKey) return false;
  return entry.ownerScopeKey === currentOwnerScope;
}

export function createHandoffProvisioningService(ports: HandoffProvisioningPorts) {
  const now = () => ports.now?.() ?? Date.now();
  const trackAdmissionFence = ports.requiresAdmissionLease !== false;
  const entries = new Map<string, PersistedProvisioningEntry>();
  const activeAttempts = new Map<string, ActiveAttempt>();
  const foreignEntries = new Map<string, PersistedProvisioningEntry>();
  const listeners = new Set<(sessionId: string, snapshot: WorktreeProvisioningSnapshot | null) => void>();
  let loadedFromDisk = false;
  let restoredQueueHold = false;
  let lastCorruptArchiveAt = 0;
  let archiveCorruptFileOnWrite = false;
  let recordReadFailed = false;
  const reconciledOwners = new WeakSet<object>();
  const reconcilingOwners = new WeakMap<object, Promise<void>>();
  const needsAdmission = new WeakSet<PersistedProvisioningEntry>();

  function filePath(): string | null {
    const dir = ports.getUserDataDir();
    return dir ? path.join(dir, FILE_NAME) : null;
  }

  function safeProvisioningErrorCode(error: unknown): string {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : 'UNKNOWN';
  }

  function ensureLoadedFromDisk(): void {
    if (loadedFromDisk) return;
    loadedFromDisk = true;
    const file = filePath();
    if (!file) {
      restoredQueueHold = true;
      return;
    }
    try {
      const prefix = FILE_NAME + '.corrupt-';
      for (const name of fs.readdirSync(path.dirname(file))) {
        if (!name.startsWith(prefix)) continue;
        const match = /^(\d+)-\d+(?:-\d+)?$/.exec(name.slice(prefix.length));
        if (match) lastCorruptArchiveAt = Math.max(lastCorruptArchiveAt, Number(match[1]));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        restoredQueueHold = true;
        log.warn('worktree provisioning state file archive scan failed', {
          stage: 'archive-scan',
          code: safeProvisioningErrorCode(error),
        });
      }
    }
    let contents: string;
    try {
      contents = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      restoredQueueHold = true;
      recordReadFailed = true;
      log.warn('worktree provisioning state file unreadable', { code: (error as NodeJS.ErrnoException).code });
      return;
    }
    let parsed: { version?: unknown; entries?: unknown };
    try {
      parsed = JSON.parse(contents);
      if (!parsed || typeof parsed !== 'object' || (parsed.version !== undefined && parsed.version !== 1) || !Array.isArray(parsed.entries)) {
        throw new Error('Invalid worktree provisioning state');
      }
    } catch {
      restoredQueueHold = true;
      archiveCorruptFileOnWrite = true;
      log.warn('worktree provisioning state file invalid', {});
      return;
    }
    const ownerScope = ports.getOwnerScopeKey();
    const seenEntryOwners = new Map<string, string | null>();
    for (const raw of parsed.entries as unknown[]) {
      const item = raw && typeof raw === 'object' && !Array.isArray(raw)
        ? raw as Partial<PersistedProvisioningEntry>
        : null;
      const sessionId = item && typeof item.sessionId === 'string' && item.sessionId ? item.sessionId : null;
      if (!sessionId) {
        restoredQueueHold = true;
        archiveCorruptFileOnWrite = true;
        log.warn('worktree provisioning state entry unrecognized', {});
        continue;
      }
      const validOwner = typeof item?.ownerScopeKey === 'string' && item.ownerScopeKey ? item.ownerScopeKey : null;
      const duplicate = seenEntryOwners.has(sessionId);
      const previousOwner = seenEntryOwners.get(sessionId) ?? null;
      if (!duplicate) seenEntryOwners.set(sessionId, validOwner);
      const crossOwnerDuplicate = duplicate && (previousOwner === null || validOwner === null || previousOwner !== validOwner);
      if (crossOwnerDuplicate) { restoredQueueHold = true; archiveCorruptFileOnWrite = true; }
      if (duplicate) log.warn('worktree provisioning state entry duplicated', { sessionId });
      const normalizedCorrupt = Boolean(item && item.error === CORRUPT_RECORD_MESSAGE && item.baseRepo === '' && item.workingDir === '');
      const valid = Boolean(item &&
        typeof item.baseRepo === 'string' && item.baseRepo &&
        typeof item.workingDir === 'string' && item.workingDir &&
        (item.status === 'provisioning' || item.status === 'failed') &&
        typeof item.startedAt === 'number' &&
        validOwner);
      if (duplicate || normalizedCorrupt || !valid) {
        foreignEntries.set(sessionId, {
          sessionId,
          baseRepo: '',
          workingDir: '',
          status: 'failed',
          startedAt: typeof item?.startedAt === 'number' ? item.startedAt : 0,
          error: CORRUPT_RECORD_MESSAGE,
          ownerScopeKey: (crossOwnerDuplicate ? ownerScope ?? validOwner ?? previousOwner : validOwner ?? previousOwner ?? ownerScope) ?? '',
        });
        if (duplicate || !normalizedCorrupt) archiveCorruptFileOnWrite = true;
        continue;
      }
      const entry: PersistedProvisioningEntry = {
        sessionId,
        baseRepo: item!.baseRepo!,
        workingDir: item!.workingDir!,
        ...(typeof item!.dispatcherSessionId === 'string'
          ? { dispatcherSessionId: item!.dispatcherSessionId }
          : {}),
        ...(typeof item!.sourceRef === 'string' ? { sourceRef: item!.sourceRef } : {}),
        ...(item!.onDemand === true && typeof item!.agentKind === 'string' ? { onDemand: true as const, agentKind: item!.agentKind } : {}),
        ...(typeof item!.sparseProfile === 'string' ? { sparseProfile: item!.sparseProfile } : {}),
        ...(typeof item!.name === 'string' ? { name: item!.name } : {}),
        status: item!.status!,
        ...(item!.stage === 'queued' || item!.stage === 'creating' ? { stage: item!.stage } : {}),
        startedAt: item!.startedAt!,
        ...(typeof item!.error === 'string' ? { error: item!.error } : {}),
        ...(item!.interruptedOnRestart === true ? { interruptedOnRestart: true } : {}),
        ...(typeof item!.ownerScopeKey === 'string' ? { ownerScopeKey: item!.ownerScopeKey } : {}),
      };
      foreignEntries.set(entry.sessionId, entry);
    }
  }

  function redactArchiveFailureError(error: unknown, file: string, backup: string): string {
    let summary = describeErrorChain(error);
    const knownPaths: Array<[string, string]> = [
      [backup, '<provisioning-backup>'],
      [file, '<provisioning-file>'],
      [path.dirname(file), '<provisioning-directory>'],
    ].flatMap(([value, placeholder]) => {
      const variants = new Set([value, value.split('\\').join('/'), value.split('/').join('\\')]);
      return [...variants].filter((variant) => variant.length > 1).map((variant) => [variant, placeholder] as [string, string]);
    }).sort((a, b) => b[0].length - a[0].length);
    for (const [value, placeholder] of knownPaths) {
      summary = summary.split(value).join(placeholder);
    }
    return redactLocalPathText(redactSensitiveText(summary));
  }

  function archiveCorruptFile(file: string): boolean {
    const stamp = now();
    const stem = `${file}.corrupt-${restoredQueueHold ? '' : 'entry-'}${stamp}-${process.pid}`;
    let backup = stem;
    for (let i = 1; fs.existsSync(backup); i += 1) backup = `${stem}-${i}`;
    try {
      fs.renameSync(file, backup);
      if (restoredQueueHold) lastCorruptArchiveAt = Math.max(lastCorruptArchiveAt, stamp);
      log.warn('worktree provisioning state file archived', { backup });
      archiveCorruptFileOnWrite = false;
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        archiveCorruptFileOnWrite = false;
        return true;
      }
      log.warn('worktree provisioning state file archive failed', {
        stage: 'archive-rename',
        error: redactArchiveFailureError(error, file, backup),
      });
      return false;
    }
  }

  function persistToDisk(): void {
    const file = filePath();
    if (!file || recordReadFailed) return;
    if (archiveCorruptFileOnWrite && !archiveCorruptFile(file)) return;
    const merged = new Map<string, PersistedProvisioningEntry>();
    for (const [id, entry] of foreignEntries) merged.set(id, entry);
    for (const [id, entry] of entries) merged.set(id, entry);
    const list = [...merged.values()];
    try {
      if (list.length === 0) {
        fs.rmSync(file, { force: true });
        return;
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries: list }));
      fs.renameSync(tmp, file);
    } catch (error) {
      log.warn('worktree provisioning state file write failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function emitChange(sessionId: string, snapshot: WorktreeProvisioningSnapshot | null): void {
    ports.onChanged?.(sessionId, snapshot);
    for (const listener of listeners) {
      try {
        listener(sessionId, snapshot);
      } catch {
      }
    }
  }

  function readOwnedEntry(sessionId: string): PersistedProvisioningEntry | null {
    ensureLoadedFromDisk();
    const ownerScope = ports.getOwnerScopeKey();
    const entry = entries.get(sessionId);
    if (entry && isEntryOwnedByCurrent(entry, ownerScope)) return entry;
    const diskEntry = foreignEntries.get(sessionId);
    if (diskEntry && isEntryOwnedByCurrent(diskEntry, ownerScope)) return diskEntry;
    return null;
  }

  async function settleBackgroundAttempt(
    sessionId: string,
    attempt: ActiveAttempt,
    result: PrepareHandoffWorktreeResult,
  ): Promise<void> {
    attempt.assertCurrent?.();
    const currentAttempt = activeAttempts.get(sessionId);
    if (currentAttempt !== attempt || attempt.cancelled || !ports.isOwnerTokenCurrent(attempt.ownerToken)) {
      if (currentAttempt === attempt && !attempt.cancelled) yieldActiveAttempts();
      if (result.ok && attempt.cancelled && !attempt.yieldedToOtherOwner && !currentAttempt) {
        await ports.discardOrphanWorktree(sessionId, result.meta.path, ...optionalAdmission(attempt.assertCurrent)).catch(() => undefined);
      }
      return;
    }

    if (result.ok) {
      let lifecycle: Awaited<ReturnType<HandoffProvisioningPorts['readSessionLifecycle']>>;
      try {
        lifecycle = await ports.readSessionLifecycle(sessionId);
      } catch (err) {
        attempt.assertCurrent?.();
        log.warn('worktree provisioning lifecycle check failed', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
        if (activeAttempts.get(sessionId) === attempt && ports.isOwnerTokenCurrent(attempt.ownerToken)) {
          activeAttempts.delete(sessionId);
          const entry = entries.get(sessionId);
          if (entry) {
            entry.status = 'failed';
            delete entry.stage;
            entry.error = sanitizeProvisioningError(err instanceof Error ? err.message : String(err));
            persistToDisk();
            emitChange(sessionId, toSnapshot(entry));
          }
        } else if (activeAttempts.get(sessionId) === attempt) {
          yieldActiveAttempts();
        }
        return;
      }

      attempt.assertCurrent?.();
      if (
        activeAttempts.get(sessionId) !== attempt ||
        attempt.cancelled ||
        !ports.isOwnerTokenCurrent(attempt.ownerToken)
      ) {
        if (activeAttempts.get(sessionId) === attempt && !attempt.cancelled) yieldActiveAttempts();
        if (attempt.cancelled && !attempt.yieldedToOtherOwner && !activeAttempts.has(sessionId)) {
          await ports.discardOrphanWorktree(sessionId, result.meta.path, ...optionalAdmission(attempt.assertCurrent)).catch(() => undefined);
        }
        return;
      }

      if (lifecycle.state !== 'active') {
        await ports.discardOrphanWorktree(sessionId, result.meta.path, ...optionalAdmission(attempt.assertCurrent)).catch(() => undefined);
        attempt.assertCurrent?.();
        activeAttempts.delete(sessionId);
        entries.delete(sessionId);
        foreignEntries.delete(sessionId);
        persistToDisk();
        ports.setProvisioningLock(sessionId, false);
        emitChange(sessionId, null);
        return;
      }

      try {
        await ports.bindWorktreeToSession(sessionId, result.meta, ...optionalAdmission(attempt.assertCurrent));
      } catch (err) {
        attempt.assertCurrent?.();
        log.warn('worktree provisioning DB bind failed', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
        const entry = entries.get(sessionId);
        if (entry && activeAttempts.get(sessionId) === attempt && !attempt.cancelled) {
          activeAttempts.delete(sessionId);
          entry.status = 'failed';
          delete entry.stage;
          entry.error = sanitizeProvisioningError(
            err instanceof Error ? err.message : String(err),
          );
          persistToDisk();
          emitChange(sessionId, toSnapshot(entry));
        }
        return;
      }

      attempt.assertCurrent?.();
      if (
        activeAttempts.get(sessionId) !== attempt ||
        attempt.cancelled ||
        !ports.isOwnerTokenCurrent(attempt.ownerToken)
      ) {
        if (activeAttempts.get(sessionId) === attempt && !attempt.cancelled) yieldActiveAttempts();
        return;
      }

      ports.updateQueuedWorkingDir?.(sessionId, result.meta.path);
      activeAttempts.delete(sessionId);
      entries.delete(sessionId);
      foreignEntries.delete(sessionId);
      persistToDisk();
      attempt.bound = true;
      ports.onWorktreeBound?.(sessionId, result.meta);
      emitChange(sessionId, null);
      ports.setProvisioningLock(sessionId, false);
      return;
    }

    const entry = entries.get(sessionId);
    activeAttempts.delete(sessionId);
    if (!entry) return;
    entry.status = 'failed';
    delete entry.stage;
    entry.error = sanitizeProvisioningError(result.message);
    delete entry.interruptedOnRestart;
    persistToDisk();
    emitChange(sessionId, toSnapshot(entry));
  }

  function launchAttempt(
    entry: PersistedProvisioningEntry,
    handedOffInitially: boolean,
    assertCurrent?: () => void,
    swallowGuardRejection = false,
  ): ActiveAttempt {
    const controller = new AbortController();
    const ownerToken = ports.captureOwnerToken();
    const attempt: ActiveAttempt = {
      controller,
      ownerToken,
      handedOffToBackground: handedOffInitially,
      assertCurrent,
      cancelled: false,
      promise: Promise.resolve(),
    };
    activeAttempts.set(entry.sessionId, attempt);

    attempt.promise = (async () => {
      let result: PrepareHandoffWorktreeResult;
      try {
        result = await ports.createWorktree({
          sessionId: entry.sessionId,
          baseRepo: entry.baseRepo,
          workingDir: entry.workingDir,
          dispatcherSessionId: entry.dispatcherSessionId,
          sourceRef: entry.sourceRef,
          ...(entry.onDemand ? { onDemand: true, agentKind: entry.agentKind } : {}),
          ...(entry.sparseProfile ? { sparseProfile: entry.sparseProfile } : {}),
          signal: controller.signal,
          ...(assertCurrent ? { assertWriteAllowed: assertCurrent } : {}),
          onStageChange: (stage) => {
            if (activeAttempts.get(entry.sessionId) !== attempt || attempt.cancelled) return;
            if (entry.stage === stage) return;
            entry.stage = stage;
            if (attempt.handedOffToBackground) {
              emitChange(entry.sessionId, toSnapshot(entry, true, attempt.progress));
            }
          },
          onProgress: (progress) => {
            if (activeAttempts.get(entry.sessionId) !== attempt || attempt.cancelled) return;
            const prev = attempt.progress;
            if (isSameProgress(prev, progress)) return;
            const phaseChanged = prev?.phase !== progress.phase;
            attempt.progress = progress;
            if (attempt.handedOffToBackground) {
              const t = now();
              if (
                attempt.lastProgressEmitAt === undefined ||
                phaseChanged ||
                progress.percent === 100 ||
                t - attempt.lastProgressEmitAt >= 1_000
              ) {
                attempt.lastProgressEmitAt = t;
                emitChange(entry.sessionId, toSnapshot(entry, true, attempt.progress));
              }
            }
          },
          onNameSelected: (name) => {
            if (activeAttempts.get(entry.sessionId) !== attempt || attempt.cancelled) return;
            assertCurrent?.();
            if (entry.name === name) return;
            entry.name = name;
            persistToDisk();
            if (attempt.handedOffToBackground) {
              emitChange(entry.sessionId, toSnapshot(entry, true, attempt.progress));
            }
          },
        });
      } catch (err) {
        result = {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        };
      }

      if (!attempt.handedOffToBackground) {
        attempt.fastOutcome = result;
        if (attempt.cancelled && result.ok && !attempt.yieldedToOtherOwner && !attempt.orphanDiscarded) {
          attempt.orphanDiscarded = true;
          await ports
            .discardOrphanWorktree(
              entry.sessionId,
              result.meta.path,
              ...optionalAdmission(attempt.assertCurrent),
            )
            .catch(() => undefined);
        }
        return;
      }
      try {
        await settleBackgroundAttempt(entry.sessionId, attempt, result);
      } catch (error) {
        if (!swallowGuardRejection) throw error;
        if (activeAttempts.get(entry.sessionId) === attempt) {
          if (!ports.isOwnerTokenCurrent(attempt.ownerToken)) {
            yieldActiveAttempts();
          } else if (attempt.assertCurrent) {
            activeAttempts.delete(entry.sessionId);
            entries.delete(entry.sessionId);
            foreignEntries.set(entry.sessionId, entry);
            if (trackAdmissionFence) needsAdmission.add(entry);
            if (attempt.ownerToken) reconciledOwners.delete(attempt.ownerToken);
          } else {
            activeAttempts.delete(entry.sessionId);
            entry.status = 'failed';
            delete entry.stage;
            entry.error = sanitizeProvisioningError(
              error instanceof Error ? error.message : String(error),
            );
            persistToDisk();
            emitChange(entry.sessionId, toSnapshot(entry));
          }
        }
      }
    })();

    return attempt;
  }

  function yieldActiveAttempts(): void {
    const currentToken = ports.captureOwnerToken();
    if (currentToken) reconciledOwners.delete(currentToken);
    for (const [sessionId, attempt] of activeAttempts) {
      if (attempt.ownerToken) reconciledOwners.delete(attempt.ownerToken);
      const entry = entries.get(sessionId);
      if (entry && attempt.assertCurrent && trackAdmissionFence) needsAdmission.add(entry);
      attempt.cancelled = true;
      attempt.yieldedToOtherOwner = true;
      attempt.controller.abort(new Error('Account owner changed during worktree provisioning'));
      activeAttempts.delete(sessionId);
    }
    for (const [sessionId, entry] of entries) {
      foreignEntries.set(sessionId, entry);
    }
    entries.clear();
  }

  const service = {
    async beginProvisioning(input: {
      sessionId: string;
      baseRepo: string;
      workingDir: string;
      dispatcherSessionId?: string;
      sourceRef?: string;
      onDemand?: true;
      agentKind?: string;
      sparseProfile?: string;
      fastWaitMs?: number;
      assertCurrent?: () => void;
      shouldAbortBeforeLock?: () => boolean;
      callerSignal?: AbortSignal;
      reconcileExistingRegistration?: boolean;
    }): Promise<BeginProvisioningOutcome> {
      ensureLoadedFromDisk();
      input.assertCurrent?.();
      if (input.callerSignal?.aborted) {
        return { state: 'failed', cancelled: true, message: 'Worktree provisioning aborted by caller' };
      }
      const queueBusy = await ports.isQueueBusy(input.baseRepo).catch(() => false);
      input.assertCurrent?.();
      if (input.callerSignal?.aborted) {
        return { state: 'failed', cancelled: true, message: 'Worktree provisioning aborted by caller' };
      }
      if (input.shouldAbortBeforeLock?.()) {
        return { state: 'failed', message: 'Worktree provisioning aborted before lock' };
      }
      if (input.reconcileExistingRegistration) {
        const candidate = ports.getRegisteredWorktree?.(input.sessionId) ?? null;
        if (candidate) {
          const rejection = getRegisteredWorktreeRejection(
            candidate,
            input.baseRepo,
            ports.getOwnerScopeKey(),
          );
          if (rejection) {
            return {
              state: 'failed',
              message: rejection,
            };
          }
          const ownerToken = ports.captureOwnerToken();
          ports.setProvisioningLock(input.sessionId, true);
          let bindError: unknown = null;
          let bindFailed = false;
          let keepBlockedLock = false;
          try {
            try {
              await ports.bindWorktreeToSession(
                input.sessionId,
                candidate,
                ...optionalAdmission(input.assertCurrent),
              );
            } catch (err) {
              input.assertCurrent?.();
              bindError = err;
              bindFailed = true;
              const failedOwnerScopeKey = ports.getOwnerScopeKey();
              if (
                failedOwnerScopeKey &&
                (!ownerToken || ports.isOwnerTokenCurrent(ownerToken)) &&
                !entries.has(input.sessionId)
              ) {
                const failedEntry: PersistedProvisioningEntry = {
                  sessionId: input.sessionId,
                  baseRepo: input.baseRepo,
                  workingDir: input.workingDir,
                  ...(input.dispatcherSessionId ? { dispatcherSessionId: input.dispatcherSessionId } : {}),
                  ...(input.sourceRef ? { sourceRef: input.sourceRef } : {}),
                  ...(candidate.name ? { name: candidate.name } : {}),
                  status: 'failed',
                  startedAt: now(),
                  error: sanitizeProvisioningError(
                    err instanceof Error ? err.message : String(err),
                  ),
                  ownerScopeKey: failedOwnerScopeKey,
                };
                entries.set(input.sessionId, failedEntry);
                foreignEntries.delete(input.sessionId);
                persistToDisk();
                emitChange(input.sessionId, toSnapshot(failedEntry));
                keepBlockedLock = true;
              }
            }
            if (!bindFailed) {
              input.assertCurrent?.();
              ports.updateQueuedWorkingDir?.(input.sessionId, candidate.path);
            }
          } finally {
            if (!keepBlockedLock && (!ownerToken || ports.isOwnerTokenCurrent(ownerToken))) {
              ports.setProvisioningLock(input.sessionId, false);
            }
          }
          if (bindFailed) {
            throw bindError;
          }
          ports.onWorktreeBound?.(input.sessionId, candidate);
          return { state: 'ready', meta: candidate };
        }
      }
      const waitMs = queueBusy ? 0 : Math.max(0, input.fastWaitMs ?? ports.fastWaitMs ?? DEFAULT_FAST_WAIT_MS);
      const ownerScopeKey = ports.getOwnerScopeKey();
      if (!ownerScopeKey) {
        return { state: 'failed', message: 'No active data owner for worktree provisioning' };
      }
      const entry: PersistedProvisioningEntry = {
        sessionId: input.sessionId,
        baseRepo: input.baseRepo,
        workingDir: input.workingDir,
        ...(input.dispatcherSessionId ? { dispatcherSessionId: input.dispatcherSessionId } : {}),
        ...(input.sourceRef ? { sourceRef: input.sourceRef } : {}),
        ...(input.onDemand ? { onDemand: true, agentKind: input.agentKind } : {}),
        ...(input.sparseProfile ? { sparseProfile: input.sparseProfile } : {}),
        status: 'provisioning',
        stage: queueBusy ? 'queued' : 'creating',
        startedAt: now(),
        ownerScopeKey,
      };

      entries.set(input.sessionId, entry);
      foreignEntries.delete(input.sessionId);
      persistToDisk();
      ports.setProvisioningLock(input.sessionId, true);

      const attempt = launchAttempt(entry, false, input.assertCurrent, true);
      const callerSignal = input.callerSignal;

      if (waitMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let onCallerAbort: (() => void) | undefined;
        try {
          const racers: Array<Promise<void>> = [
            attempt.promise,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, waitMs);
              timer.unref?.();
            }),
          ];
          if (callerSignal) {
            racers.push(
              new Promise<void>((resolve) => {
                if (callerSignal.aborted) {
                  resolve();
                  return;
                }
                onCallerAbort = () => resolve();
                callerSignal.addEventListener('abort', onCallerAbort, { once: true });
              }),
            );
          }
          await Promise.race(racers);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
          if (callerSignal && onCallerAbort) {
            callerSignal.removeEventListener('abort', onCallerAbort);
          }
        }
      }

      if (callerSignal?.aborted) {
        attempt.cancelled = true;
        if (activeAttempts.get(input.sessionId) === attempt) {
          activeAttempts.delete(input.sessionId);
        }
        attempt.controller.abort(new Error('Worktree provisioning aborted by caller'));
        entries.delete(input.sessionId);
        foreignEntries.delete(input.sessionId);
        persistToDisk();
        ports.setProvisioningLock(input.sessionId, false);
        emitChange(input.sessionId, null);
        if (attempt.fastOutcome?.ok && !attempt.orphanDiscarded) {
          attempt.orphanDiscarded = true;
          await ports
            .discardOrphanWorktree(
              input.sessionId,
              attempt.fastOutcome.meta.path,
              ...optionalAdmission(input.assertCurrent),
            )
            .catch(() => undefined);
        }
        return { state: 'failed', cancelled: true, message: 'Worktree provisioning aborted by caller' };
      }

      if (attempt.fastOutcome) {
        const outcome = attempt.fastOutcome;
        try {
          input.assertCurrent?.();
        } catch (error) {
          if (activeAttempts.get(input.sessionId) === attempt) {
            activeAttempts.delete(input.sessionId);
            if (!ports.isOwnerTokenCurrent(attempt.ownerToken)) {
              yieldActiveAttempts();
            } else {
              entries.delete(input.sessionId);
              foreignEntries.set(input.sessionId, entry);
              if (trackAdmissionFence) needsAdmission.add(entry);
              if (attempt.ownerToken) reconciledOwners.delete(attempt.ownerToken);
            }
          }
          throw error;
        }
        if (
          activeAttempts.get(input.sessionId) !== attempt ||
          attempt.cancelled ||
          !ports.isOwnerTokenCurrent(attempt.ownerToken)
        ) {
          if (activeAttempts.get(input.sessionId) === attempt) yieldActiveAttempts();
          if (!entries.has(input.sessionId) && !foreignEntries.has(input.sessionId)) {
            if (outcome.ok && !attempt.yieldedToOtherOwner) {
              await ports.discardOrphanWorktree(input.sessionId, outcome.meta.path, ...optionalAdmission(input.assertCurrent)).catch(() => undefined);
            }
            return { state: 'failed', message: 'Task ended during worktree provisioning' };
          }
          return { state: 'provisioning', snapshot: toSnapshot(entry, false) };
        }
        activeAttempts.delete(input.sessionId);
        entries.delete(input.sessionId);
        foreignEntries.delete(input.sessionId);
        persistToDisk();

        if (!outcome.ok) {
          ports.setProvisioningLock(input.sessionId, false);
          return { state: 'failed', message: outcome.message };
        }

        try {
          await ports.bindWorktreeToSession(input.sessionId, outcome.meta, ...optionalAdmission(input.assertCurrent));
        } catch (err) {
          input.assertCurrent?.();
          await ports.discardOrphanWorktree(input.sessionId, outcome.meta.path, ...optionalAdmission(input.assertCurrent)).catch(() => undefined);
          ports.setProvisioningLock(input.sessionId, false);
          return {
            state: 'failed',
            message: err instanceof Error ? err.message : String(err),
          };
        }
        input.assertCurrent?.();
        ports.updateQueuedWorkingDir?.(input.sessionId, outcome.meta.path);
        ports.setProvisioningLock(input.sessionId, false);
        return {
          state: 'ready',
          meta: outcome.meta,
          ...(outcome.staleBaseReason ? { staleBaseReason: outcome.staleBaseReason } : {}),
        };
      }

      attempt.handedOffToBackground = true;
      const snapshot = toSnapshot(entry, true, attempt.progress);
      emitChange(input.sessionId, snapshot);
      return { state: 'provisioning', snapshot };
    },

    async retryProvisioning(
      sessionId: string,
      assertCurrent?: () => void,
      options?: { waitForCompletion?: boolean },
    ): Promise<RetryProvisioningResult> {
      ensureLoadedFromDisk();
      const revoked = readOwnedEntry(sessionId);
      if (revoked && assertCurrent && needsAdmission.has(revoked) && !activeAttempts.has(sessionId)) {
        const settlingOwner = ports.captureOwnerToken();
        if (!settlingOwner) {
          return { ok: false, errorCode: 'PRECONDITION_FAILED', message: '当前账号尚未就绪。' };
        }
        await service.reconcileForCurrentOwner(assertCurrent);
        assertCurrent();
        if (!ports.isOwnerTokenCurrent(settlingOwner)) {
          return { ok: false, errorCode: 'PRECONDITION_FAILED', message: '账号或任务状态已变化。' };
        }
        const settled = readOwnedEntry(sessionId);
        if (!settled) {
          let after: Awaited<ReturnType<HandoffProvisioningPorts['readSessionLifecycle']>>;
          try {
            after = await ports.readSessionLifecycle(sessionId);
          } catch (error) {
            return { ok: false, errorCode: 'INTERNAL', message: sanitizeProvisioningError(error instanceof Error ? error.message : String(error)) };
          }
          assertCurrent();
          if (!ports.isOwnerTokenCurrent(settlingOwner)) {
            return { ok: false, errorCode: 'PRECONDITION_FAILED', message: '账号或任务状态已变化。' };
          }
          return after.state === 'active'
            ? { ok: true }
            : { ok: false, errorCode: 'PRECONDITION_FAILED', message: '任务已归档或删除，无法重试创建 worktree。' };
        }
        if (needsAdmission.has(settled)) {
          return { ok: false, errorCode: 'PRECONDITION_FAILED', message: '账号或任务状态已变化。' };
        }
      }
      const entry = readOwnedEntry(sessionId);
      if (!entry) {
        return { ok: false, errorCode: 'NOT_FOUND', message: '该任务没有待重试的 worktree 创建记录。' };
      }
      if (entry.error === CORRUPT_RECORD_MESSAGE || !entry.baseRepo || !entry.workingDir) {
        return { ok: false, errorCode: 'PRECONDITION_FAILED', message: CORRUPT_RECORD_MESSAGE };
      }
      if (entry.status !== 'failed' || activeAttempts.has(sessionId)) {
        return {
          ok: false,
          errorCode: 'PRECONDITION_FAILED',
          message: 'worktree 正在创建中，请勿重复重试。',
        };
      }
      const ownerToken = ports.captureOwnerToken();
      if (!ownerToken) {
        return { ok: false, errorCode: 'PRECONDITION_FAILED', message: '当前账号尚未就绪。' };
      }
      assertCurrent?.();
      entry.status = 'provisioning';
      const stillCurrent = () => {
        try { assertCurrent?.(); }
        catch (error) { entry.status = 'failed'; throw error; }
        return ports.isOwnerTokenCurrent(ownerToken) && readOwnedEntry(sessionId) === entry && entry.status === 'provisioning';
      };
      let lifecycle: Awaited<ReturnType<HandoffProvisioningPorts['readSessionLifecycle']>>;
      try {
        lifecycle = await ports.readSessionLifecycle(sessionId);
      } catch (error) {
        if (stillCurrent()) entry.status = 'failed';
        return {
          ok: false,
          errorCode: 'INTERNAL',
          message: sanitizeProvisioningError(error instanceof Error ? error.message : String(error)),
        };
      }
      if (!stillCurrent()) {
        return { ok: false, errorCode: 'PRECONDITION_FAILED', message: '账号或任务状态已变化。' };
      }
      if (lifecycle.state !== 'active') {
        entries.delete(sessionId);
        foreignEntries.delete(sessionId);
        persistToDisk();
        ports.setProvisioningLock(sessionId, false);
        emitChange(sessionId, null);
        return {
          ok: false,
          errorCode: 'PRECONDITION_FAILED',
          message: '任务已归档或删除，无法重试创建 worktree。',
        };
      }

      let registered: WorktreeMeta | null = null;
      try {
        let candidate = ports.getRegisteredWorktree?.(sessionId) ?? null;
        const ownerScope = entry.ownerScopeKey ?? ports.getOwnerScopeKey();
        if (candidate
          && !getRegisteredWorktreeRejection({ ...candidate, backgroundCheckoutPending: undefined }, entry.baseRepo, ownerScope)
          && await ports.canReplaceRegisteredWorktree?.(candidate)) {
          if (!stillCurrent()) {
            return { ok: false, errorCode: 'PRECONDITION_FAILED', message: '账号或任务状态已变化。' };
          }
          candidate = null;
        }
        if (candidate) {
          const rejection = getRegisteredWorktreeRejection(candidate, entry.baseRepo, ownerScope);
          if (rejection) {
            if (stillCurrent()) {
              entry.status = 'failed';
              delete entry.stage;
              entry.error = rejection;
              persistToDisk();
              emitChange(sessionId, toSnapshot(entry));
            }
            return { ok: false, errorCode: 'PRECONDITION_FAILED', message: rejection };
          }
        }
        registered = candidate;
        if (registered) {
          await ports.bindWorktreeToSession(sessionId, registered, ...optionalAdmission(assertCurrent));
          if (!stillCurrent()) {
            return { ok: false, errorCode: 'PRECONDITION_FAILED', message: '账号或任务状态已变化。' };
          }
          ports.updateQueuedWorkingDir?.(sessionId, registered.path);
        }
      } catch (error) {
        const message = sanitizeProvisioningError(error instanceof Error ? error.message : String(error));
        if (stillCurrent()) {
          entry.status = 'failed';
          entry.error = message;
          persistToDisk();
          emitChange(sessionId, toSnapshot(entry));
        }
        return { ok: false, errorCode: 'INTERNAL', message };
      }
      if (registered) {
        entries.delete(sessionId);
        foreignEntries.delete(sessionId);
        persistToDisk();
        ports.onWorktreeBound?.(sessionId, registered);
        emitChange(sessionId, null);
        ports.setProvisioningLock(sessionId, false);
        return { ok: true };
      }

      const queueBusy = await ports.isQueueBusy(entry.baseRepo).catch(() => false);
      if (!stillCurrent()) {
        return { ok: false, errorCode: 'PRECONDITION_FAILED', message: '账号或任务状态已变化。' };
      }
      entry.stage = queueBusy ? 'queued' : 'creating';
      entry.startedAt = now();
      delete entry.error;
      delete entry.interruptedOnRestart;
      entries.set(sessionId, entry);
      foreignEntries.delete(sessionId);
      persistToDisk();
      ports.setProvisioningLock(sessionId, true);

      const waitForCompletion = Boolean(assertCurrent && options?.waitForCompletion !== false);
      const attempt = launchAttempt(entry, true, assertCurrent, !waitForCompletion);
      const snapshot = toSnapshot(entry);
      emitChange(sessionId, snapshot);
      if (waitForCompletion) {
        try { await attempt.promise; }
        catch (error) {
          if (activeAttempts.get(sessionId) === attempt) {
            activeAttempts.delete(sessionId);
            entries.delete(sessionId);
            foreignEntries.set(sessionId, entry);
            if (trackAdmissionFence) needsAdmission.add(entry);
            reconciledOwners.delete(ownerToken);
          }
          throw error;
        }
        if (attempt.bound) return { ok: true };
        if (entry.error) return { ok: false, errorCode: 'INTERNAL', message: entry.error };
        return { ok: false, errorCode: 'PRECONDITION_FAILED', message: '账号或任务状态已变化。' };
      }
      return { ok: true, snapshot };
    },

    async recordFailure(
      input: WorktreeProvisioningFailureInput,
      assertCurrent?: () => void,
    ): Promise<RetryProvisioningResult> {
      const { sessionId } = input;
      const ownerToken = ports.captureOwnerToken();
      const lifecycle = await ports.readSessionLifecycle(sessionId);
      assertCurrent?.();
      const ownerScopeKey = ports.getOwnerScopeKey();
      if (!ownerToken || !ownerScopeKey || !ports.isOwnerTokenCurrent(ownerToken)) {
        return { ok: false, errorCode: 'PRECONDITION_FAILED', message: '账号或任务状态已变化。' };
      }
      const existing = service.getSnapshot(sessionId);
      if (existing) return { ok: true, snapshot: existing };
      if (lifecycle.state !== 'active' || lifecycle.boundWorktreePath || !lifecycle.localProjectDir) {
        return { ok: false, errorCode: 'PRECONDITION_FAILED', message: '该任务不需要重试创建 worktree。' };
      }
      const entry: PersistedProvisioningEntry = {
        sessionId,
        baseRepo: ports.getRegisteredWorktree?.(sessionId)?.baseRepo ?? input.baseRepo,
        workingDir: lifecycle.localProjectDir,
        sourceRef: input.sourceBranch,
        ...(input.onDemand ? { onDemand: true, agentKind: input.agentKind } : {}),
        ...(input.sparseProfile ? { sparseProfile: input.sparseProfile } : {}),
        ...(input.name ? { name: input.name } : {}),
        status: 'failed',
        startedAt: now(),
        error: sanitizeProvisioningError(input.error),
        ownerScopeKey,
      };
      entries.set(sessionId, entry);
      persistToDisk();
      ports.setProvisioningLock(sessionId, true);
      const snapshot = toSnapshot(entry);
      emitChange(sessionId, snapshot);
      return { ok: true, snapshot };
    },

    async dismissFailure(sessionId: string, assertCurrent?: () => void): Promise<RetryProvisioningResult> {
      await service.reconcileForCurrentOwner(assertCurrent).catch(() => undefined);
      assertCurrent?.();
      const entry = readOwnedEntry(sessionId);
      if (!entry) return { ok: true };
      if (entry.status !== 'failed' || activeAttempts.has(sessionId)) {
        return { ok: false, errorCode: 'PRECONDITION_FAILED', message: 'worktree 正在创建中，请等待本次重试结束。' };
      }
      entries.delete(sessionId);
      foreignEntries.delete(sessionId);
      persistToDisk();
      ports.setProvisioningLock(sessionId, false);
      emitChange(sessionId, null);
      return { ok: true };
    },

    cancelProvisioning(sessionId: string): void {
      ensureLoadedFromDisk();
      const attempt = activeAttempts.get(sessionId);
      if (attempt) {
        attempt.cancelled = true;
        activeAttempts.delete(sessionId);
        attempt.controller.abort(new Error('Task ended during worktree provisioning'));
      }
      const hadEntry = entries.delete(sessionId) || foreignEntries.delete(sessionId);
      if (hadEntry) {
        persistToDisk();
      }
      if (attempt || hadEntry) {
        ports.setProvisioningLock(sessionId, false);
        emitChange(sessionId, null);
      }
    },

    async reconcileForCurrentOwner(assertCurrent?: () => void): Promise<void> {
      ensureLoadedFromDisk();
      const ownerToken = ports.captureOwnerToken();
      if (!ownerToken || !ports.isOwnerTokenCurrent(ownerToken)) return;
      while (reconcilingOwners.has(ownerToken)) {
        await reconcilingOwners.get(ownerToken)!.catch(() => undefined);
      }
      const admitsRevoked = () => Boolean(assertCurrent) && [...foreignEntries.values()].some(entry =>
        needsAdmission.has(entry) && isEntryOwnedByCurrent(entry, ports.getOwnerScopeKey()));
      if (!ports.isOwnerTokenCurrent(ownerToken) || (reconciledOwners.has(ownerToken) && !admitsRevoked())) return;
      assertCurrent?.();
      reconciledOwners.add(ownerToken);
      const run = Promise.resolve().then(async () => {
        const isCurrent = () => {
          if (ports.isOwnerTokenCurrent(ownerToken)) {
            assertCurrent?.();
            return true;
          }
          reconciledOwners.delete(ownerToken);
          return false;
        };
        if (!isCurrent()) return;
        if (archiveCorruptFileOnWrite && restoredQueueHold) persistToDisk();
        const ownerScope = ports.getOwnerScopeKey();
        const candidates = [...foreignEntries.values()].filter((entry) =>
          isEntryOwnedByCurrent(entry, ownerScope),
        );
        if (candidates.length === 0) return;

        let dirty = false;
        const recordChange = () => {
          if (assertCurrent) persistToDisk();
          else dirty = true;
        };
        const check = () => {
          assertCurrent?.();
          if (!ports.isOwnerTokenCurrent(ownerToken)) throw new Error('Worktree provisioning owner changed');
        };
        const currentTime = now();
        for (const entry of candidates) {
          if (!isCurrent()) break;
          if (activeAttempts.has(entry.sessionId) || (!assertCurrent && needsAdmission.has(entry))) continue;

          let lifecycle: Awaited<ReturnType<HandoffProvisioningPorts['readSessionLifecycle']>>;
          try {
            lifecycle = await ports.readSessionLifecycle(entry.sessionId);
          } catch (error) {
            if (!isCurrent()) break;
            entry.status = 'failed';
            delete entry.stage;
            entry.interruptedOnRestart = true;
            entry.error = sanitizeProvisioningError(error instanceof Error ? error.message : String(error));
            foreignEntries.delete(entry.sessionId);
            entries.set(entry.sessionId, entry);
            needsAdmission.delete(entry);
            recordChange();
            ports.setProvisioningLock(entry.sessionId, true);
            emitChange(entry.sessionId, toSnapshot(entry));
            continue;
          }
          if (!isCurrent()) break;

          if (lifecycle.state === 'missing') {
            if (!entry.ownerScopeKey || currentTime - entry.startedAt >= FOREIGN_ENTRY_TTL_MS) {
              foreignEntries.delete(entry.sessionId);
              recordChange();
              if (needsAdmission.has(entry)) {
                ports.setProvisioningLock(entry.sessionId, false);
                emitChange(entry.sessionId, null);
              }
            }
            continue;
          }

          if (lifecycle.state === 'terminal') {
            foreignEntries.delete(entry.sessionId);
            entries.delete(entry.sessionId);
            recordChange();
            ports.setProvisioningLock(entry.sessionId, false);
            if (needsAdmission.has(entry)) {
              emitChange(entry.sessionId, null);
            }
            continue;
          }

          if (lifecycle.boundWorktreePath) {
            ports.updateQueuedWorkingDir?.(entry.sessionId, lifecycle.boundWorktreePath);
            foreignEntries.delete(entry.sessionId);
            entries.delete(entry.sessionId);
            recordChange();
            ports.setProvisioningLock(entry.sessionId, false);
            emitChange(entry.sessionId, null);
            continue;
          }

          let registered: WorktreeMeta | null = null;
          try {
            const candidate = ports.getRegisteredWorktree?.(entry.sessionId) ?? null;
            registered = isUsableRegisteredWorktree(
              candidate,
              entry.baseRepo,
              entry.ownerScopeKey ?? ownerScope,
            )
              ? candidate
              : null;
          } catch (err) {
            log.warn('reconcile worktree lookup failed', {
              sessionId: entry.sessionId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          if (registered && entry.status !== 'failed') {
            try {
              await ports.bindWorktreeToSession(entry.sessionId, registered, ...optionalAdmission(assertCurrent ? check : undefined));
              if (!isCurrent()) break;
              ports.updateQueuedWorkingDir?.(entry.sessionId, registered.path);
              foreignEntries.delete(entry.sessionId);
              entries.delete(entry.sessionId);
              recordChange();
              ports.onWorktreeBound?.(entry.sessionId, registered);
              ports.setProvisioningLock(entry.sessionId, false);
              emitChange(entry.sessionId, null);
              continue;
            } catch (err) {
              if (!isCurrent()) break;
              log.warn('reconcile worktree backfill failed', {
                sessionId: entry.sessionId,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }

          if (entry.status === 'provisioning') {
            entry.status = 'failed';
            delete entry.stage;
            entry.interruptedOnRestart = true;
            entry.error = INTERRUPTED_PROVISIONING_MESSAGE;
            recordChange();
          }
          foreignEntries.delete(entry.sessionId);
          entries.set(entry.sessionId, entry);
          needsAdmission.delete(entry);
          ports.setProvisioningLock(entry.sessionId, true);
          emitChange(entry.sessionId, toSnapshot(entry));
        }

        if (dirty) persistToDisk();
      });
      reconcilingOwners.set(ownerToken, run);
      try { await run; }
      catch (error) { reconciledOwners.delete(ownerToken); throw error; }
      finally { reconcilingOwners.delete(ownerToken); }
    },

    enforceLockIfBlocked(sessionId: string): boolean {
      const blocked = service.isBlocked(sessionId);
      if (blocked) {
        ports.setProvisioningLock(sessionId, true);
      }
      return blocked;
    },

    isBlocked(sessionId: string): boolean {
      return readOwnedEntry(sessionId) !== null;
    },

    holdsRestoredQueue(acceptedAtMs?: number): boolean {
      ensureLoadedFromDisk();
      return restoredQueueHold || (lastCorruptArchiveAt > 0 &&
        (typeof acceptedAtMs !== 'number' || !Number.isFinite(acceptedAtMs) || acceptedAtMs <= lastCorruptArchiveAt));
    },

    getSnapshot(sessionId: string): WorktreeProvisioningSnapshot | null {
      const entry = readOwnedEntry(sessionId);
      if (!entry) return null;
      const attempt = activeAttempts.get(sessionId);
      return toSnapshot(entry, Boolean(attempt), attempt?.progress);
    },

    listRunningAndProvisioningSessionIds(runningSessionIds: readonly string[]): Set<string> {
      const activeSessionIds = new Set(runningSessionIds);
      for (const [sessionId, attempt] of activeAttempts) {
        if (attempt.handedOffToBackground && !attempt.cancelled && ports.isOwnerTokenCurrent(attempt.ownerToken)) {
          activeSessionIds.add(sessionId);
        }
      }
      return activeSessionIds;
    },

    listSnapshots(): WorktreeProvisioningSnapshot[] {
      ensureLoadedFromDisk();
      const ownerScope = ports.getOwnerScopeKey();
      const out = new Map<string, WorktreeProvisioningSnapshot>();
      for (const entry of foreignEntries.values()) {
        if (isEntryOwnedByCurrent(entry, ownerScope)) {
          const attempt = activeAttempts.get(entry.sessionId);
          out.set(entry.sessionId, toSnapshot(entry, Boolean(attempt), attempt?.progress));
        }
      }
      for (const entry of entries.values()) {
        if (isEntryOwnedByCurrent(entry, ownerScope)) {
          const attempt = activeAttempts.get(entry.sessionId);
          out.set(entry.sessionId, toSnapshot(entry, Boolean(attempt), attempt?.progress));
        }
      }
      return [...out.values()];
    },

    subscribe(
      listener: (sessionId: string, snapshot: WorktreeProvisioningSnapshot | null) => void,
    ): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    whenIdle(sessionId?: string): Promise<void> {
      if (sessionId) {
        return activeAttempts.get(sessionId)?.promise ?? Promise.resolve();
      }
      return Promise.all([...activeAttempts.values()].map((a) => a.promise)).then(() => undefined);
    },

    onOwnerChanged(): void {
      yieldActiveAttempts();
    },
  };
  return service;
}

export type HandoffProvisioningService = ReturnType<typeof createHandoffProvisioningService>;
