import {
  isDeterministicRemoteRefusalError,
  sharedTaskHostPeer,
  type RemoteDisabledPeerCooldown,
  type SharedTaskListItem,
} from '@cindy/device-link';
import { filterCindyMakeSharedTasks } from '@cindy/maker-shared/cindy-make-feature';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import type { RemoteSession } from '@/session/types';
import { markDeviceAccessRevoked } from './accessRevoked';
import type { useDeviceLink } from './DeviceLinkContext';

const MAX_CONFIRMED_SOURCE_ENTRIES = 512;

function rememberSource(
  cache: Map<string, string | null> | undefined,
  peer: string,
  sessionId: string,
  source: string | null | undefined,
): void {
  if (!cache) return;
  const key = `${peer}\0${sessionId}`;
  if (cache.has(key)) cache.delete(key);
  cache.set(key, source ?? null);
  while (cache.size > MAX_CONFIRMED_SOURCE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export async function leaveHiddenSharedTask(
  task: SharedTaskListItem,
  closeLink: ReturnType<typeof useDeviceLink>['closeLink'],
  leave: (sharedTaskId: string) => Promise<unknown>,
  isCurrent: () => boolean,
) {
  if (!isCurrent()) return;
  await leave(task.sharedTaskId);
  if (!isCurrent()) return;
  const peer = sharedTaskHostPeer(task.sharedTaskId, task.hostDeviceId);
  markDeviceAccessRevoked(peer);
  closeLink(peer);
  remoteSessionStore.removeDevice(peer);
}

export function filterVisibleSharedTasks(
  tasks: readonly SharedTaskListItem[],
  ownerAccountId: string | null,
  link: Pick<ReturnType<typeof useDeviceLink>, 'openLink' | 'invoke' | 'closeLink'>,
  isCurrent: () => boolean,
  leave: (sharedTaskId: string) => Promise<unknown>,
  options?: {
    cooldown?: RemoteDisabledPeerCooldown;
    bypassRemoteDisabledCooldown?: boolean;
    sourceCache?: Map<string, string | null>;
    getPresenceAvailability?: (deviceId: string) => boolean | null;
  },
) {
  const deviceId = (task: SharedTaskListItem) => task.ownerAccountId === ownerAccountId
    ? task.hostDeviceId : sharedTaskHostPeer(task.sharedTaskId, task.hostDeviceId);
  return filterCindyMakeSharedTasks(tasks, {
    isCurrent,
    onHiddenTask: task => task.ownerAccountId === ownerAccountId
      ? Promise.resolve() : leaveHiddenSharedTask(task, link.closeLink, leave, isCurrent),
    onHiddenTaskError: () => mobileDebugLog('warn', 'device-link', 'Hidden shared task membership cleanup failed; will retry on refresh'),
    knownSession: task => {
      const peer = deviceId(task);
      const mirrored = remoteSessionStore.getSessions().find(session =>
        session.id === task.sessionId && session.deviceLinkDeviceId === peer);
      if (mirrored) {
        rememberSource(options?.sourceCache, peer, task.sessionId, mirrored.source);
        return mirrored;
      }
      const key = `${peer}\0${task.sessionId}`;
      if (options?.sourceCache?.has(key)) {
        return { id: task.sessionId, source: options.sourceCache.get(key) };
      }
      return undefined;
    },
    readSession: async task => {
      const peer = deviceId(task);
      const isSameAccountOwned = task.ownerAccountId === ownerAccountId;
      if (!options?.bypassRemoteDisabledCooldown) {
        if (isSameAccountOwned && options?.getPresenceAvailability?.(peer) === false) {
          return null;
        }
        if (options?.cooldown?.shouldSkip(peer)) {
          return null;
        }
      }
      try {
        if (!isSameAccountOwned) {
          await link.openLink(peer);
          if (!isCurrent()) return null;
        }
        const session = await link.invoke<RemoteSession | null>(peer, 'local-db:sessions:get', [task.sessionId]);
        if (isCurrent()) {
          options?.cooldown?.recordReachable(peer);
          if (session) rememberSource(options?.sourceCache, peer, task.sessionId, session.source);
        }
        return session;
      } catch (error) {
        if (isCurrent() && isDeterministicRemoteRefusalError(error)) {
          options?.cooldown?.recordDisabled(peer);
        }
        throw error;
      }
    },
  });
}
