import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';

import { LOCK_STALE_MS, verifiedLockHolder, withSecurityBoundaryLock } from './device-link/crossProcessLock.js';
import { createLogger } from './logger.js';
import { getUserDataDir } from './userDataPath.js';
import { atomicWriteFileSync } from './utils/atomicWriteFile.js';
import { readBoundedFileNoFollow, readBoundedFileNoFollowSync } from './utils/readBoundedFile.js';

const log = createLogger('ghost-skill-projection-boundary');
const lockDiagnosticLog = createLogger('auth-boundary:projection-lock');
const FILE_NAME = 'ghost-skill-projection-boundary.json';
const QUARANTINE_FILE_NAME = 'ghost-skill-projection-boundary.quarantine.json';
const MAX_BYTES = 16 * 1024;
const STRICT_LOCK_WAIT_MS = 12_000;
let processProjectionQuarantined = false;
let strictLockWaitMs = STRICT_LOCK_WAIT_MS;
let passivePredicate: () => boolean = () => false;

export function configureProjectionBoundaryPassive(predicate: () => boolean): void {
  passivePredicate = predicate;
}

let ownerCommitAllowed: () => boolean = () => true;

export function configureProjectionBoundaryOwnerCommit(allowed: () => boolean): void {
  ownerCommitAllowed = allowed;
}

export type GhostSkillProjectionBoundaryState =
  | {
      version: 1;
      phase: 'stable';
      ownerId: string | null;
      transitionId: string;
      updatedAt: number;
    }
  | {
      version: 1;
      phase: 'pending';
      previousOwnerId: string | null;
      nextOwnerId: string | null;
      transitionId: string;
      updatedAt: number;
    }
  | {
      version: 1;
      phase: 'quarantined';
      previousOwnerId: string | null;
      nextOwnerId: string | null;
      transitionId: string;
      updatedAt: number;
    };

export interface OwnerCommitOptions<T> {
  previousOwnerId: string | null;
  nextOwnerId: string | null;
  assertTransitionCurrent?: () => void;
  prepareTransition?: (context: { ownerChanged: boolean }) => Promise<void>;
  prepareCommit?: () => Promise<void>;
  onCommitFailure?: (context: { commitApplied: boolean }) => void | Promise<void>;
  commit: () => T | Promise<T>;
}

export type ScopedOwnerCommitFn = <R>(options: OwnerCommitOptions<R>) => Promise<R>;

type StateRead =
  | { kind: 'ok'; state: GhostSkillProjectionBoundaryState }
  | { kind: 'missing' | 'invalid' };

type QuarantineState =
  | Extract<GhostSkillProjectionBoundaryState, { phase: 'quarantined' }>
  | {
      version: 1;
      phase: 'released';
      transitionId: string;
      updatedAt: number;
    };

type QuarantineRead =
  | { kind: 'ok'; state: QuarantineState }
  | { kind: 'missing' | 'invalid' };

function filePath(): string {
  return path.join(getUserDataDir(), FILE_NAME);
}

function quarantinePath(): string {
  return path.join(getUserDataDir(), QUARANTINE_FILE_NAME);
}

function lockPath(): string {
  return `${filePath()}.lock`;
}

function sharedSkillRootsLockPath(): string {
  return path.join(os.homedir(), '.cindy', `${FILE_NAME}.lock`);
}

function normalizeOwnerId(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  return normalized === '' ? undefined : normalized;
}

function normalizeOwnerArgument(value: string | null): string | null {
  const normalized = normalizeOwnerId(value);
  if (normalized === undefined) throw new Error('Ghost skill projection owner is invalid');
  return normalized;
}

function isPassiveSharedUserDataInstance(): boolean {
  return passivePredicate();
}

