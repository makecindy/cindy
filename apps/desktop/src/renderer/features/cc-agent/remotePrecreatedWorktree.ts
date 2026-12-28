import {
  parseLegacyPendingRemotePrecreatedWorktreeLedger,
  parsePrecreatedWorktreePreserveReasonFromMessage,
  remotePrecreatedWorktreeRecordKey,
  type PendingRemotePrecreatedWorktree,
  type PendingRemotePrecreatedWorktreeTarget,
  type PrecreatedWorktreePreserveReason,
  type RemotePrecreatedWorktreeFailureKind,
  type RemotePrecreatedWorktreeLedgerSnapshot,
} from '../../../shared/remotePrecreatedWorktreeLedger';
import type {
  WorktreeError,
  WorktreeMeta,
} from '@/lib/worktree.types';
import { extractIpcError } from '@/utils/ipcError';

export type {
  PendingRemotePrecreatedWorktree,
  PrecreatedWorktreePreserveReason,
  RemotePrecreatedWorktreeFailureKind,
} from '../../../shared/remotePrecreatedWorktreeLedger';

export type RemoteWorktreeInvoke = (
  channel: string,
  args: unknown[],
) => Promise<unknown>;

export interface CreateRemoteSessionWithPrecreatedWorktreeInput {
  deviceId: string;
  deviceName?: string;
  sessionId: string;
  path: string;
  recoveryKey: string;
  dataOwnerId?: string;
  createdAt?: number;
  createArgs: unknown;
  invoke: RemoteWorktreeInvoke;
  isCurrent?: () => boolean;
}

export interface RecoverPendingRemotePrecreatedWorktreesInput {
  deviceId: string;
  dataOwnerId?: string;
  invoke: RemoteWorktreeInvoke;
  isCurrent?: () => boolean;
}

export interface RecoverPendingRemotePrecreatedWorktreesResult {
  attempted: number;
  recovered: number;
  retained: number;
  storageReadable: boolean;
  failureKind?: RemotePrecreatedWorktreeFailureKind;
  preserveReason?: PrecreatedWorktreePreserveReason;
}

export interface RecoverSinglePendingRemotePrecreatedWorktreeResult {
  recovered: boolean;
  failureKind?: RemotePrecreatedWorktreeFailureKind;
  preserveReason?: PrecreatedWorktreePreserveReason;
}

export interface RemoteWorktreeDiscardFailure {
  kind: RemotePrecreatedWorktreeFailureKind;
  preserveReason?: PrecreatedWorktreePreserveReason;
}

export interface RemoteWorktreeCreateRequest {
  expectedBranch?: string;
  sessionId: string;
  baseRepo: string;
  name: string;
  sourceBranch: string;
  recoveryKey: string;
  sparseProfile?: string;
  onDemand?: true;
  agentKind?: string;
}

export type ConfirmedRemoteWorktreeCreateResult =
  | { ok: true; meta: WorktreeMeta & { recoveryKey: string } }
  | { ok: false; error: WorktreeError; recoverable?: true };

const STORAGE_KEY = 'xdt.desktop.remote-precreated-worktree-recovery.v1';
const STORAGE_OWNER_KEY = `${STORAGE_KEY}.owner`;
const CLEANUP_PENDING_CODE = 'REMOTE_PRECREATED_WORKTREE_CLEANUP_PENDING';
const OWNER_CHANGED_CODE = 'REMOTE_PRECREATED_WORKTREE_OWNER_CHANGED';

interface RemotePrecreatedWorktreeLedgerApi {
  list(): Promise<RemotePrecreatedWorktreeLedgerSnapshot>;
  register(
    record: PendingRemotePrecreatedWorktree,
  ): Promise<{ persisted: boolean }>;
  forget(
    target: PendingRemotePrecreatedWorktreeTarget,
  ): Promise<{ persisted: boolean }>;
}

let ledgerApiOverride: RemotePrecreatedWorktreeLedgerApi | null = null;
let createResultParserOverride: typeof parseRemoteWorktreeCreateResult | null = null;

const abandonedSessionCreates = new Set<string>();

export type ActiveRemotePrecreatedWorktreeTarget =
  Pick<PendingRemotePrecreatedWorktree, 'deviceId' | 'sessionId'> & {
    dataOwnerId?: string;
  };

const activeWorktreeCreations = new Map<string, symbol>();

export function markActiveRemotePrecreatedWorktree(
  target: ActiveRemotePrecreatedWorktreeTarget,
): symbol {
  const token = Symbol('active-remote-precreated-worktree');
  activeWorktreeCreations.set(remotePrecreatedWorktreeRecordKey(target), token);
  return token;
}

export function releaseActiveRemotePrecreatedWorktree(
  target: ActiveRemotePrecreatedWorktreeTarget,
  token?: symbol,
): void {
  const key = remotePrecreatedWorktreeRecordKey(target);
  if (token === undefined || activeWorktreeCreations.get(key) === token) {
    activeWorktreeCreations.delete(key);
  }
}

