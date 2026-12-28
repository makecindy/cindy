import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { readCompanionTask } from './companionTaskReads';
import { remoteSessionStore } from './remoteSessionStore';
import { captureSideChatsCacheScope, isSideChatsCacheScopeCurrent } from './sideChatsCache';
import type { RemoteSession } from './types';

export function observeUnlistedSideChats(invoke: RemoteInvoke, isTarget: (id: string) => boolean) {
  let active = true;
  let requested = new Map<string, string>();
  const refresh = () => {
    const previous = requested;
    requested = remoteSessionStore.unlistedRunningSessions();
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
      const current = () => active && isTarget(deviceId) && isSideChatsCacheScopeCurrent(scope)
        && !remoteSessionStore.getSessionDeviceId(id) && remoteSessionStore.isSessionRunning(id, deviceId);
      const key = JSON.stringify(['side-chat', deviceId, scope.owner.generation, scope.relayGeneration]);
      void readCompanionTask(key, deviceId, id, invoke, current).then(value => {
        const row = value as RemoteSession | null;
        if (current() && row?.id === id) {
          remoteSessionStore.updateInBackground(() => remoteSessionStore.addRunningSideChat(deviceId, row));
        }
      }).catch(() => undefined);
    }
  };
  const unsubscribe = remoteSessionStore.subscribeHomeList(refresh);
  refresh();
  return () => { active = false; unsubscribe(); };
}
