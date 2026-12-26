import { useSyncExternalStore } from 'react';
import {
  PROJECT_SETTINGS_SET_CHANNEL,
  type HostProjectAliasesSnapshot,
  type ProjectAliasesByDevice,
} from '@cindy/maker-shared/project-alias-sync';
import { remoteProjectAliases } from '../../device-link/remoteProjectAliases';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';

let snapshot: HostProjectAliasesSnapshot | undefined;
const listeners = new Set<() => void>();
let unsubscribe: (() => void) | undefined;
let revision = 0;
let pendingRevision: number | undefined;

function notifyListeners() {
  listeners.forEach((fn) => fn());
}

export function applyLocalProjectInfoSnapshot(next: HostProjectAliasesSnapshot): void {
  if (next.ownerStamp?.dataOwnerId !== getDataOwnerGeneration().dataOwnerId) return;
  revision++;
  snapshot = next;
  notifyListeners();
}

async function refresh() {
  const api = window.electronAPI?.localDb?.projectAliases;
  if (!api?.snapshot) return;
  const currentRevision = ++revision;
  pendingRevision = currentRevision;
  const owner = getDataOwnerGeneration();
  try {
    const next = await api.snapshot();
    if (currentRevision !== revision || !isDataOwnerGenerationCurrent(owner)) return;
    snapshot = next;
    notifyListeners();
  } catch {
  } finally {
    if (pendingRevision === currentRevision) pendingRevision = undefined;
  }
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  if (listeners.size === 1) {
    unsubscribe = window.electronAPI?.localDb?.projectAliases?.onChanged?.(() => {
      void refresh();
    });
  }
  if (!getLocalSnapshot() && pendingRevision !== revision) void refresh();
  return () => {
    listeners.delete(fn);
    if (!listeners.size) {
      unsubscribe?.();
      unsubscribe = undefined;
      snapshot = undefined;
      revision++;
    }
  };
}
const NOOP_SUBSCRIBE = () => () => {};

function getLocalSnapshot(): HostProjectAliasesSnapshot | undefined {
  return snapshot?.ownerStamp?.dataOwnerId === getDataOwnerGeneration().dataOwnerId
    ? snapshot
    : undefined;
}

export function useProjectInfo(deviceId: string | null) {
  const local = useSyncExternalStore(
    deviceId ? NOOP_SUBSCRIBE : subscribe,
    () => (deviceId ? undefined : getLocalSnapshot()),
  );
  const remote = useSyncExternalStore(
    deviceId ? remoteProjectAliases.subscribe : NOOP_SUBSCRIBE,
    () => (deviceId ? remoteProjectAliases.getSnapshot().get(deviceId) : undefined),
  );
  return deviceId ? remote : local;
}

export function useAllProjectInfo(): {
  local: HostProjectAliasesSnapshot | undefined;
  remote: ProjectAliasesByDevice;
} {
  const local = useSyncExternalStore(subscribe, getLocalSnapshot);
  const remote = useSyncExternalStore(
    remoteProjectAliases.subscribe,
    remoteProjectAliases.getSnapshot,
  );
  return { local, remote };
}

export async function toggleProjectNotificationsMuted(
  input: { hostKey: string; deviceId: string | null },
  muted: boolean,
  currentSnapshot: HostProjectAliasesSnapshot,
): Promise<void> {
  if (!input.hostKey || !currentSnapshot.ownerStamp) {
    throw new Error('Project settings unavailable');
  }
  const owner = getDataOwnerGeneration();
  const request = {
    projectKey: input.hostKey,
    field: 'notificationsMuted' as const,
    value: muted,
    ...currentSnapshot.ownerStamp,
  };
  if (input.deviceId) {
    await window.electronAPI.deviceLink.invoke(
      input.deviceId,
      PROJECT_SETTINGS_SET_CHANNEL,
      [request],
    );
    if (isDataOwnerGenerationCurrent(owner)) {
      await remoteProjectAliases.refresh(input.deviceId, () => true, true);
    }
    return;
  }
  const next = await window.electronAPI.localDb.projectAliases.updateInfo(request);
  if (next && isDataOwnerGenerationCurrent(owner)) {
    applyLocalProjectInfoSnapshot(next);
  }
}