function isActiveRemotePrecreatedWorktree(
  target: ActiveRemotePrecreatedWorktreeTarget,
): boolean {
  return activeWorktreeCreations.has(remotePrecreatedWorktreeRecordKey(target));
}

function abandonedSessionCreateKey(deviceId: string, sessionId: string): string {
  return `${deviceId}\u0000${sessionId}`;
}

const OFFLINE_IPC_CODES = new Set<string>([
  'DEVICE_LINK_TIMEOUT',
  'DEVICE_LINK_DEVICE_OFFLINE',
  'DEVICE_LINK_NOT_CONNECTED',
  'DEVICE_LINK_UNAVAILABLE',
  'DEVICE_LINK_DEVICE_UNRESPONSIVE',
  'DEVICE_LINK_BUSY',
  'DEVICE_LINK_STANDBY',
  'DEVICE_LINK_REMOTE_DISABLED',
  'DEVICE_LINK_ACCESS_REVOKED',
  'DEVICE_LINK_CONTROL_DISABLED',
]);

const UNSUPPORTED_IPC_CODES = new Set<string>([
  'DEVICE_LINK_CHANNEL_NOT_ALLOWED',
  'DEVICE_LINK_VERSION_MISMATCH',
  'UNSUPPORTED_CAPABILITY',
]);

const LEGACY_CHANNEL_NOT_ALLOWED_RE =
  /(?:^|: Error: )\[CHANNEL_NOT_ALLOWED\](?:\s|$)/;

export class RemotePrecreatedWorktreeCleanupPendingError extends Error {
  readonly code = CLEANUP_PENDING_CODE;
  readonly failureKind?: RemotePrecreatedWorktreeFailureKind;
  readonly preserveReason?: PrecreatedWorktreePreserveReason;
  readonly deviceId?: string;

  constructor(options?: {
    cause?: unknown;
    failureKind?: RemotePrecreatedWorktreeFailureKind;
    preserveReason?: PrecreatedWorktreePreserveReason;
    deviceId?: string;
  }) {
    super(
      CLEANUP_PENDING_CODE,
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = 'RemotePrecreatedWorktreeCleanupPendingError';
    this.failureKind = options?.failureKind;
    this.preserveReason = options?.preserveReason;
    this.deviceId = options?.deviceId;
  }
}

export function classifyRemoteWorktreeDiscardFailure(
  error: unknown,
): RemoteWorktreeDiscardFailure {
  if (isRemotePrecreatedWorktreeCleanupPendingError(error) && error.failureKind) {
    return {
      kind: error.failureKind,
      ...(error.preserveReason ? { preserveReason: error.preserveReason } : {}),
    };
  }
  const ipc = extractIpcError(error);
  if (ipc) {
    if (ipc.code === 'PRECONDITION_FAILED') {
      const preserveReason = parsePrecreatedWorktreePreserveReasonFromMessage(ipc.message);
      if (preserveReason === 'in-progress') {
        return { kind: 'in-progress', preserveReason };
      }
      return {
        kind: 'preserved',
        ...(preserveReason ? { preserveReason } : {}),
      };
    }
    if (ipc.code === 'PERMISSION_DENIED') {
      return { kind: 'mismatch' };
    }
    if (UNSUPPORTED_IPC_CODES.has(ipc.code)) {
      return { kind: 'unsupported' };
    }
    if (
      ipc.code === 'NOT_FOUND'
      && /no local IPC handler|Unknown channel/i.test(ipc.message)
    ) {
      return { kind: 'unsupported' };
    }
    if (OFFLINE_IPC_CODES.has(ipc.code)) {
      return { kind: 'offline' };
    }
    return { kind: 'unknown' };
  }
  if (error instanceof Error && LEGACY_CHANNEL_NOT_ALLOWED_RE.test(error.message)) {
    return { kind: 'unsupported' };
  }
  return { kind: 'offline' };
}

export function getRemoteWorktreeCleanupPendingMessage(
  failure: {
    failureKind?: RemotePrecreatedWorktreeFailureKind;
    preserveReason?: PrecreatedWorktreePreserveReason;
  },
  t: (key: string) => string,
): string {
  const { failureKind, preserveReason } = failure;
  if (failureKind === 'in-progress' || preserveReason === 'in-progress') {
    return t('ccAgent.draft.remoteWorktreeCleanup.inProgress');
  }
  if (failureKind === 'preserved') {
    switch (preserveReason) {
      case 'dirty':
        return t('ccAgent.draft.remoteWorktreeCleanup.preservedDirty');
      case 'keep-sentinel':
        return t('ccAgent.draft.remoteWorktreeCleanup.preservedKeepSentinel');
      case 'live-reference':
        return t('ccAgent.draft.remoteWorktreeCleanup.preservedLiveReference');
      case 'branch-mismatch':
        return t('ccAgent.draft.remoteWorktreeCleanup.preservedBranchMismatch');
      case 'include-files-changed':
        return t('ccAgent.draft.remoteWorktreeCleanup.preservedIncludeFilesChanged');
      case 'ignored-files':
        return t('ccAgent.draft.remoteWorktreeCleanup.preservedIgnoredFiles');
      case 'remove-failed':
      case 'quarantine-failed':
      case 'invalid-quarantine':
        return t('ccAgent.draft.remoteWorktreeCleanup.preservedRemoveFailed');
      default:
        return t('ccAgent.draft.remoteWorktreeCleanup.preserved');
    }
  }
  if (failureKind === 'mismatch') {
    return t('ccAgent.draft.remoteWorktreeCleanup.mismatch');
  }
  if (failureKind === 'unsupported') {
    return t('ccAgent.draft.remoteWorktreeCleanup.unsupported');
  }
  if (failureKind === 'create-started') {
    return t('ccAgent.draft.remoteWorktreeCleanup.createStarted');
  }
  if (failureKind === 'storage') {
    return t('ccAgent.draft.remoteWorktreeCleanup.storage');
  }
  return t('ccAgent.draft.remoteWorktreeCleanupPending');
}

export function isRemotePrecreatedWorktreeCleanupPendingError(
  error: unknown,
): error is RemotePrecreatedWorktreeCleanupPendingError {
  return (
    error instanceof RemotePrecreatedWorktreeCleanupPendingError
    || (
      !!error
      && typeof error === 'object'
      && 'code' in error
      && (error as { code?: unknown }).code === CLEANUP_PENDING_CODE
    )
  );
}

export class RemotePrecreatedWorktreeOwnerChangedError extends Error {
  readonly code = OWNER_CHANGED_CODE;