function normalizeRecord(raw: unknown): GhostSkillProjectionBoundaryState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.version !== 1) return null;
  if (typeof value.transitionId !== 'string' || value.transitionId.trim() === '') return null;
  if (
    typeof value.updatedAt !== 'number' ||
    !Number.isFinite(value.updatedAt) ||
    value.updatedAt < 0
  ) {
    return null;
  }
  if (value.phase === 'stable') {
    const ownerId = normalizeOwnerId(value.ownerId);
    if (ownerId === undefined) return null;
    return {
      version: 1,
      phase: 'stable',
      ownerId,
      transitionId: value.transitionId,
      updatedAt: value.updatedAt,
    };
  }
  if (value.phase === 'pending') {
    const previousOwnerId = normalizeOwnerId(value.previousOwnerId);
    const nextOwnerId = normalizeOwnerId(value.nextOwnerId);
    if (previousOwnerId === undefined || nextOwnerId === undefined) return null;
    return {
      version: 1,
      phase: 'pending',
      previousOwnerId,
      nextOwnerId,
      transitionId: value.transitionId,
      updatedAt: value.updatedAt,
    };
  }
  if (value.phase === 'quarantined') {
    const previousOwnerId = normalizeOwnerId(value.previousOwnerId);
    const nextOwnerId = normalizeOwnerId(value.nextOwnerId);
    if (previousOwnerId === undefined || nextOwnerId === undefined) return null;
    return {
      version: 1,
      phase: 'quarantined',
      previousOwnerId,
      nextOwnerId,
      transitionId: value.transitionId,
      updatedAt: value.updatedAt,
    };
  }
  return null;
}

function normalizeQuarantineRecord(raw: unknown): QuarantineState | null {
  const boundary = normalizeRecord(raw);
  if (boundary?.phase === 'quarantined') return boundary;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (
    value.version !== 1
    || value.phase !== 'released'
    || typeof value.transitionId !== 'string'
    || value.transitionId.trim() === ''
    || typeof value.updatedAt !== 'number'
    || !Number.isFinite(value.updatedAt)
    || value.updatedAt < 0
  ) {
    return null;
  }
  return {
    version: 1,
    phase: 'released',
    transitionId: value.transitionId,
    updatedAt: value.updatedAt,
  };
}

function readState(): StateRead {
  return readStateFile(filePath(), normalizeRecord);
}

function readQuarantineState(): QuarantineRead {
  return readStateFile(quarantinePath(), normalizeQuarantineRecord);
}

function readStateFile<T>(
  targetPath: string,
  normalize: (raw: unknown) => T | null,
): { kind: 'ok'; state: T } | { kind: 'missing' | 'invalid' } {
  let bytes: Buffer | null;
  try {
    bytes = readBoundedFileNoFollowSync(targetPath, MAX_BYTES);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
    log.error('Ghost skill projection boundary could not be read', error);
    return { kind: 'invalid' };
  }
  if (!bytes) return { kind: 'invalid' };
  try {
    const state = normalize(JSON.parse(bytes.toString('utf8')));
    return state ? { kind: 'ok', state } : { kind: 'invalid' };
  } catch {
    return { kind: 'invalid' };
  }
}

function isDurablyQuarantined(): boolean {
  const observed = readQuarantineState();
  return observed.kind === 'invalid'
    || (observed.kind === 'ok' && observed.state.phase === 'quarantined');
}

function syncCommittedState(file: string): void {
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const fd = fs.openSync(file, fs.constants.O_RDWR | (fs.constants.O_NONBLOCK ?? 0) | noFollow);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (process.platform === 'win32') return;
  const dirFd = fs.openSync(path.dirname(file), fs.constants.O_RDONLY);
  try {
    fs.fsyncSync(dirFd);
  } finally {
    fs.closeSync(dirFd);
  }
}

function writeState(state: GhostSkillProjectionBoundaryState): void {
  writeStateFile(filePath(), state);
}

function writeQuarantineState(state: Extract<GhostSkillProjectionBoundaryState, { phase: 'quarantined' }>): void {
  writeStateFile(quarantinePath(), state);
}

function writeStateFile(
  file: string,
  state: GhostSkillProjectionBoundaryState | QuarantineState,
): void {
  atomicWriteFileSync(file, JSON.stringify(state));
  syncCommittedState(file);
}

