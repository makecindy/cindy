import {
  getDataOwnerGeneration,
  isDataOwnerPushStampCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { applyHostAgentDeviceModelMemory } from '@/state/agentDeviceModelMemory';
import { buildNewMakerDraftMirrorPayload } from '@/state/appDefaultModelMirror';
import {
  beginHostDefaultsImportRecording,
  cancelHostDefaultsImportRecording,
  consumeHostDefaultsImportActions,
  isApplyingCrossWindowStorageEvent,
  runHostDefaultsImportReplay,
} from '@/state/hostDefaultsImportReplay';
import {
  applyHostNewMakerDefaultsSnapshot,
  getDraftForOwnerPreferenceSync,
} from '@/state/newMakerDraft';
import { applyHostProviderModelMemory } from '@/state/providerModelMemory';

let hostDefaultsHydratedKey: string | null = null;
let inFlightDefaultsImportKey: string | null = null;
let pendingRefreshAfterImportKey: string | null = null;
let hostDefaultsHydrationSeq = 0;
let hostDefaultsLocalDirtySeq = 0;
let lastHostDefaultsPayloadSignature: string | null = null;
let inFlightHostDefaultsRefreshCount = 0;
let applyingHostDefaults = false;

function isHostDefaultsMode(): boolean {
  return typeof window !== 'undefined'
    && window.electronAPI?.hostClientMode === true
    && Boolean(window.electronAPI.hostNewMakerDefaults);
}

function isHostDefaultsPrimaryWindow(): boolean {
  return !isSecondaryWindow() && !isSidebarWindow();
}

function hostDefaultsOwnerKey(owner: { dataOwnerId: string | null; generation: number }): string | null {
  return owner.dataOwnerId ? `${owner.dataOwnerId}:${owner.generation}` : null;
}

function serializeHostDefaultsPayload(payload: Record<string, unknown>): string {
  const { ownerStamp: _ownerStamp, appDefaultModelRequestId: _reqId, ...rest } = payload;
  return JSON.stringify(rest);
}

function computeCurrentHostDefaultsSignature(owner: { dataOwnerId: string | null; generation: number }): string | null {
  const built = buildNewMakerDraftMirrorPayload({
    ownerStamp: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation },
  });
  return built ? serializeHostDefaultsPayload(built.payload as unknown as Record<string, unknown>) : null;
}

function noteLocalDefaultsMutationIfChanged(): void {
  if (applyingHostDefaults || isApplyingCrossWindowStorageEvent()) return;
  if (!isHostDefaultsMode()) return;
  const owner = getDataOwnerGeneration();
  const signature = computeCurrentHostDefaultsSignature(owner);
  if (signature !== null && signature !== lastHostDefaultsPayloadSignature) {
    hostDefaultsLocalDirtySeq += 1;
  }
}

export function syncHostDefaultsRecordingForOwner(
  owner: { dataOwnerId: string | null; generation: number } = getDataOwnerGeneration(),
): void {
  if (!isHostDefaultsMode()) {
    cancelHostDefaultsImportRecording();
    return;
  }
  const key = hostDefaultsOwnerKey(owner);
  if (!key) {
    hostDefaultsHydratedKey = null;
    pendingRefreshAfterImportKey = null;
    lastHostDefaultsPayloadSignature = null;
    cancelHostDefaultsImportRecording();
    return;
  }
  if (hostDefaultsHydratedKey !== key) {
    hostDefaultsHydratedKey = null;
    if (pendingRefreshAfterImportKey !== key) pendingRefreshAfterImportKey = null;
    beginHostDefaultsImportRecording(key);
  }
}

subscribeDataOwnerGeneration(() => {
  syncHostDefaultsRecordingForOwner();
});

export function canSendHostDefaultsSync(owner: { dataOwnerId: string | null; generation: number }): boolean {
  if (!isHostDefaultsMode()) return true;
  if (applyingHostDefaults || isApplyingCrossWindowStorageEvent()) return false;
  const key = hostDefaultsOwnerKey(owner);
  return key !== null && hostDefaultsHydratedKey === key;
}

