import { isRemoteRunReadCheckpoint, type RemoteRunReadCheckpoint } from '../remote-agent/controller/readRecovery';
import type {
  AgentInputNetworkRecoveryReason,
  AgentInputQueuedMessage,
} from '../../shared/agentInputQueue.js';
import { sanitizeQueuedMessageForPersistence } from '../../shared/agentInputQueue.js';
import { isRestorableQueuedMessage } from '../localDb/agentInputQueueSnapshots.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { readSavedChildTaskFailureKind, type ChildTaskTerminalFailureKind } from './childTaskFailureReceiptCore.js';

export { NETWORK_RECOVERY_WAITS_FILENAME } from './recoveryWaitFiles.js';

export interface NetworkRecoverySnapshot {
  kind: 'active-turn' | 'queue-head';
  item: AgentInputQueuedMessage;
  error: string;
  undispatchedQueueHead?: true;
  childTaskFailureKind?: ChildTaskTerminalFailureKind | null;
  errorReason?: string;
  sleepHeld?: boolean;
  batch?: { source: string; followers: AgentInputQueuedMessage[] };
}

function readRecoveryBatch(value: unknown): NetworkRecoverySnapshot['batch'] {
  const batch = value as { source?: unknown; followers?: unknown } | null | undefined;
  if (
    !batch ||
    typeof batch.source !== 'string' ||
    !batch.source ||
    !Array.isArray(batch.followers) ||
    batch.followers.length === 0 ||
    batch.followers.length > 16 ||
    !batch.followers.every(
      (member) => isRestorableQueuedMessage(member, 'network-recovery') && !member.sharedTaskAuthor,
    )
  ) {
    return undefined;
  }
  return {
    source: batch.source,
    followers: (batch.followers as AgentInputQueuedMessage[]).map((member) =>
      sanitizeQueuedMessageForPersistence(member),
    ),
  };
}

export interface SavedRemoteWorkerRecovery {
  workerId: string;
  teamId: string;
  leadSessionId: string;
  clientId: string;
  turnStartedAt: number;
  lastInputClientId: string;
  steerClientIds?: readonly string[];
  pendingReport: boolean;
}

function readRemoteWorkerRecovery(value: unknown): SavedRemoteWorkerRecovery | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const data = value as Partial<SavedRemoteWorkerRecovery>;
  const { workerId, teamId, leadSessionId, clientId, turnStartedAt, lastInputClientId, pendingReport, steerClientIds } = data;
  return typeof workerId === 'string' && !!workerId && typeof teamId === 'string' && !!teamId &&
    typeof leadSessionId === 'string' && !!leadSessionId && typeof clientId === 'string' && !!clientId &&
    typeof turnStartedAt === 'number' && Number.isFinite(turnStartedAt) && turnStartedAt > 0 &&
    typeof lastInputClientId === 'string' && !!lastInputClientId && typeof pendingReport === 'boolean'
    ? { workerId, teamId, leadSessionId, clientId, turnStartedAt, lastInputClientId, pendingReport,
      ...(Array.isArray(steerClientIds) && steerClientIds.every(id => typeof id === 'string' && !!id) ? { steerClientIds } : {}),
    } : undefined;
}

export interface SavedNetworkRecoveryWait extends NetworkRecoverySnapshot {
  id: string;
  sessionId: string;
  reason: AgentInputNetworkRecoveryReason;
  agentDeviceId?: string | null;
  firstFailedAt: number;
  expiresAt: number;
  onlineAttempts: number;
  savedAt: number;
  route: string;
  startupInterruptedAt?: number;
  remoteRead?: RemoteRunReadCheckpoint;
  endedRemoteRun?: RemoteRunReadCheckpoint;
  remoteWorker?: SavedRemoteWorkerRecovery;
  autoResumeStoppedAt?: number;
  remoteWorkerFailurePending?: true;
}