function clearQuarantineState(transitionId: string): void {
  writeStateFile(quarantinePath(), {
    version: 1,
    phase: 'released',
    transitionId,
    updatedAt: Date.now(),
  });
}

type StrictLock = <T>(task: () => Promise<T>) => Promise<T>;

type MissedHeartbeat = { pid: number; heartbeatAt: string };

async function heldByAnotherInstance(target: string, stalled?: readonly MissedHeartbeat[]): Promise<boolean> {
  try {
    const holder = await verifiedLockHolder(target);
    if (!holder) return false;
    const file = path.join(getUserDataDir(), 'diagnostics', 'run-markers', `run-${holder.pid}.json`);
    const bytes = await readBoundedFileNoFollow(file, MAX_BYTES, { nonBlocking: true });
    if (!bytes) return false;
    const marker = JSON.parse(bytes.toString('utf8'));
    const started = typeof marker?.startedAt === 'string' ? Date.parse(marker.startedAt) : NaN;
    const matched = marker?.pid === holder.pid && (marker.state === 'running' || marker.state === 'shutdown-begin')
      && Math.abs(holder.startedAtMs - started) <= 2_000 && started <= holder.acquiredAtMs;
    if (!matched || !stalled) return matched;
    if (marker.state !== 'running' || marker.suspendedAt ||
        !stalled.some(run => run.pid === holder.pid && run.heartbeatAt === marker.heartbeatAt)) return false;
    const stat = await fs.promises.lstat(target);
    return stat.isFile() && Date.now() - stat.mtimeMs > LOCK_STALE_MS;
  } catch {
    return false;
  }
}

export function holdsStalledProjectionLock(runs: readonly MissedHeartbeat[]): Promise<boolean> {
  return heldByAnotherInstance(lockPath(), runs);
}

function createStrictLock(
  label: 'ghost-skill-projection-boundary' | 'shared-skill-roots',
  resolveLockPath: () => string,
): StrictLock {
  let inProcessTail: Promise<void> = Promise.resolve();
  return async <T>(task: () => Promise<T>): Promise<T> => {
    const previous = inProcessTail;
    let releaseInProcess: () => void = () => undefined;
    inProcessTail = new Promise<void>((resolve) => {
      releaseInProcess = () => resolve();
    });
    await previous;
    try {
      const target = resolveLockPath();
      fs.mkdirSync(path.dirname(target), { recursive: true });
      let checkHolder = false;
      return await withSecurityBoundaryLock(
        target,
        {
          label,
          waitMs: strictLockWaitMs,
          onFailure: (failure) => {
            checkHolder = failure.code === 'owner-active-stale-heartbeat' || failure.code === 'lock-fresh';
            lockDiagnosticLog.warn(
              'Ghost skill projection boundary lock failure',
              `stage=${label}`,
              `reason=${failure.code}`,
            );
          },
        },
        async (status) => {
          if (!status.held) {
            const verified = checkHolder && await heldByAnotherInstance(target);
            throw Object.assign(new Error('Ghost skill projection boundary lock is busy or unavailable'), {
              localSessionBlock: verified ? 'other-instance' : 'unavailable',
            });
          }
          return task();
        },
      );
    } finally {
      releaseInProcess();
    }
  };
}

const withStrictBoundaryLock = createStrictLock('ghost-skill-projection-boundary', lockPath);

const withSharedRootsLock = createStrictLock(
  'shared-skill-roots',
  sharedSkillRootsLockPath,
);

export async function withSharedSkillRootsLock<T>(task: () => Promise<T>): Promise<T> {
  return withSharedRootsLock(task);
}

export async function withGhostSkillProjectionOwnerCommit<T>(
  options: OwnerCommitOptions<T>,
): Promise<T> {
  if (isPassiveSharedUserDataInstance()) {
    throw new Error('Passive shared-userData instances cannot publish the Ghost projection owner');
  }
  if (!ownerCommitAllowed()) {
    throw new Error('This process cannot publish the Ghost projection owner');
  }
  return runGhostSkillProjectionOwnerCommit(options);
}

