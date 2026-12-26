import {
  createPendingRemoteReadQueue,
  type RemoteAttentionReadIntent,
} from '@cindy/maker-shared/optimistic-read-state';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import { createMobileMakerTransport, type MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { isTransientRemoteError } from '@/device-link/remoteRetry';
import { isWorktreeChannelNotAllowedError } from '@/session/newSessionWorktree';
import { isOfflineInboxTransientError } from '@/session/offlineInboxIntents';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import type { RemoteSession } from '@/session/types';

export interface MobileScheduleIndexEntryLike {
  scheduleId: string;
  unreadRunIds: readonly string[];
  unreadFailedRunIds?: readonly string[];
  unreadCount: number;
  hasUnreadFailedRun?: boolean;
}

const remoteReadQueue = createPendingRemoteReadQueue({
  current: () => getMobileAuthOwner(),
  isCurrent: (owner) => isMobileAuthOwnerCurrent(owner),
});

const trackedDevices = new Set<string>();
const activeReplaysByDevice = new Map<string, Promise<void>>();
const replayNeededByDevice = new Set<string>();
const recoveryCallbacksByDevice = new Map<string, () => void>();
const queuedReadListeners = new Set<(deviceId: string) => void>();
const replayedScheduleReadListeners = new Set<(deviceId: string) => void>();

subscribeMobileAuthOwner(() => {
  trackedDevices.clear();
  activeReplaysByDevice.clear();
  replayNeededByDevice.clear();
  recoveryCallbacksByDevice.clear();
  remoteReadQueue.reset();
});

remoteSessionStore.subscribeSessionActivitySuperseded?.((deviceId, sessionId) => {
  if (deviceId) {
    remoteReadQueue.noteSessionSuperseded(deviceId, sessionId);
    return;
  }
  for (const knownDeviceId of trackedDevices) {
    remoteReadQueue.noteSessionSuperseded(knownDeviceId, sessionId);
  }
});

function isRetryableReadError(error: unknown): boolean {
  return isTransientRemoteError(error) || isOfflineInboxTransientError(error);
}

const SCHEDULE_RUN_READ_REPLAY_CHUNK_SIZE = 8;

type ScheduleRunReadChunkHooks = {
  isValid: () => boolean;
  send: (runId: string) => Promise<void>;
  onFulfilled: (runId: string) => void;
  onRejected: (runId: string, error: unknown) => boolean;
};

async function sendScheduleRunReadsInChunks(runIds: readonly string[], hooks: ScheduleRunReadChunkHooks): Promise<boolean> {
  for (let start = 0; start < runIds.length; start += SCHEDULE_RUN_READ_REPLAY_CHUNK_SIZE) {
    if (!hooks.isValid()) return false;
    const chunk = runIds.slice(start, start + SCHEDULE_RUN_READ_REPLAY_CHUNK_SIZE);
    const results = await Promise.allSettled(chunk.map((runId) => hooks.send(runId)));
    if (!hooks.isValid()) return false;
    for (let index = 0; index < chunk.length; index += 1) {
      const result = results[index];
      if (result.status === 'fulfilled') {
        hooks.onFulfilled(chunk[index]);
      } else if (hooks.onRejected(chunk[index], result.reason)) {
        return false;
      }
    }
  }
  return true;
}

export function isMobileRemoteAttentionReceiptCurrent(sessionId: string, incomingEpoch: number, receiptVersion?: number): boolean {
  return remoteSessionStore.isSessionAttentionReceiptCurrent?.(sessionId, incomingEpoch, receiptVersion)
    ?? (remoteSessionStore.getSessionActivityIncomingEpoch?.(sessionId) ?? 0) === incomingEpoch;
}

export function enqueueMobileRemoteAttentionReplay(
  deviceId: string,
  sessionId: string,
  intent: RemoteAttentionReadIntent,
  incomingEpoch?: number,
  receiptVersion?: number,
  expectedCompletionToken?: string,
): void {
  if (!deviceId || !sessionId) return;
  const currentEpoch = remoteSessionStore.getSessionActivityIncomingEpoch?.(sessionId) ?? 0;
  if (!isMobileRemoteAttentionReceiptCurrent(sessionId, incomingEpoch ?? currentEpoch, receiptVersion)) return;
  trackedDevices.add(deviceId);
  if (activeReplaysByDevice.has(deviceId)) replayNeededByDevice.add(deviceId);
  remoteReadQueue.enqueueAttention(
    deviceId,
    sessionId,
    intent,
    currentEpoch,
    receiptVersion,
    expectedCompletionToken,
  );
  for (const listener of queuedReadListeners) listener(deviceId);
}

export function clearMobileRemoteAttentionReplay(deviceId: string, sessionId: string, intent: RemoteAttentionReadIntent, incomingEpoch?: number, receiptVersion?: number): void {
  if (!deviceId || !sessionId) return;
  const queued = remoteReadQueue.getPendingAttention(deviceId).find(entry => entry.sessionId === sessionId);
  if (!queued || queued.incomingEpoch !== incomingEpoch || queued.receiptVersion !== receiptVersion
    || (queued.intent === 'explicit' && intent === 'passive')) return;
  remoteReadQueue.clearAttention(deviceId, sessionId, queued.receiptId);
}

export function markMobileScheduleRunsReadOptimistically(
  deviceId: string,
  sessionId: string,
  runIds: readonly string[],
  options?: { pendingReplay?: boolean; needsIndexScan?: boolean; incomingEpoch?: number },
): boolean {
  if (!deviceId || !sessionId) return false;
  trackedDevices.add(deviceId);
  if ((options?.pendingReplay || options?.needsIndexScan) && activeReplaysByDevice.has(deviceId)) {
    replayNeededByDevice.add(deviceId);
  }
  const changed = remoteReadQueue.markScheduleRunsRead(deviceId, sessionId, runIds, options);
  if (changed && (options?.pendingReplay || options?.needsIndexScan)) {
    for (const listener of queuedReadListeners) listener(deviceId);
  }
  return changed;
}

export function confirmMobileScheduleRunRead(deviceId: string, runId: string): void {
  if (!deviceId || !runId) return;
  remoteReadQueue.confirmScheduleRunRead(deviceId, runId);
}

export function revertMobileScheduleRunRead(deviceId: string, runId: string): void {
  if (!deviceId || !runId) return;
  remoteReadQueue.revertScheduleRunRead(deviceId, runId);
}

export function getOptimisticallyReadMobileRunIds(deviceId: string): ReadonlySet<string> {
  return remoteReadQueue.getOptimisticallyReadRunIds(deviceId);
}

export function getAllOptimisticallyReadMobileRunIds(): ReadonlySet<string> {
  if (trackedDevices.size === 0) return remoteReadQueue.getOptimisticallyReadRunIds('');
  const merged = new Set<string>();
  for (const deviceId of trackedDevices) {
    for (const runId of remoteReadQueue.getOptimisticallyReadRunIds(deviceId)) {
      merged.add(runId);
    }
  }
  return merged;
}

export function reconcileMobileScheduleUnreadRuns<T extends Pick<MobileScheduleIndexEntryLike, 'unreadRunIds'>>(
  deviceId: string,
  index: ReadonlyMap<string, T>,
): void {
  if (!deviceId) return;
  const authoritativeUnread = new Set<string>();
  for (const info of index.values()) {
    for (const runId of info.unreadRunIds) authoritativeUnread.add(runId);
  }
  remoteReadQueue.reconcileDeviceUnreadRuns(deviceId, authoritativeUnread);
}

export function filterMobileScheduleIndexWithOptimisticReads<T extends MobileScheduleIndexEntryLike>(
  current: Map<string, T>,
  optimisticallyReadRunIds: ReadonlySet<string>,
): Map<string, T> {
  if (optimisticallyReadRunIds.size === 0 || current.size === 0) return current;
  let next: Map<string, T> | null = null;
  for (const [sessionId, info] of current) {
    if (!info.unreadRunIds.length) continue;
    const unreadRunIds = info.unreadRunIds.filter((runId) => !optimisticallyReadRunIds.has(runId));
    if (unreadRunIds.length === info.unreadRunIds.length) continue;
    const unreadFailedRunIds = info.unreadFailedRunIds?.filter((runId) => !optimisticallyReadRunIds.has(runId));
    next ??= new Map(current);
    next.set(sessionId, {
      ...info,
      unreadRunIds,
      unreadFailedRunIds,
      unreadCount: unreadRunIds.length,
      hasUnreadFailedRun: unreadFailedRunIds
        ? unreadFailedRunIds.length > 0
        : unreadRunIds.length > 0 && info.hasUnreadFailedRun,
    });
  }
  return next ?? current;
}

export function clearMobilePendingRemoteReadsForDevice(deviceId: string): void {
  if (!deviceId) return;
  trackedDevices.delete(deviceId);
  remoteReadQueue.clearDevice(deviceId);
}

export function hasMobilePendingRemoteReadsForDevice(deviceId: string): boolean {
  return remoteReadQueue.hasPendingForDevice(deviceId);
}

export function getMobilePendingRemoteReadDevices(): string[] {
  return [...trackedDevices].filter(hasMobilePendingRemoteReadsForDevice);
}

export function subscribeMobileRemoteReadsQueued(listener: (deviceId: string) => void): () => void {
  queuedReadListeners.add(listener);
  return () => { queuedReadListeners.delete(listener); };
}

export function subscribeMobileReplayedScheduleReads(listener: (deviceId: string) => void): () => void {
  replayedScheduleReadListeners.add(listener);
  return () => { replayedScheduleReadListeners.delete(listener); };
}

export function publishMobileReplayedScheduleReads(deviceId: string): void {
  for (const listener of replayedScheduleReadListeners) listener(deviceId);
}

export function subscribeMobileRemoteReadReplay(listener: () => void): () => void {
  return remoteReadQueue.subscribe(listener);
}

export function getMobileRemoteReadReplayVersion(): number {
  return remoteReadQueue.getVersion();
}

export function resetMobileRemoteReadReplayForTests(): void {
  trackedDevices.clear();
  activeReplaysByDevice.clear();
  replayNeededByDevice.clear();
  recoveryCallbacksByDevice.clear();
  remoteReadQueue.reset();
}

type RemoteReadReplayParams = {
  deviceId: string;
  invoke: <T = unknown>(
    deviceId: string,
    channel: string,
    args?: unknown[],
    options?: { preSend?: () => void },
  ) => Promise<T>;
  isStillCurrent: () => boolean;
  reconcileActivity?: boolean;
  loadScheduleIndex?: (
    deviceId: string,
    maker: Pick<MobileMakerTransport, 'schedule'>,
    isActive: () => boolean,
  ) => Promise<ReadonlyMap<string, Pick<MobileScheduleIndexEntryLike, 'scheduleId' | 'unreadRunIds'>>>;
  onScheduleReadProgressed?: (deviceId: string) => void;
};

export function replayMobilePendingRemoteReadsForDevice(params: RemoteReadReplayParams): Promise<void> {
  const { deviceId, invoke, isStillCurrent, loadScheduleIndex, onScheduleReadProgressed } = params;
  if (!deviceId || !remoteReadQueue.hasPendingForDevice(deviceId)) return Promise.resolve();
  const existing = activeReplaysByDevice.get(deviceId);
  if (existing) {
    if (params.reconcileActivity) {
      recoveryCallbacksByDevice.set(deviceId, () => {
        if (isStillCurrent()) void replayMobilePendingRemoteReadsForDevice(params);
      });
    }
    return existing;
  }
  const owner = getMobileAuthOwner();
  const valid = () => isMobileAuthOwnerCurrent(owner) && isStillCurrent();
  const maker = createMobileMakerTransport({ deviceId, invoke, isCurrent: valid });

  let scheduleProgressed = false;
  const run = (async () => {
    const scheduleEntries = remoteReadQueue.getPendingScheduleReads(deviceId);
    const attentionEntries = remoteReadQueue.getPendingAttention(deviceId);
    const scanSessions = scheduleEntries.filter(entry => entry.indexScan).map(entry => entry.sessionId);
    let activityReady = !params.reconcileActivity || (attentionEntries.length === 0 && scanSessions.length === 0);
    if (!activityReady) {
      const sessionIds = new Set([...attentionEntries.map(entry => entry.sessionId), ...scanSessions]);
      for (const delay of [0, 250, 500]) {
        if (delay) await new Promise<void>(resolve => setTimeout(resolve, delay));
        if (!valid()) return;
        try {
          const snapshotEpoch = remoteSessionStore.captureActiveSessionSnapshotEpoch();
          const snapshot = await maker.listActiveSessions();
          if (!valid()) return;
          const rows = Array.isArray(snapshot) ? snapshot : snapshot?.sessions;
          if (!Array.isArray(rows)) continue;
          const byId = new Map(rows.map(row => [row.sessionId, row]));
          const freshSessions = new Map<string, RemoteSession>();
          for (const sessionId of sessionIds) {
            const row = byId.get(sessionId);
            if (row?.isTurnRunning || (row && 'activityCompletionToken' in row && row.activityCompletionToken)) continue;
            const session = await maker.getSession(sessionId);
            if (!valid()) return;
            if (session?.id === sessionId) freshSessions.set(sessionId, session);
          }
          remoteSessionStore.setActiveSessionSnapshots(deviceId, snapshot, snapshotEpoch, { sessionIds, freshSessions });
          activityReady = true;
          break;
        } catch (error) {
          if (!valid()) return;
          if (!isRetryableReadError(error)) break;
        }
      }
    }
    for (const entry of scheduleEntries) {
      if (!valid()) return;
      const runIdsToSend = new Set(entry.runIds);
      const scan = entry.indexScan;
      if (scan && activityReady) {
        const epochMatches = () => scan.incomingEpoch === undefined
          || (remoteSessionStore.getSessionActivityIncomingEpoch?.(entry.sessionId) ?? 0) === scan.incomingEpoch;
        const settleScan = (runIds?: readonly string[]) => remoteReadQueue.settlePendingIndexScan(deviceId, entry.sessionId, scan, runIds);
        if (!epochMatches()) {
          settleScan();
        } else if (loadScheduleIndex) {
          try {
            const index = await loadScheduleIndex(deviceId, maker, valid);
            if (!valid()) return;
            const discovered = epochMatches() ? index.get(entry.sessionId)?.unreadRunIds ?? [] : [];
            if (settleScan(discovered)) {
              for (const runId of discovered) runIdsToSend.add(runId);
            }
          } catch (error) {
            if (!valid() || (error instanceof Error && error.message === 'OWNER_CHANGED')) return;
            if (!isRetryableReadError(error)) {
              settleScan();
            }
          }
        }
      }
      if (runIdsToSend.size === 0) continue;
      const chunkCompleted = await sendScheduleRunReadsInChunks([...runIdsToSend], {
        isValid: valid,
        send: (runId) => maker.schedule.markRunRead(runId),
        onFulfilled: (runId) => {
          remoteReadQueue.confirmScheduleRunRead(deviceId, runId);
          scheduleProgressed = true;
        },
        onRejected: (runId, error) => {
          if (error instanceof Error && error.message === 'OWNER_CHANGED') return true;
          if (isRetryableReadError(error)) {
            remoteReadQueue.markScheduleRunsRead(deviceId, entry.sessionId, [runId], { pendingReplay: true });
          } else {
            remoteReadQueue.revertScheduleRunRead(deviceId, runId);
          }
          return false;
        },
      });
      if (!chunkCompleted) return;
    }

    if (!activityReady) return;
    for (const entry of attentionEntries) {
      if (!valid()) return;
      const { sessionId, receiptId } = entry;
      const isQueued = () => remoteReadQueue.isCurrentAttention(deviceId, sessionId, receiptId);
      const settle = () => remoteReadQueue.clearAttention(deviceId, sessionId, receiptId);
      if (!isQueued()) continue;
      const currentEpoch = remoteSessionStore.getSessionActivityIncomingEpoch?.(entry.sessionId) ?? 0;
      const incomingEpoch = entry.incomingEpoch ?? currentEpoch;
      const isCurrent = () => isMobileRemoteAttentionReceiptCurrent(sessionId, incomingEpoch, entry.receiptVersion);
      if (!isCurrent()) {
        settle();
        continue;
      }
      try {
        await invoke(
          deviceId,
          'notification:clear-session-attention',
          entry.expectedCompletionToken
            ? [entry.sessionId, entry.intent, entry.expectedCompletionToken]
            : [entry.sessionId, entry.intent],
          {
            preSend: () => {
              if (!valid()) throw new Error('OWNER_CHANGED');
              if (!isQueued() || !isCurrent()) {
                throw new Error('RECEIPT_SUPERSEDED');
              }
            },
          },
        );
        if (!valid()) return;
        if (settle()) remoteSessionStore.confirmOptimisticSessionAttentionCleared?.(sessionId, incomingEpoch, entry.receiptVersion);
      } catch (error) {
        if (!valid() || (error instanceof Error && error.message === 'OWNER_CHANGED')) return;
        if (String(error).includes('RECEIPT_SUPERSEDED')) {
          settle();
        } else if (isWorktreeChannelNotAllowedError(error)) {
          if (settle()) remoteSessionStore.confirmOptimisticSessionAttentionCleared?.(sessionId, incomingEpoch, entry.receiptVersion);
        } else if (!isRetryableReadError(error) && settle()) {
          remoteSessionStore.revertOptimisticSessionAttention?.(sessionId, incomingEpoch, entry.receiptVersion);
        }
      }
    }

  })().finally(() => {
    if (activeReplaysByDevice.get(deviceId) === run) {
      activeReplaysByDevice.delete(deviceId);
      if (scheduleProgressed && isMobileAuthOwnerCurrent(owner)) onScheduleReadProgressed?.(deviceId);
      const recover = recoveryCallbacksByDevice.get(deviceId);
      recoveryCallbacksByDevice.delete(deviceId);
      const repeat = replayNeededByDevice.delete(deviceId);
      if (recover) recover();
      else if (repeat && valid() && remoteReadQueue.hasPendingForDevice(deviceId)) {
        void replayMobilePendingRemoteReadsForDevice(params);
      }
    }
  });
  activeReplaysByDevice.set(deviceId, run);
  return run;
}