export async function hydrateHostNewMakerDefaults(forceImport: boolean): Promise<boolean> {
  const hostApi = isHostDefaultsMode() ? window.electronAPI.hostNewMakerDefaults : undefined;
  if (!hostApi) return false;
  const owner = getDataOwnerGeneration();
  const key = hostDefaultsOwnerKey(owner);
  if (!key || !owner.dataOwnerId) return false;
  const stamp = { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation };
  const primary = isHostDefaultsPrimaryWindow();
  const wasHydrated = hostDefaultsHydratedKey === key;
  const needsImport = primary && (forceImport || !wasHydrated);
  const trackReplay = needsImport || !wasHydrated;
  if (inFlightDefaultsImportKey === key) {
    if (!forceImport) pendingRefreshAfterImportKey = key;
    return false;
  }
  const seq = ++hostDefaultsHydrationSeq;
  const dirtyAtStart = hostDefaultsLocalDirtySeq;
  if (needsImport) inFlightDefaultsImportKey = key;
  else inFlightHostDefaultsRefreshCount += 1;
  if (trackReplay) beginHostDefaultsImportRecording(key);
  let syncedReplayedEdits = false;
  try {
    let snapshot: Record<string, unknown>;
    if (needsImport) {
      const built = buildNewMakerDraftMirrorPayload({ ownerStamp: stamp });
      if (!built) return false;
      const preImportPayload = built.payload as unknown as Record<string, unknown>;
      lastHostDefaultsPayloadSignature = serializeHostDefaultsPayload(preImportPayload);
      snapshot = await hostApi.importFromWindow(preImportPayload);
      let refreshPasses = 0;
      while (pendingRefreshAfterImportKey === key && refreshPasses < 4) {
        pendingRefreshAfterImportKey = null;
        if (!isDataOwnerPushStampCurrent(stamp)) {
          if (trackReplay) cancelHostDefaultsImportRecording(key);
          return false;
        }
        try {
          snapshot = await hostApi.getSnapshot();
        } catch {
          break;
        }
        refreshPasses += 1;
      }
    } else {
      snapshot = await hostApi.getSnapshot();
    }
    if (!isDataOwnerPushStampCurrent(stamp)) {
      if (trackReplay) cancelHostDefaultsImportRecording(key);
      return false;
    }
    if (!primary && snapshot.windowImported === false) return false;
    if (!needsImport && seq !== hostDefaultsHydrationSeq) return false;
    if (wasHydrated && !needsImport && hostDefaultsLocalDirtySeq !== dirtyAtStart) return false;
    const replayedActions = trackReplay ? consumeHostDefaultsImportActions(key) : [];
    if (!wasHydrated) hostDefaultsHydratedKey = key;
    applyingHostDefaults = true;
    try {
      applyHostProviderModelMemory(owner.dataOwnerId, snapshot.providerModelMemory);
      applyHostAgentDeviceModelMemory(owner.dataOwnerId, snapshot.agentDeviceModelMemory);
      applyHostNewMakerDefaultsSnapshot(owner.dataOwnerId, snapshot);
      if (replayedActions.length > 0) runHostDefaultsImportReplay(replayedActions);
    } finally {
      applyingHostDefaults = false;
    }
    if (replayedActions.length > 0) {
      lastHostDefaultsPayloadSignature = null;
      syncNewMakerPrefs();
      syncedReplayedEdits = true;
      return true;
    }
    lastHostDefaultsPayloadSignature = computeCurrentHostDefaultsSignature(owner);
    return true;
  } catch {
    if (trackReplay && (hostDefaultsHydratedKey === key || !isDataOwnerPushStampCurrent(stamp))) {
      cancelHostDefaultsImportRecording(key);
    }
    return false;
  } finally {
    if (needsImport && inFlightDefaultsImportKey === key) {
      inFlightDefaultsImportKey = null;
      const retryRefresh = pendingRefreshAfterImportKey === key;
      if (retryRefresh) pendingRefreshAfterImportKey = null;
      if (!syncedReplayedEdits && retryRefresh && isDataOwnerPushStampCurrent(stamp)) {
        queueMicrotask(() => {
          void hydrateHostNewMakerDefaults(false);
        });
      }
    }
    if (!needsImport) inFlightHostDefaultsRefreshCount = Math.max(0, inFlightHostDefaultsRefreshCount - 1);
  }
}

export function syncNewMakerPrefs(appDefaultModelRequestId?: string, fromLocalEdit = false): void {
  const owner = getDataOwnerGeneration();
  const isHostMode = isHostDefaultsMode();
  if (isHostMode && isApplyingCrossWindowStorageEvent()) {
    lastHostDefaultsPayloadSignature = null;
    return;
  }
  if (isHostMode && fromLocalEdit) noteLocalDefaultsMutationIfChanged();
  if (!canSendHostDefaultsSync(owner)) return;
  const draft = getDraftForOwnerPreferenceSync(owner.dataOwnerId);
  if (!draft) return;
  const built = buildNewMakerDraftMirrorPayload({
    ownerStamp: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation },
    draft,
    appDefaultModelRequestId,
  });
  if (!built) return;
  const { payload } = built;
  if (isHostMode) {
    const signature = serializeHostDefaultsPayload(payload as unknown as Record<string, unknown>);
    if (!appDefaultModelRequestId && signature === lastHostDefaultsPayloadSignature) return;
    if (inFlightHostDefaultsRefreshCount > 0 && signature === lastHostDefaultsPayloadSignature) return;
    lastHostDefaultsPayloadSignature = signature;
  }
  const cc = draft.lastByVendor.cc;
  window.electronAPI.syncDesktopCcPrefs({
    model: cc.model,
    effort: cc.effort,
    permissionMode: draft.newChatDefaultPermissionMode ?? cc.permissionMode,
    fastMode: (draft.fastModeByModel[cc.model] ?? false),
    providerId: cc.providerId ?? null,
  }, payload.ownerStamp);
  window.electronAPI.syncNewMakerDraft(payload);
}

export function __resetHostNewMakerDefaultsSyncForTests(): void {
  hostDefaultsHydratedKey = null;
  inFlightDefaultsImportKey = null;
  pendingRefreshAfterImportKey = null;
  hostDefaultsHydrationSeq = 0;
  hostDefaultsLocalDirtySeq = 0;
  lastHostDefaultsPayloadSignature = null;
  inFlightHostDefaultsRefreshCount = 0;
  applyingHostDefaults = false;
  cancelHostDefaultsImportRecording();
}