export async function withScopedOwnerCommitCapability<T>(
  task: (commitOwner: ScopedOwnerCommitFn) => Promise<T>,
): Promise<T> {
  if (isPassiveSharedUserDataInstance()) {
    throw new Error('Passive shared-userData instances cannot publish the Ghost projection owner');
  }
  let active = true;
  let inFlight = false;
  const scopedCommit: ScopedOwnerCommitFn = async <R>(options: OwnerCommitOptions<R>): Promise<R> => {
    if (!active) {
      throw new Error('Scoped Ghost projection owner commit capability has expired');
    }
    if (inFlight) {
      throw new Error('Another scoped Ghost projection owner commit is already in progress');
    }
    inFlight = true;
    try {
      return await runGhostSkillProjectionOwnerCommit(options);
    } finally {
      inFlight = false;
    }
  };
  try {
    return await task(scopedCommit);
  } finally {
    active = false;
  }
}

async function runGhostSkillProjectionOwnerCommit<T>(
  options: OwnerCommitOptions<T>,
): Promise<T> {
  if (isPassiveSharedUserDataInstance()) {
    throw new Error('Passive shared-userData instances cannot publish the Ghost projection owner');
  }
  const previousOwnerId = normalizeOwnerArgument(options.previousOwnerId);
  const nextOwnerId = normalizeOwnerArgument(options.nextOwnerId);
  return withStrictBoundaryLock(async () => {
    options.assertTransitionCurrent?.();
    const observed = readState();
    const stable =
      observed.kind === 'ok' && observed.state.phase === 'stable'
        ? observed.state
        : null;
    const previousMatches = stable?.ownerId === previousOwnerId;
    const requiresTransition =
      processProjectionQuarantined
      || isDurablyQuarantined()
      || stable?.ownerId !== nextOwnerId
      || !previousMatches;
    const ownerChanged = previousOwnerId !== nextOwnerId;
    const transitionId = crypto.randomUUID();
    const prepareTransition = options.prepareTransition;
    let commitApplied = false;

    if (requiresTransition) {
      if (!prepareTransition) {
        throw new Error('Ghost skill projection owner transition requires a teardown hook');
      }
      processProjectionQuarantined = true;
    }

    try {
      if (requiresTransition) {
        const prepare = prepareTransition;
        if (!prepare) {
          throw new Error('Ghost skill projection owner transition requires a teardown hook');
        }
        const previousStateOwnerId = stable?.ownerId ?? previousOwnerId;
        writeQuarantineState({
          version: 1,
          phase: 'quarantined',
          previousOwnerId: previousStateOwnerId,
          nextOwnerId,
          transitionId,
          updatedAt: Date.now(),
        });
        writeState({
          version: 1,
          phase: 'pending',
          previousOwnerId: previousStateOwnerId,
          nextOwnerId,
          transitionId,
          updatedAt: Date.now(),
        });
        await prepare({ ownerChanged });
      }
      await options.prepareCommit?.();
      const result = await options.commit();
      commitApplied = true;
      if (requiresTransition) {
        writeState({
          version: 1,
          phase: 'stable',
          ownerId: nextOwnerId,
          transitionId,
          updatedAt: Date.now(),
        });
        clearQuarantineState(transitionId);
        processProjectionQuarantined = false;
      }
      return result;
    } catch (error) {
      try {
        await options.onCommitFailure?.({ commitApplied });
      } catch (rollbackError) {
        log.error('Ghost skill projection owner commit rollback failed', rollbackError);
      }
      if (requiresTransition) {
        try {
          writeState({
            version: 1,
            phase: 'pending',
            previousOwnerId: stable?.ownerId ?? previousOwnerId,
            nextOwnerId,
            transitionId,
            updatedAt: Date.now(),
          });
        } catch (stateError) {
          log.error(
            'Ghost skill projection boundary could not preserve pending after owner transition failed',
            stateError,
          );
          try {
            writeQuarantineState({
              version: 1,
              phase: 'quarantined',
              previousOwnerId: stable?.ownerId ?? previousOwnerId,
              nextOwnerId,
              transitionId,
              updatedAt: Date.now(),
            });
          } catch (quarantineError) {
            log.error(
              'Ghost skill projection boundary could not preserve durable quarantine',
              quarantineError,
            );
          }
        }
      }
      throw error;
    }
  });
}