export function createNetworkRecoveryStore(options: {
  filePath(): string;
  scopeKey(): string;
  log: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}) {
  const writes = new Set<Promise<unknown>>();
  function track<T>(write: Promise<T>): Promise<T> {
    writes.add(write);
    void write.then(() => writes.delete(write), () => writes.delete(write));
    return write;
  }
  const file = createOverrideSettingsFile<{ waits: Record<string, SavedNetworkRecoveryWait> }>({
    ...options,
    label: 'network-recovery',
    defaults: { waits: {} },
    maxBytes: 16 * 1024 * 1024,
    preserveUnreadableFile: true,
    logLoadedValue: false,
    logReadErrorDetails: false,
    normalize(raw) {
      const source = (raw as { waits?: unknown } | null)?.waits;
      const waits: Record<string, SavedNetworkRecoveryWait> = {};
      if (source && typeof source === 'object' && !Array.isArray(source)) {
        for (const [sid, value] of Object.entries(source)) {
          const v = value as SavedNetworkRecoveryWait | null;
          if (
            !v ||
            v.sessionId !== sid ||
            typeof v.id !== 'string' ||
            !v.id ||
            !['active-turn', 'queue-head'].includes(v.kind) ||
            typeof v.error !== 'string' ||
            (v.errorReason !== undefined && typeof v.errorReason !== 'string') ||
            typeof v.route !== 'string' ||
            (v.reason !== 'network' && v.reason !== 'remote-device') ||
            !Number.isFinite(v.firstFailedAt) ||
            v.firstFailedAt <= 0 ||
            !Number.isFinite(v.expiresAt) ||
            v.expiresAt <= 0 ||
            !Number.isFinite(v.savedAt) ||
            (v.startupInterruptedAt !== undefined &&
              (!Number.isFinite(v.startupInterruptedAt) || v.startupInterruptedAt <= 0 || v.kind !== 'queue-head')) ||
            (v.autoResumeStoppedAt !== undefined &&
              (!Number.isFinite(v.autoResumeStoppedAt) || v.autoResumeStoppedAt <= 0 || v.kind !== 'queue-head')) ||
            !Number.isInteger(v.onlineAttempts) ||
            v.onlineAttempts < 0 ||
            (v.agentDeviceId !== undefined &&
              v.agentDeviceId !== null &&
              typeof v.agentDeviceId !== 'string') ||
            (v.remoteRead !== undefined && (!isRemoteRunReadCheckpoint(v.remoteRead)
              || v.reason !== 'remote-device' || v.startupInterruptedAt === undefined)) ||
            (v.endedRemoteRun !== undefined && !isRemoteRunReadCheckpoint(v.endedRemoteRun)) ||
            !isRestorableQueuedMessage(v.item, 'network-recovery') ||
            (v.sleepHeld !== undefined && typeof v.sleepHeld !== 'boolean') ||
            v.item.sharedTaskAuthor
          ) {
            continue;
          }
          const { batch: rawBatch, childTaskFailureKind: rawFailureKind, undispatchedQueueHead, remoteWorker: rawWorker, remoteWorkerFailurePending, ...wait } = v;
          const remoteWorker = (v.remoteRead || v.endedRemoteRun) ? readRemoteWorkerRecovery(rawWorker) : undefined;
          const batch = v.kind === 'active-turn' ? readRecoveryBatch(rawBatch) : undefined;
          const childTaskFailureKind = readSavedChildTaskFailureKind(rawFailureKind);
          Object.defineProperty(waits, sid, {
            enumerable: true,
            configurable: true,
            writable: true,
            value: {
              ...wait,
              ...(remoteWorker ? { remoteWorker } : {}),
              ...(remoteWorker && v.autoResumeStoppedAt !== undefined && remoteWorkerFailurePending === true
                ? { remoteWorkerFailurePending: true } : {}),
              ...(undispatchedQueueHead === true && v.kind === 'queue-head' && v.startupInterruptedAt === undefined
                ? { undispatchedQueueHead: true } : {}),
              item: sanitizeQueuedMessageForPersistence(v.item),
              ...(batch ? { batch } : {}),
              ...(childTaskFailureKind !== undefined ? { childTaskFailureKind } : {}),
            },
          });
        }
      }
      return { waits };
    },
  });
  return {
    async flush() {
      await Promise.all([...writes]);
    },
    readAll() {
      file.invalidateIfChanged();
      return Object.values(file.read().waits);
    },
    readAllStrict() {
      return Object.values(file.readStrict().waits);
    },
    blocksStartupQueueResume(sessionId: string): boolean {
      file.invalidateIfChanged();
      return file.isUnreadable() || Object.hasOwn(file.read().waits, sessionId);
    },
    async save(value: SavedNetworkRecoveryWait, isCurrent = () => true): Promise<boolean> {
      let saved = false;
      await track(
        file.updateAtomic((current) => {
          if (!isCurrent()) return { waits: current.value.waits };
          saved = true;
          const previous = current.value.waits[value.sessionId];
          const delivered = previous?.id === value.id && previous.remoteWorker?.pendingReport === false &&
            previous.remoteWorker.clientId === value.remoteWorker?.clientId;
          return {
            waits: {
              ...current.value.waits,
              [value.sessionId]: {
                ...value,
                ...(delivered && value.remoteWorker ? { remoteWorker: { ...value.remoteWorker, pendingReport: false } } : {}),
                item: sanitizeQueuedMessageForPersistence(value.item),
              },
            },
          };
        }),
      );
      return saved;
    },
    async settleRemoteWorkerReport(sessionId: string, id: string, isCurrent = () => true): Promise<boolean> {
      let settled = false;
      await track(file.updateAtomic(current => {
        const stored = current.value.waits[sessionId];
        if (stored?.id !== id || !stored.remoteWorker || !isCurrent()) return null;
        settled = true;
        if (!stored.remoteWorker.pendingReport) return null;
        return { waits: { ...current.value.waits, [sessionId]: {
          ...stored, remoteWorker: { ...stored.remoteWorker, pendingReport: false },
        } } };
      }));
      return settled;
    },
    async clearRemoteWorkerFailurePending(sessionId: string, id: string, isCurrent: () => boolean): Promise<void> {
      await track(file.updateAtomic(current => {
        const stored = current.value.waits[sessionId];
        if (stored?.id !== id || !stored.remoteWorkerFailurePending || !isCurrent()) return null;
        const { remoteWorkerFailurePending: _failure, ...wait } = stored;
        return { waits: { ...current.value.waits, [sessionId]: wait } };
      }));
    },
    async take(sessionId: string, id: string, assertWritable?: () => void, stoppedAt?: number): Promise<boolean> {
      let taken = false;
      await track(
        file.updateAtomic((current) => {
          const waits = { ...current.value.waits };
          const stored = waits[sessionId];
          if (stored?.id !== id) return null;
          if (stoppedAt === undefined) delete waits[sessionId];
          else {
            const { remoteWorkerFailurePending: _failure, ...wait } = stored;
            waits[sessionId] = { ...wait, autoResumeStoppedAt: stoppedAt };
          }
          taken = true;
          return { waits };
        }, { assertWritable }),
      );
      return taken;
    },
  };
}
