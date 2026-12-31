import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { readCompanionTask } from './companionTaskReads';
import { remoteSessionStore } from './remoteSessionStore';
import { captureSideChatsCacheScope, isSideChatsCacheScopeCurrent, type SideChatsCacheScope } from './sideChatsCache';
import type { RemoteSession } from './types';

function sameDevice(left: string, right: string): boolean {
  if (left === right) return true;
  const canonicalLeft = remoteSessionStore.resolveCanonicalDeviceId(left);
  return !!canonicalLeft && canonicalLeft === remoteSessionStore.resolveCanonicalDeviceId(right);
}

export function observeDeviceSideChats(invoke: RemoteInvoke, deviceId: string) {
  return observeUnlistedSideChats(invoke, id => sameDevice(id, deviceId));
}

export function observeUnlistedSideChats(invoke: RemoteInvoke, isTarget: (id: string) => boolean) {
  let active = true;
  let requested = new Map<string, string>();
  const deferred = new Map<string, { deviceId: string; scope: SideChatsCacheScope; row: RemoteSession }>();
  const pending = new Map<string, Set<{ deviceId: string; cancelled: boolean }>>();
  const refresh = () => {
    const previous = requested;
    requested = remoteSessionStore.unlistedRunningSessions();
    const ready: Array<{ deviceId: string; row: RemoteSession }> = [];
    for (const [id, entry] of deferred) {
      if (!isSideChatsCacheScopeCurrent(entry.scope)) {
        deferred.delete(id);
        previous.delete(id);
        continue;
      }
      if (requested.get(id) !== entry.deviceId || !isTarget(entry.deviceId)
        || !remoteSessionStore.isSessionRunning(id, entry.deviceId)) {
        deferred.delete(id);
        continue;
      }
      if (entry.row.parentSessionId && remoteSessionStore.getSessionDeviceId(entry.row.parentSessionId)) {
        deferred.delete(id);
        ready.push({ deviceId: entry.deviceId, row: entry.row });
      }
    }
    if (ready.length) {
      remoteSessionStore.updateInBackground(() => {
        for (const item of ready) remoteSessionStore.addRunningSideChat(item.deviceId, item.row);
      });
      requested = remoteSessionStore.unlistedRunningSessions();
    }
    for (const [id, deviceId] of requested) {
      if (!isTarget(deviceId)) {
        requested.delete(id);
        continue;
      }
      if (previous.get(id) === deviceId) continue;
      const scope = captureSideChatsCacheScope(deviceId);
      if (!scope) {
        requested.delete(id);
        continue;
      }
      const attempt = { deviceId, cancelled: false };
      let attempts = pending.get(id);
      if (!attempts) {
        attempts = new Set();
        pending.set(id, attempts);
      }
      attempts.add(attempt);
      const current = () => active && !attempt.cancelled && isTarget(deviceId) && isSideChatsCacheScopeCurrent(scope)
        && !remoteSessionStore.getSessionDeviceId(id) && remoteSessionStore.isSessionRunning(id, deviceId);
      const key = JSON.stringify(['side-chat', deviceId, scope.owner.generation, scope.relayGeneration]);
      void readCompanionTask(key, deviceId, id, invoke, current).then(value => {
        const row = value as RemoteSession | null;
        if (!current()) {
          if (!attempt.cancelled && requested.get(id) === deviceId && isSideChatsCacheScopeCurrent(scope)) {
            requested.delete(id);
          }
          return;
        }
        if (row?.id === id) {
          remoteSessionStore.updateInBackground(() => remoteSessionStore.addRunningSideChat(deviceId, row));
          if (row.source === 'side-chat' && row.status === 'active' && !row.sideChatPromoted && row.parentSessionId
            && !remoteSessionStore.getSessionDeviceId(id) && !remoteSessionStore.getSessionDeviceId(row.parentSessionId)) {
            deferred.set(id, { deviceId, scope, row });
          }
        }
      }).catch(() => {
        if (!attempt.cancelled && requested.get(id) === deviceId && isSideChatsCacheScopeCurrent(scope)) {
          requested.delete(id);
        }
      }).finally(() => {
        attempts.delete(attempt);
        if (attempts.size === 0) pending.delete(id);
      });
    }
  };
  const unsubscribeInvalidation = remoteSessionStore.onSideChatDiscoveryInvalidated((deviceId, id, reason) => {
    const entry = deferred.get(id);
    if (entry && sameDevice(entry.deviceId, deviceId)) deferred.delete(id);
    const requestedDeviceId = requested.get(id);
    if (reason === 'removed' && requestedDeviceId && sameDevice(requestedDeviceId, deviceId)) requested.delete(id);
    for (const attempt of pending.get(id) ?? []) {
      if (sameDevice(attempt.deviceId, deviceId)) attempt.cancelled = true;
    }
  });
  const unsubscribe = remoteSessionStore.subscribeHomeList(refresh);
  refresh();
  return () => { active = false; deferred.clear(); pending.clear(); unsubscribeInvalidation(); unsubscribe(); };
}
