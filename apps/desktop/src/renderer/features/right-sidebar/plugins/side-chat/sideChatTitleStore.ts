import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { isSideChatPlaceholderTitle } from '@cindy/maker-shared/session-title';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { createLogger } from '@/lib/logger';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { readSessionBatch } from '@/lib/sessionBatchRead';
import { patchMeta } from '@/lib/sessionService';
import { onAutoTitlePreview, onAutoTitlePreviewCleared, onPatch } from '@/lib/sessionsBus';
import { sessionsStore } from '@/lib/sessionsStore';
import { toast } from '@/lib/toast';
import type { Session } from '@/lib/ccAgent.types';

const log = createLogger('side-chat-title');

interface SideChatTitleEntry {
  title: string | null;
  previewTitle: string | null;
  deviceId: string | null;
  ownerGeneration: DataOwnerGeneration;
  resolved: boolean;
}

type Listener = () => void;

const entries = new Map<string, SideChatTitleEntry>();
const sessionListeners = new Map<string, Set<Listener>>();
const trackedDevices = new Map<string, string | null>();
const mutationSeq = new Map<string, number>();
const pendingBatchByDevice = new Map<string, Set<string>>();
const inFlightReads = new Set<string>();
const pendingRenameTabs = new Set<string>();
const renameListeners = new Map<string, Set<Listener>>();

let totalSubscriberCount = 0;
let globalTeardown: (() => void) | null = null;
let ownerSubscriptionTeardown: (() => void) | null = null;

function bumpMutationSeq(sessionId: string): number {
  const next = (mutationSeq.get(sessionId) ?? 0) + 1;
  mutationSeq.set(sessionId, next);
  return next;
}