  constructor() {
    super(OWNER_CHANGED_CODE);
    this.name = 'RemotePrecreatedWorktreeOwnerChangedError';
  }
}

export function isRemotePrecreatedWorktreeOwnerChangedError(
  error: unknown,
): error is RemotePrecreatedWorktreeOwnerChangedError {
  return (
    error instanceof RemotePrecreatedWorktreeOwnerChangedError
    || (
      !!error
      && typeof error === 'object'
      && 'code' in error
      && (error as { code?: unknown }).code === OWNER_CHANGED_CODE
    )
  );
}

function assertCurrent(isCurrent?: () => boolean): void {
  if (isCurrent && !isCurrent()) {
    throw new RemotePrecreatedWorktreeOwnerChangedError();
  }
}

function getLedgerApi(): RemotePrecreatedWorktreeLedgerApi {
  return ledgerApiOverride ?? window.electronAPI.remotePrecreatedWorktreeLedger;
}

async function migrateLegacyLedger(
  dataOwnerId?: string,
  isCurrent?: () => boolean,
): Promise<boolean> {
  assertCurrent(isCurrent);
  let raw: string | null;
  try {
    raw = localStorage.getItem(STORAGE_KEY);
  } catch {
    return false;
  }
  if (!raw) return true;

  let records: PendingRemotePrecreatedWorktree[];
  try {
    const parsed = parseLegacyPendingRemotePrecreatedWorktreeLedger(JSON.parse(raw));
    if (!parsed) return false;
    records = parsed;
  } catch {
    return false;
  }
  if (records.length === 0) {
    try {
      assertCurrent(isCurrent);
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(STORAGE_OWNER_KEY);
      return true;
    } catch (error) {
      if (isRemotePrecreatedWorktreeOwnerChangedError(error)) throw error;
      return false;
    }
  }
  if (!dataOwnerId) {
    return false;
  }

  try {
    assertCurrent(isCurrent);
    const storedOwner = localStorage.getItem(STORAGE_OWNER_KEY)?.trim() || null;
    if (storedOwner && storedOwner !== dataOwnerId) {
      return false;
    }
    if (
      records.some(
        (record) => record.dataOwnerId !== undefined && record.dataOwnerId !== dataOwnerId,
      )
    ) {
      return false;
    }
    if (!storedOwner) {
      localStorage.setItem(STORAGE_OWNER_KEY, dataOwnerId);
    }
    for (const record of records) {
      assertCurrent(isCurrent);
      const result = await getLedgerApi().register({
        ...record,
        dataOwnerId,
      });
      assertCurrent(isCurrent);
      if (!result.persisted) return false;
    }
    assertCurrent(isCurrent);
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(STORAGE_OWNER_KEY);
    return true;
  } catch (error) {
    if (isRemotePrecreatedWorktreeOwnerChangedError(error)) throw error;
    return false;
  }
}

export async function listPendingRemotePrecreatedWorktrees(
  dataOwnerId?: string,
): Promise<
  PendingRemotePrecreatedWorktree[]
> {
  return (await readPendingRemotePrecreatedWorktreeLedger(dataOwnerId)).records;
}

async function readPendingRemotePrecreatedWorktreeLedger(
  dataOwnerId?: string,
): Promise<
  RemotePrecreatedWorktreeLedgerSnapshot
> {
  const legacyMigrated = await migrateLegacyLedger(dataOwnerId);
  try {
    const snapshot = await getLedgerApi().list();
    return {
      records: snapshot.records.filter(
        (record) => !dataOwnerId || record.dataOwnerId === dataOwnerId,
      ),
      storageReadable: legacyMigrated && snapshot.storageReadable,
    };
  } catch {
    return { records: [], storageReadable: false };
  }
}

export async function registerPendingRemotePrecreatedWorktree(
  record: PendingRemotePrecreatedWorktree,
  isCurrent?: () => boolean,
): Promise<boolean> {
  assertCurrent(isCurrent);
  if (!(await migrateLegacyLedger(record.dataOwnerId, isCurrent))) return false;
  try {
    assertCurrent(isCurrent);
    const result = await getLedgerApi().register(record);
    assertCurrent(isCurrent);
    return result.persisted;
  } catch (error) {
    if (isRemotePrecreatedWorktreeOwnerChangedError(error)) throw error;
    return false;
  }
}

export async function forgetPendingRemotePrecreatedWorktree(
  target: PendingRemotePrecreatedWorktreeTarget,
  isCurrent?: () => boolean,
): Promise<boolean> {
  try {
    assertCurrent(isCurrent);
    const result = await getLedgerApi().forget(target);
    assertCurrent(isCurrent);
    return result.persisted;
  } catch (error) {
    if (isRemotePrecreatedWorktreeOwnerChangedError(error)) throw error;
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const WORKTREE_ERROR_KINDS = new Set([
  'permission-denied',
  'git-crypt-locked',
  'dubious-ownership',
  'lfs-error',
  'not-a-git-repo',
  'git-not-installed',
  'unknown',
]);

export function parseRemoteWorktreeCreateResult(
  value: unknown,
  request: RemoteWorktreeCreateRequest,
): ConfirmedRemoteWorktreeCreateResult | null {
  if (!isRecord(value)) return null;
  if (value.ok === false) {
    const keptReceipt = value.recoverable === true && isRecord(value.meta)
      && value.meta.sessionId === request.sessionId && value.meta.recoveryKey === request.recoveryKey;
    if (!isRecord(value.error)
      || (value.recoverable === undefined ? value.meta !== undefined : !keptReceipt)) return null;
    const error = value.error;
    if (
      typeof error.kind !== 'string'
      || !WORKTREE_ERROR_KINDS.has(error.kind)
      || typeof error.message !== 'string'
      || !error.message.trim()
      || (error.hint !== undefined && typeof error.hint !== 'string')
      || (error.rawStderr !== undefined && typeof error.rawStderr !== 'string')
    ) return null;
    return {
      ok: false,
      error: {
        kind: error.kind as WorktreeError['kind'],
        message: error.message,
        ...(typeof error.hint === 'string' ? { hint: error.hint } : {}),
        ...(typeof error.rawStderr === 'string'
          ? { rawStderr: error.rawStderr }
          : {}),
      },
      ...(value.recoverable === true ? { recoverable: true } : {}),
    };
  }
  if (value.ok !== true || value.error !== undefined || !isRecord(value.meta)) return null;
  const meta = value.meta;
  for (const field of [
    'sessionId',
    'name',
    'path',
    'baseRepo',
    'branch',
    'sourceBranch',
    'createdAt',
  ]) {
    if (typeof meta[field] !== 'string' || !(meta[field] as string).trim()) return null;
  }
  if ((meta.sessionId as string) !== request.sessionId) return null;
  const sameBaseRepo = request.baseRepo.startsWith('/')
    ? (meta.baseRepo as string) === request.baseRepo
    : (meta.baseRepo as string).trim() === request.baseRepo.trim();
  if (!sameBaseRepo) return null;
  if ((meta.sourceBranch as string).trim() !== request.sourceBranch.trim()) return null;
  if (typeof meta.recoveryKey !== 'string' || meta.recoveryKey !== request.recoveryKey) return null;
  return {
    ok: true,
    meta: {
      sessionId: meta.sessionId as string,
      name: meta.name as string,
      path: meta.path as string,
      baseRepo: meta.baseRepo as string,
      branch: meta.branch as string,
      sourceBranch: meta.sourceBranch as string,
      createdAt: meta.createdAt as string,
      recoveryKey: meta.recoveryKey,
      ...(typeof meta.sparseProfile === 'string' && meta.sparseProfile.trim()
        ? { sparseProfile: meta.sparseProfile }
        : {}),
    },
  };
}

export function parseRemoteDiscardPrecreatedAck(value: unknown): {
  discarded: true;
  branchDeleted?: boolean;
} | null {
  if (!isRecord(value) || value.discarded !== true) return null;
  if (Object.keys(value).some(
    (key) => key !== 'discarded' && key !== 'branchDeleted',
  )) return null;
  if (value.branchDeleted !== undefined && typeof value.branchDeleted !== 'boolean') {
    return null;
  }
  return {
    discarded: true,
    ...(typeof value.branchDeleted === 'boolean'
      ? { branchDeleted: value.branchDeleted }
      : {}),
  };
}

export function isExplicitRemoteNotFoundError(error: unknown): boolean {
  if (isRecord(error)) {
    const code = error.code;
    if (typeof code === 'string' && code.trim().toUpperCase() === 'NOT_FOUND') {
      return true;
    }
  }
  if (!(error instanceof Error)) return false;
  return /^(?:\[NOT_FOUND\]|Error invoking remote method(?: '[^']+')?: Error: \[NOT_FOUND\])(?:\s|$)/
    .test(error.message);
}

function matchingSessionId(value: unknown, expectedId: string): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const sessionId = (value as { sessionId?: unknown }).sessionId;
  return typeof sessionId === 'string' && sessionId === expectedId ? sessionId : null;
}

async function probeClaimedSession(
  invoke: RemoteWorktreeInvoke,
  sessionId: string,
  isCurrent?: () => boolean,
): Promise<Record<string, unknown> | null> {
  try {
    assertCurrent(isCurrent);
    const value = await invoke('local-db:sessions:get', [sessionId]);
    assertCurrent(isCurrent);
    if (!isRecord(value) || value.id !== sessionId) {
      throw new RemotePrecreatedWorktreeCleanupPendingError({
        cause: new Error('Invalid remote session ownership response'),
        failureKind: 'unknown',
      });
    }
    return value;
  } catch (error) {
    if (isRemotePrecreatedWorktreeOwnerChangedError(error)) throw error;
    if (isRemotePrecreatedWorktreeCleanupPendingError(error)) throw error;
    if (isExplicitRemoteNotFoundError(error)) return null;
    const classified = classifyRemoteWorktreeDiscardFailure(error);
    throw new RemotePrecreatedWorktreeCleanupPendingError({
      cause: error,
      failureKind: classified.kind,
      preserveReason: classified.preserveReason,
    });
  }
}

function isUntouchedRemoteSession(session: Record<string, unknown>): boolean {
  const count = session._count;
  return session.status === 'active'
    && isRecord(count)
    && count.messages === 0
    && session.userSendAt === null
    && session.activeTurnStartedAt === null
    && session.pinnedAt === null;
}

async function settleClaimedRecord(
  record: PendingRemotePrecreatedWorktree,
  session: Record<string, unknown>,
  invoke: RemoteWorktreeInvoke,
  isCurrent?: () => boolean,
): Promise<boolean> {
  const key = abandonedSessionCreateKey(record.deviceId, record.sessionId);
  if (abandonedSessionCreates.has(key) && isUntouchedRemoteSession(session)) {
    try {
      assertCurrent(isCurrent);
      await invoke('local-db:sessions:discard-unused', [record.sessionId]);
    } catch (error) {
      if (isRemotePrecreatedWorktreeOwnerChangedError(error)) throw error;
    }
  }
  abandonedSessionCreates.delete(key);
  assertCurrent(isCurrent);
  return forgetPendingRemotePrecreatedWorktree(record, isCurrent);
}

type DiscardPendingOutcome =
  | { recovered: true }
  | {
      recovered: false;
      failureKind: RemotePrecreatedWorktreeFailureKind;
      preserveReason?: PrecreatedWorktreePreserveReason;
    };

async function recordFailureDiagnostic(
  record: PendingRemotePrecreatedWorktree,
  failure: RemoteWorktreeDiscardFailure,
  isCurrent?: () => boolean,
): Promise<void> {
  const { lastFailureReason: _prevReason, ...rest } = record;
  const updated: PendingRemotePrecreatedWorktree = {
    ...rest,
    lastFailureKind: failure.kind,
    ...(failure.preserveReason ? { lastFailureReason: failure.preserveReason } : {}),
    lastFailureAt: Date.now(),
  };
  await registerPendingRemotePrecreatedWorktree(updated, isCurrent);
}

async function discardPendingRecord(
  record: PendingRemotePrecreatedWorktree,
  invoke: RemoteWorktreeInvoke,
  isCurrent?: () => boolean,
  persistDiagnostics = false,
): Promise<DiscardPendingOutcome> {
  const retain = async (
    failure: RemoteWorktreeDiscardFailure,
  ): Promise<DiscardPendingOutcome> => {
    if (persistDiagnostics) {
      await recordFailureDiagnostic(record, failure, isCurrent);
    }
    return {
      recovered: false,
      failureKind: failure.kind,
      ...(failure.preserveReason ? { preserveReason: failure.preserveReason } : {}),
    };
  };

  assertCurrent(isCurrent);
  try {
    const session = await probeClaimedSession(invoke, record.sessionId, isCurrent);
    if (session) {
      return (await settleClaimedRecord(record, session, invoke, isCurrent))
        ? { recovered: true }
        : { recovered: false, failureKind: 'storage' };
    }
  } catch (error) {
    if (isRemotePrecreatedWorktreeOwnerChangedError(error)) throw error;
    return retain(classifyRemoteWorktreeDiscardFailure(error));
  }
  if (record.phase !== 'reserved' && record.phase !== 'precreated') {
    return retain({ kind: 'create-started' });
  }
  try {
    const locator = typeof record.recoveryKey === 'string'
      ? { sessionId: record.sessionId, recoveryKey: record.recoveryKey }
      : { sessionId: record.sessionId, path: record.path };
    assertCurrent(isCurrent);
    const discardResult = await invoke('worktree:discard-precreated', [locator]);
    assertCurrent(isCurrent);
    if (!parseRemoteDiscardPrecreatedAck(discardResult)) {
      return retain({ kind: 'unknown' });
    }
    return (await forgetPendingRemotePrecreatedWorktree(record, isCurrent))
      ? { recovered: true }
      : { recovered: false, failureKind: 'storage' };
  } catch (error) {
    if (isRemotePrecreatedWorktreeOwnerChangedError(error)) throw error;
    try {
      const session = await probeClaimedSession(invoke, record.sessionId, isCurrent);
      if (session) {
        return (await settleClaimedRecord(record, session, invoke, isCurrent))
          ? { recovered: true }
          : { recovered: false, failureKind: 'storage' };
      }
    } catch (probeError) {
      if (isRemotePrecreatedWorktreeOwnerChangedError(probeError)) throw probeError;
    }
    return retain(classifyRemoteWorktreeDiscardFailure(error));
  }
}

export async function recoverSinglePendingRemotePrecreatedWorktree(input: {
  record: PendingRemotePrecreatedWorktree;
  invoke: RemoteWorktreeInvoke;
  isCurrent?: () => boolean;
}): Promise<RecoverSinglePendingRemotePrecreatedWorktreeResult> {
  if (isActiveRemotePrecreatedWorktree(input.record)) {
    return {
      recovered: false,
      failureKind: 'in-progress',
      preserveReason: 'in-progress',
    };
  }
  const outcome = await discardPendingRecord(
    input.record,
    input.invoke,
    input.isCurrent,
    true,
  );
  if (outcome.recovered) {
    return { recovered: true };
  }
  return {
    recovered: false,
    failureKind: outcome.failureKind,
    ...(outcome.preserveReason ? { preserveReason: outcome.preserveReason } : {}),
  };
}

export async function recoverPendingRemotePrecreatedWorktrees(
  input: RecoverPendingRemotePrecreatedWorktreesInput,
): Promise<RecoverPendingRemotePrecreatedWorktreesResult> {
  assertCurrent(input.isCurrent);
  const legacyMigrated = await migrateLegacyLedger(input.dataOwnerId, input.isCurrent);
  assertCurrent(input.isCurrent);
  let ledger: RemotePrecreatedWorktreeLedgerSnapshot;
  try {
    const snapshot = await getLedgerApi().list();
    assertCurrent(input.isCurrent);
    ledger = {
      records: snapshot.records.filter(
        (record) =>
          (!input.dataOwnerId || record.dataOwnerId === input.dataOwnerId),
      ),
      storageReadable: legacyMigrated && snapshot.storageReadable,
    };
  } catch (error) {
    if (isRemotePrecreatedWorktreeOwnerChangedError(error)) throw error;
    ledger = { records: [], storageReadable: false };
  }
  const records = ledger.records.filter(
    (record) =>
      record.deviceId === input.deviceId
      && (!input.dataOwnerId || record.dataOwnerId === input.dataOwnerId),
  );
  const result: RecoverPendingRemotePrecreatedWorktreesResult = {
    attempted: 0,
    recovered: 0,
    retained: 0,
    storageReadable: ledger.storageReadable,
  };
  for (const record of records) {
    assertCurrent(input.isCurrent);
    if (isActiveRemotePrecreatedWorktree(record)) {
      continue;
    }
    result.attempted += 1;
    const outcome = await discardPendingRecord(
      record,
      input.invoke,
      input.isCurrent,
      ledger.storageReadable,
    );
    if (outcome.recovered) {
      result.recovered += 1;
    } else {
      result.retained += 1;
      if (!result.failureKind) {
        result.failureKind = outcome.failureKind;
        if (outcome.preserveReason) {
          result.preserveReason = outcome.preserveReason;
        }
      }
    }
  }
  return result;
}

export async function createRemoteSessionWithPrecreatedWorktree(
  input: CreateRemoteSessionWithPrecreatedWorktreeInput,
): Promise<string> {
  assertCurrent(input.isCurrent);
  const deviceName = input.deviceName?.trim() || undefined;
  const pending: PendingRemotePrecreatedWorktree = {
    deviceId: input.deviceId,
    ...(deviceName ? { deviceName } : {}),
    sessionId: input.sessionId,
    path: input.path,
    recoveryKey: input.recoveryKey,
    createdAt: input.createdAt ?? Date.now(),
    phase: 'precreated',
    ...(input.dataOwnerId ? { dataOwnerId: input.dataOwnerId } : {}),
  };
  const activeToken = markActiveRemotePrecreatedWorktree(pending);
  try {
    await registerPendingRemotePrecreatedWorktree(pending, input.isCurrent);
    assertCurrent(input.isCurrent);
    const started = { ...pending, phase: 'session-create-started' as const };
    if (!(await registerPendingRemotePrecreatedWorktree(started, input.isCurrent))) {
      throw new RemotePrecreatedWorktreeCleanupPendingError({
        failureKind: 'storage',
        deviceId: input.deviceId,
      });
    }
    assertCurrent(input.isCurrent);

    try {
      assertCurrent(input.isCurrent);
      const result = await input.invoke('maker:create-session', [input.createArgs]);
      assertCurrent(input.isCurrent);
      const sessionId = matchingSessionId(result, input.sessionId);
      if (sessionId) {
        assertCurrent(input.isCurrent);
        await forgetPendingRemotePrecreatedWorktree(pending, input.isCurrent);
        return sessionId;
      }
      await recordFailureDiagnostic(started, { kind: 'create-started' }, input.isCurrent);
      throw new RemotePrecreatedWorktreeCleanupPendingError({
        cause: new Error('Remote session creation returned no matching session id'),
        failureKind: 'create-started',
        deviceId: input.deviceId,
      });
    } catch (err) {
      if (isRemotePrecreatedWorktreeOwnerChangedError(err)) throw err;
      if (isRemotePrecreatedWorktreeCleanupPendingError(err)) throw err;
    }

    const abandonedKey = abandonedSessionCreateKey(input.deviceId, input.sessionId);
    abandonedSessionCreates.add(abandonedKey);
    try {
      if (await probeClaimedSession(input.invoke, input.sessionId, input.isCurrent)) {
        abandonedSessionCreates.delete(abandonedKey);
        assertCurrent(input.isCurrent);
        await forgetPendingRemotePrecreatedWorktree(pending, input.isCurrent);
        return input.sessionId;
      }
    } catch (probeFailure) {
      if (isRemotePrecreatedWorktreeOwnerChangedError(probeFailure)) throw probeFailure;
      const classified = classifyRemoteWorktreeDiscardFailure(probeFailure);
      await recordFailureDiagnostic(started, classified, input.isCurrent);
      throw new RemotePrecreatedWorktreeCleanupPendingError({
        cause: probeFailure,
        failureKind: classified.kind,
        preserveReason: classified.preserveReason,
        deviceId: input.deviceId,
      });
    }
    await recordFailureDiagnostic(started, { kind: 'create-started' }, input.isCurrent);
    throw new RemotePrecreatedWorktreeCleanupPendingError({
      failureKind: 'create-started',
      deviceId: input.deviceId,
    });
  } finally {
    releaseActiveRemotePrecreatedWorktree(pending, activeToken);
  }
}

export const __testing = {
  resetAbandonedSessionCreates: (): void => abandonedSessionCreates.clear(),
  resetActiveWorktreeCreations: (): void => activeWorktreeCreations.clear(),
  storageKey: STORAGE_KEY,
  storageOwnerKey: STORAGE_OWNER_KEY,
  setLedgerApi: (api: RemotePrecreatedWorktreeLedgerApi | null): void => {
    ledgerApiOverride = api;
  },
  setCreateResultParser: (parse: typeof parseRemoteWorktreeCreateResult | null): void => {
    createResultParserOverride = parse;
  },
};

export interface PrecreateRemoteDraftWorktreeInput {
  deviceId: string;
  deviceName?: string;
  sessionId: string;
  dataOwnerId: string | null | undefined;
  baseRepo: string;
  name: string;
  sourceBranch: string;
  sparseProfile?: string;
  onDemand?: true;
  agentKind?: string;
  resolveName: (name: string) => Promise<string>;
  makeRecoveryKey: () => string;
  invoke: RemoteWorktreeInvoke;
  isCurrent: () => boolean;
  enforcePreview?: boolean;
  preview?: (name: string) => Promise<string>;
  progress: { start: (name: string) => void; named: (name: string) => void; end: () => void };
}

export type PrecreateRemoteDraftWorktreeResult =
  | { ok: true; path: string; recoveryKey: string; createdAt: number }
  | { ok: false; error: WorktreeError };

export async function precreateRemoteDraftWorktree(
  input: PrecreateRemoteDraftWorktreeInput,
): Promise<PrecreateRemoteDraftWorktreeResult> {
  const { deviceId, dataOwnerId, invoke, isCurrent } = input;
  const deviceName = input.deviceName?.trim() || undefined;
  if (!dataOwnerId) {
    throw new RemotePrecreatedWorktreeCleanupPendingError({
      failureKind: 'storage',
      deviceId,
    });
  }
  const recovery = await recoverPendingRemotePrecreatedWorktrees({ deviceId, dataOwnerId, invoke, isCurrent });
  assertCurrent(isCurrent);
  if (!recovery.storageReadable || recovery.retained > 0) {
    throw new RemotePrecreatedWorktreeCleanupPendingError({
      failureKind: recovery.storageReadable ? recovery.failureKind : 'storage',
      preserveReason: recovery.preserveReason,
      deviceId,
    });
  }
  let name = input.name.trim();
  if (!name) name = `auto-${Date.now().toString(36).slice(-6)}`;
  const recoveryKey = input.makeRecoveryKey();
  const createdAt = Date.now();
  const reservation: PendingRemotePrecreatedWorktree = {
    deviceId,
    ...(deviceName ? { deviceName } : {}),
    sessionId: input.sessionId,
    dataOwnerId,
    recoveryKey,
    createdAt,
    phase: 'reserved',
  };
  const activeToken = markActiveRemotePrecreatedWorktree(reservation);
  let handedOff = false;
  try {
    assertCurrent(isCurrent);
    const reservationRecorded = await registerPendingRemotePrecreatedWorktree(reservation, isCurrent);
    assertCurrent(isCurrent);
    if (!reservationRecorded) {
      await forgetPendingRemotePrecreatedWorktree(reservation, isCurrent);
      throw new RemotePrecreatedWorktreeCleanupPendingError({
        failureKind: 'storage',
        deviceId,
      });
    }
    input.progress.start(input.preview ? '' : name);
    try {
      name = await input.resolveName(name);
      assertCurrent(isCurrent);
      const preview = input.preview ? await input.preview(name) : name;
      assertCurrent(isCurrent);
      input.progress.named(preview);
      const createRequest: RemoteWorktreeCreateRequest = {
        ...(input.enforcePreview && preview ? { expectedBranch: preview } : {}),
        sessionId: input.sessionId,
        baseRepo: input.baseRepo,
        name,
        sourceBranch: input.sourceBranch.trim() || 'HEAD',
        recoveryKey,
        ...(input.sparseProfile ? { sparseProfile: input.sparseProfile } : {}),
        ...(input.onDemand ? { onDemand: true, agentKind: input.agentKind } : {}),
      };
      const parse = createResultParserOverride ?? parseRemoteWorktreeCreateResult;
      const resp = parse(await invoke('worktree:create', [createRequest]), createRequest);
      if (!resp) {
        await recordFailureDiagnostic(reservation, { kind: 'unknown' }, isCurrent);
        throw new RemotePrecreatedWorktreeCleanupPendingError({
          failureKind: 'unknown',
          deviceId,
        });
      }
      if (!resp.ok) {
        assertCurrent(isCurrent);
        if (resp.recoverable) {
          await recordFailureDiagnostic(reservation, { kind: 'preserved' }, isCurrent);
        } else {
          await forgetPendingRemotePrecreatedWorktree(reservation, isCurrent);
        }
        assertCurrent(isCurrent);
        return { ok: false, error: resp.error };
      }
      assertCurrent(isCurrent);
      await registerPendingRemotePrecreatedWorktree(
        { ...reservation, path: resp.meta.path, phase: 'precreated' },
        isCurrent,
      );
      assertCurrent(isCurrent);
      handedOff = true;
      return { ok: true, path: resp.meta.path, recoveryKey, createdAt };
    } catch (err) {
      if (isRemotePrecreatedWorktreeOwnerChangedError(err)) throw err;
      if (isRemotePrecreatedWorktreeCleanupPendingError(err)) throw err;
      const classified = classifyRemoteWorktreeDiscardFailure(err);
      await recordFailureDiagnostic(reservation, classified, isCurrent);
      throw new RemotePrecreatedWorktreeCleanupPendingError({
        cause: err,
        failureKind: classified.kind,
        preserveReason: classified.preserveReason,
        deviceId,
      });
    } finally {
      input.progress.end();
    }
  } finally {
    if (!handedOff) {
      releaseActiveRemotePrecreatedWorktree(reservation, activeToken);
    }
  }
}
