import { useSyncExternalStore } from 'react';
import type { HostProjectAliasesSnapshot } from '@cindy/maker-shared/project-alias-sync';
import { remoteProjectAliases } from '../../device-link/remoteProjectAliases';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';

let snapshot: HostProjectAliasesSnapshot | undefined;
const listeners = new Set<() => void>();
let unsubscribe: (() => void) | undefined;
let revision = 0;
async function refresh() {
  const currentRevision = ++revision;
  const owner = getDataOwnerGeneration();
  try {
    const projectAliases = window.electronAPI?.localDb?.projectAliases;
    if (!projectAliases) return;
    const next = await projectAliases.snapshot();
    if (currentRevision !== revision || !isDataOwnerGenerationCurrent(owner)) return;
    snapshot = next;
    listeners.forEach((fn) => fn());
  } catch {
    /* The editor reports unavailable; a list keeps its last accepted image. */
  }
}
function subscribe(fn: () => void) {
  listeners.add(fn);
  if (listeners.size === 1) {
    const projectAliases = window.electronAPI?.localDb?.projectAliases;
    if (projectAliases) {
      unsubscribe = projectAliases.onChanged(() => {
        void refresh();
      });
      void refresh();
    }
  }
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

export function useProjectInfo(deviceId: string | null) {
  const local = useSyncExternalStore(
    deviceId ? NOOP_SUBSCRIBE : subscribe,
    () =>
      deviceId
        ? undefined
        : snapshot?.ownerStamp?.dataOwnerId === getDataOwnerGeneration().dataOwnerId
          ? snapshot
          : undefined,
  );
  const remote = useSyncExternalStore(
    deviceId ? remoteProjectAliases.subscribe : NOOP_SUBSCRIBE,
    () => (deviceId ? remoteProjectAliases.getSnapshot().get(deviceId) : undefined),
  );
  return deviceId ? remote : local;
}