function emitSession(sessionId: string): void {
  const listeners = sessionListeners.get(sessionId);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

function readCurrentEntry(sessionId: string): SideChatTitleEntry | undefined {
  const entry = entries.get(sessionId);
  if (!entry) return undefined;
  if (!isDataOwnerGenerationCurrent(entry.ownerGeneration)) {
    entries.delete(sessionId);
    return undefined;
  }
  return entry;
}

function getEffectiveTitle(sessionId: string | null): string | null {
  if (!sessionId) return null;
  const entry = readCurrentEntry(sessionId);
  if (!entry) return null;
  if (entry.previewTitle && (!entry.title || isSideChatPlaceholderTitle(entry.title))) {
    return entry.previewTitle;
  }
  return entry.title;
}

function resetOwnerScopedState(): void {
  const affected = [...sessionListeners.keys()];
  entries.clear();
  pendingBatchByDevice.clear();
  inFlightReads.clear();
  mutationSeq.clear();
  pendingRenameTabs.clear();
  for (const sessionId of affected) emitSession(sessionId);
}

function applyConfirmedTitle(
  sessionId: string,
  title: string,
  deviceId: string | null,
  fromAuthoritativeEvent: boolean,
): void {
  const owner = getDataOwnerGeneration();
  const prev = readCurrentEntry(sessionId);
  const nextPreview =
    prev?.previewTitle && (!isSideChatPlaceholderTitle(title) || title === prev.previewTitle)
      ? null
      : (prev?.previewTitle ?? null);
  if (
    prev &&
    prev.title === title &&
    prev.previewTitle === nextPreview &&
    prev.deviceId === deviceId &&
    prev.resolved
  ) {
    return;
  }
  if (fromAuthoritativeEvent) bumpMutationSeq(sessionId);
  entries.set(sessionId, {
    title,
    previewTitle: nextPreview,
    deviceId,
    ownerGeneration: owner,
    resolved: true,
  });
  emitSession(sessionId);
}

function applySessionPatch(
  sessionId: string,
  patch: Partial<Session>,
  deviceId: string | null,
): void {
  if (!sessionListeners.has(sessionId)) return;
  if (patch.status === 'deleted') {
    removeSideChatTitle(sessionId);
    return;
  }
  if (typeof patch.title === 'string') {
    applyConfirmedTitle(sessionId, patch.title, deviceId, true);
  }
}

function syncTrackedRemoteTitlesFromStore(): void {
  const devices = new Set<string>();
  for (const [sessionId, deviceId] of trackedDevices) {
    if (deviceId && sessionListeners.has(sessionId)) devices.add(deviceId);
  }
  if (devices.size === 0) return;
  for (const deviceId of devices) {
    const rows = remoteProjectsStore.getDeviceSessions?.(deviceId);
    if (!rows?.length) continue;
    for (const row of rows) {
      if (!sessionListeners.has(row.id) || trackedDevices.get(row.id) !== deviceId) continue;
      if (typeof row.title === 'string') {
        applyConfirmedTitle(row.id, row.title, deviceId, false);
      }
    }
  }
}

function attachGlobalListeners(): void {
  if (globalTeardown || typeof window === 'undefined') return;
  const cleanups: Array<() => void> = [];

  const offLocal = window.electronAPI?.localDb?.sessionsPush?.onPatched?.((payload, stamp) => {
    if (!isDataOwnerPushCurrent(stamp) || !payload?.sessionId || !payload.patch) return;
    if (trackedDevices.get(payload.sessionId) !== null) return;
    applySessionPatch(payload.sessionId, payload.patch, null);
  });
  if (offLocal) cleanups.push(offLocal);

  const offRemote = window.electronAPI?.deviceLink?.onRemotePush?.((push, stamp) => {
    if (push.channel !== 'local-db:sessions:patched' || !isDeviceLinkRemotePushCurrent(push, stamp)) {
      return;
    }
    const payload = push.payload as { sessionId?: string; patch?: Partial<Session> } | null;
    if (!payload?.sessionId || !payload.patch) return;
    if (trackedDevices.get(payload.sessionId) !== push.deviceId) return;
    applySessionPatch(payload.sessionId, payload.patch, push.deviceId);
  });
  if (offRemote) cleanups.push(offRemote);

  cleanups.push(
    onAutoTitlePreview((sessionId, title) => {
      if (!sessionListeners.has(sessionId) || trackedDevices.get(sessionId) !== null) return;
      const prev = readCurrentEntry(sessionId);
      if (
        prev?.title &&
        !isSideChatPlaceholderTitle(prev.title) &&
        prev.title !== prev.previewTitle
      ) {
        return;
      }
      if (prev?.previewTitle === title) return;
      entries.set(sessionId, {
        title: prev?.title ?? null,
        previewTitle: title,
        deviceId: null,
        ownerGeneration: getDataOwnerGeneration(),
        resolved: prev?.resolved ?? false,
      });
      emitSession(sessionId);
    }),
  );

  cleanups.push(
    onAutoTitlePreviewCleared((sessionId) => {
      const prev = readCurrentEntry(sessionId);
      if (!prev || prev.previewTitle === null) return;
      entries.set(sessionId, { ...prev, previewTitle: null });
      emitSession(sessionId);
    }),
  );

  cleanups.push(
    onPatch((sessionId, patch) => {
      if (!sessionListeners.has(sessionId) || typeof patch.title !== 'string') return;
      applyConfirmedTitle(sessionId, patch.title, trackedDevices.get(sessionId) ?? null, true);
    }),
  );

  const offRemoteStore = remoteProjectsStore.subscribe?.(() => {
    syncTrackedRemoteTitlesFromStore();
  });
  if (offRemoteStore) cleanups.push(offRemoteStore);

  if (!ownerSubscriptionTeardown) {
    ownerSubscriptionTeardown = subscribeDataOwnerGeneration(() => {
      resetOwnerScopedState();
    });
  }

  globalTeardown = () => {
    for (const cleanup of cleanups) cleanup();
    globalTeardown = null;
  };
}

function detachGlobalListeners(): void {
  globalTeardown?.();
  ownerSubscriptionTeardown?.();
  ownerSubscriptionTeardown = null;
}

function flushBatch(deviceKey: string): void {
  const batch = pendingBatchByDevice.get(deviceKey);
  if (!batch || batch.size === 0) return;
  pendingBatchByDevice.delete(deviceKey);
  const deviceId = deviceKey || null;
  const owner = getDataOwnerGeneration();
  const ids: string[] = [];
  const seqAtStart = new Map<string, number>();

  for (const id of batch) {
    const existing = readCurrentEntry(id);
    if (existing?.resolved || inFlightReads.has(id)) continue;
    inFlightReads.add(id);
    ids.push(id);
    seqAtStart.set(id, mutationSeq.get(id) ?? 0);
  }
  if (ids.length === 0) return;

  void readSessionBatch(ids, deviceId ?? undefined)
    .then((results) => {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      const byId = new Map(results.map((result) => [result.sessionId, result]));
      for (const id of ids) {
        if ((mutationSeq.get(id) ?? 0) !== seqAtStart.get(id)) continue;
        const result = byId.get(id);
        if (result?.value && typeof result.value.title === 'string') {
          applyConfirmedTitle(id, result.value.title, deviceId, false);
        } else {
          const prev = readCurrentEntry(id);
          if (!prev) {
            entries.set(id, {
              title: null,
              previewTitle: null,
              deviceId,
              ownerGeneration: owner,
              resolved: true,
            });
          } else if (!prev.resolved) {
            entries.set(id, { ...prev, resolved: true });
          }
        }
      }
    })
    .catch((err) => {
      log.warn('side chat title batch read failed', { deviceId, count: ids.length, err });
    })
    .finally(() => {
      for (const id of ids) inFlightReads.delete(id);
    });
}

function ensureSideChatTitleLoaded(sessionId: string, deviceId: string | null): void {
  const existing = readCurrentEntry(sessionId);
  if (existing?.resolved || inFlightReads.has(sessionId)) return;

  if (deviceId) {
    const remoteRow = remoteProjectsStore
      .getDeviceSessions?.(deviceId)
      ?.find((row) => row.id === sessionId);
    if (remoteRow && typeof remoteRow.title === 'string') {
      applyConfirmedTitle(sessionId, remoteRow.title, deviceId, false);
      return;
    }
  } else {
    const localRow = sessionsStore.findById?.(sessionId);
    if (localRow && typeof localRow.title === 'string') {
      applyConfirmedTitle(sessionId, localRow.title, null, false);
      return;
    }
  }

  const deviceKey = deviceId ?? '';
  let batch = pendingBatchByDevice.get(deviceKey);
  if (!batch) {
    batch = new Set();
    pendingBatchByDevice.set(deviceKey, batch);
    queueMicrotask(() => flushBatch(deviceKey));
  }
  batch.add(sessionId);
}

function subscribeSession(
  sessionId: string,
  deviceId: string | null,
  listener: Listener,
): () => void {
  let set = sessionListeners.get(sessionId);
  if (!set) {
    set = new Set();
    sessionListeners.set(sessionId, set);
  }
  set.add(listener);
  trackedDevices.set(sessionId, deviceId);
  totalSubscriberCount += 1;
  if (totalSubscriberCount === 1) attachGlobalListeners();

  return () => {
    set.delete(listener);
    if (set.size === 0) {
      sessionListeners.delete(sessionId);
      trackedDevices.delete(sessionId);
    }
    totalSubscriberCount = Math.max(0, totalSubscriberCount - 1);
    if (totalSubscriberCount === 0) detachGlobalListeners();
  };
}

export function seedSideChatTitle(
  sessionId: string,
  title: string | null | undefined,
  deviceId: string | null,
): void {
  if (!sessionId || typeof title !== 'string') return;
  applyConfirmedTitle(sessionId, title, deviceId, true);
}

export function removeSideChatTitle(sessionId: string): void {
  if (!sessionId) return;
  const had = entries.delete(sessionId);
  mutationSeq.delete(sessionId);
  if (had) emitSession(sessionId);
}

export function useSideChatEffectiveTitle(
  sessionId: string | null,
  deviceId: string | null,
  options?: { fetchIfMissing?: boolean },
): string | null {
  const fetchIfMissing = options?.fetchIfMissing ?? true;
  const subscribe = useCallback(
    (listener: Listener) => {
      if (!sessionId) return () => {};
      return subscribeSession(sessionId, deviceId, listener);
    },
    [sessionId, deviceId],
  );
  const getSnapshot = useCallback(() => getEffectiveTitle(sessionId), [sessionId]);
  const value = useSyncExternalStore(subscribe, getSnapshot);

  useEffect(() => {
    if (!sessionId || !fetchIfMissing) return;
    ensureSideChatTitleLoaded(sessionId, deviceId);
  }, [sessionId, deviceId, fetchIfMissing]);

  return value;
}

export async function renameSideChatSession(
  sessionId: string,
  nextTitle: string,
  deviceId: string | null,
  errorMessage?: string,
): Promise<boolean> {
  const trimmed = nextTitle.trim();
  if (!sessionId || !trimmed) return false;
  const owner = getDataOwnerGeneration();
  const prev = readCurrentEntry(sessionId);
  const prevTitle = prev?.title ?? null;
  const prevPreview = prev?.previewTitle ?? null;
  const optimisticSeq = bumpMutationSeq(sessionId);

  entries.set(sessionId, {
    title: trimmed,
    previewTitle: null,
    deviceId,
    ownerGeneration: owner,
    resolved: true,
  });
  emitSession(sessionId);

  if (deviceId) {
    remoteProjectsStore.applyPatch?.(deviceId, sessionId, { title: trimmed });
  } else {
    sessionsStore.patchLocal?.(sessionId, { title: trimmed });
  }

  try {
    await patchMeta(
      sessionId,
      { title: trimmed },
      deviceId ? { kind: 'device-link', deviceId } : { kind: 'local' },
    );
    return true;
  } catch (err) {
    log.warn('side chat rename failed', { sessionId, deviceId, err });
    if (isDataOwnerGenerationCurrent(owner) && mutationSeq.get(sessionId) === optimisticSeq) {
      if (prev) {
        entries.set(sessionId, {
          ...prev,
          title: prevTitle,
          previewTitle: prevPreview,
        });
      } else {
        entries.delete(sessionId);
      }
      emitSession(sessionId);
      if (prevTitle !== null) {
        if (deviceId) {
          remoteProjectsStore.applyPatch?.(deviceId, sessionId, { title: prevTitle });
        } else {
          sessionsStore.patchLocal?.(sessionId, { title: prevTitle });
        }
      }
    }
    if (errorMessage) toast.error(errorMessage);
    return false;
  }
}

export function requestSideChatRename(tabId: string): void {
  if (!tabId) return;
  pendingRenameTabs.add(tabId);
  const listeners = renameListeners.get(tabId);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

export function consumeSideChatRenameRequest(tabId: string): boolean {
  return pendingRenameTabs.delete(tabId);
}

export function subscribeSideChatRename(tabId: string, listener: Listener): () => void {
  let set = renameListeners.get(tabId);
  if (!set) {
    set = new Set();
    renameListeners.set(tabId, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) renameListeners.delete(tabId);
  };
}

export function __resetSideChatTitleStoreForTest(): void {
  detachGlobalListeners();
  entries.clear();
  sessionListeners.clear();
  trackedDevices.clear();
  mutationSeq.clear();
  pendingBatchByDevice.clear();
  inFlightReads.clear();
  pendingRenameTabs.clear();
  renameListeners.clear();
  totalSubscriberCount = 0;
}