export async function withGhostSkillProjectionReconcile<T>(
  ownerId: string,
  reconcile: () => Promise<T>,
): Promise<T> {
  const normalizedOwnerId = ownerId.trim();
  if (!normalizedOwnerId) throw new Error('Ghost skill reconcile requires a committed owner');
  return withSharedGlobalSkillProjectionMutation(normalizedOwnerId, reconcile);
}

export async function withSharedGlobalSkillProjectionMutation<T>(
  ownerId: string | null,
  mutation: () => Promise<T>,
): Promise<T> {
  if (isPassiveSharedUserDataInstance()) {
    throw new Error('Passive shared-userData instances cannot mutate global skill projections');
  }
  return withStableOwnerBoundaryMutation(ownerId, () => withSharedRootsLock(mutation));
}

export async function withStableOwnerBoundaryMutation<T>(
  ownerId: string | null,
  mutation: () => Promise<T>,
): Promise<T> {
  if (isPassiveSharedUserDataInstance()) {
    throw new Error('Passive shared-userData instances cannot mutate stable owner state');
  }
  const normalizedOwnerId = normalizeOwnerArgument(ownerId);
  return withStrictBoundaryLock(async () => {
    if (processProjectionQuarantined || isDurablyQuarantined()) {
      throw new Error(
        'Ghost skill projection is quarantined after an uncertain owner commit; projection is not stable',
      );
    }
    const observed = readState();
    if (
      observed.kind !== 'ok' ||
      observed.state.phase !== 'stable' ||
      observed.state.ownerId !== normalizedOwnerId
    ) {
      throw new Error('Ghost skill projection is not stable for the active owner');
    }
    return mutation();
  });
}

export async function withGhostSkillProjectionReadOnlyOwner<T>(
  ownerId: string,
  commit: () => T | Promise<T>,
): Promise<T> {
  const normalizedOwnerId = normalizeOwnerArgument(ownerId);
  if (normalizedOwnerId === null) {
    throw new Error('Read-only Ghost projection join requires a committed owner');
  }
  return withStrictBoundaryLock(async () => {
    if (!isGhostSkillProjectionBoundaryStableForOwner(normalizedOwnerId)) {
      throw new Error('Ghost skill projection is owned by another active session');
    }
    return commit();
  });
}

export function readGhostSkillProjectionBoundaryState(): GhostSkillProjectionBoundaryState | null {
  const observed = readState();
  return observed.kind === 'ok' ? observed.state : null;
}

export function isGhostSkillProjectionBoundaryStableForOwner(ownerId: string | null): boolean {
  if (processProjectionQuarantined || isDurablyQuarantined()) return false;
  const normalizedOwnerId = normalizeOwnerArgument(ownerId);
  const observed = readState();
  return observed.kind === 'ok'
    && observed.state.phase === 'stable'
    && observed.state.ownerId === normalizedOwnerId;
}

export function assertGhostSkillProjectionStableOwner(ownerId: string): void {
  const normalizedOwnerId = ownerId.trim();
  if (!normalizedOwnerId) throw new Error('Ghost skill projection requires a committed owner');
  assertGhostSkillProjectionBoundaryStableForOwner(normalizedOwnerId);
}

export function assertGhostSkillProjectionBoundaryStableForOwner(
  ownerId: string | null,
): void {
  if (!isGhostSkillProjectionBoundaryStableForOwner(ownerId)) {
    throw new Error('Ghost skill projection is not stable for the active owner');
  }
}

export const __testing = {
  filePath,
  quarantinePath,
  lockPath,
  sharedSkillRootsLockPath,
  normalizeRecord,
  readState,
  resetProcessQuarantine: () => {
    processProjectionQuarantined = false;
  },
  setStrictLockWaitMs: (ms: number | null) => {
    strictLockWaitMs = ms ?? STRICT_LOCK_WAIT_MS;
  },
  maxBytes: MAX_BYTES,
};
