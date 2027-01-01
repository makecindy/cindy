import { useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import {
  isDeterministicRemoteRefusalError,
  isPeerOfflineError,
  isTransientPeerUnreachableError,
  parseSharedTaskPeer,
  RemoteDisabledPeerCooldown,
  sharedTaskHostPeer,
  startSharedTaskListPoller,
  type SharedTaskListItem,
} from '@cindy/device-link';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import type { RemoteSession } from '@/session/types';
import { useDeviceLinkSharedTaskState } from './deviceLinkStateStore';
import { useDeviceLinkActions } from './useDeviceLinkActions';
import { useSharedTaskApi } from './useSharedTaskApi';
import { endSharedTaskAccess } from './remoteAccessTargets';
import { filterVisibleSharedTasks, leaveHiddenSharedTask } from './sharedTaskVisibility';
import { forgetSharedTaskHostSessions, isSharedTaskHostSessionLost, onSharedTaskHostSessionReady, onSharedTaskHostSessionsReset } from './sharedTaskHostSession';
import { onSharedTaskListRefresh, onSharedTaskMembershipChanged } from './sharedTaskMembershipSignal';

type SharedTaskList = Awaited<ReturnType<ReturnType<typeof useSharedTaskApi>['list']>>;

function isShareRemoved(list: SharedTaskList, sharedTaskId: string): boolean {
  return !list.authorityIncomplete && !list.unavailableSharedTaskIds?.includes(sharedTaskId)
    && !list.some(task => task.sharedTaskId === sharedTaskId);
}

export function useSharedTasks(): readonly SharedTaskListItem[] {
  const { accountGeneration, isAuthenticated } = useAuth();
  const api = useSharedTaskApi();
  const { openLink, closeLink, invoke, getPresenceAvailability, readDeviceList } = useDeviceLinkActions();
  const { status: primaryStatus, sharedTaskAvailable, sharedTaskConnection } = useDeviceLinkSharedTaskState();
  const status = sharedTaskConnection?.status ?? primaryStatus;
  const knownShares = useRef(new Set<string>());
  const [owned, setOwned] = useState<{ owner: ReturnType<typeof getMobileAuthOwner>; tasks: SharedTaskListItem[] } | null>(null);
  useEffect(() => onSharedTaskListRefresh(() => { void api.retryHost?.(); }), [api]);
  useEffect(() => {
    if (!isAuthenticated || status !== 'online' || sharedTaskAvailable !== true) {
      setOwned(null);
      return;
    }
    const owner = getMobileAuthOwner();
    let disposed = false;
    const current = () => !disposed && isMobileAuthOwnerCurrent(owner);
    const remoteDisabledCooldown = new RemoteDisabledPeerCooldown();
    const sourceCache = new Map<string, string | null>();
    const offlineHosts = new Set<string>();
    let readingPeer: string | null = null;
    let bypassNextPoll = false;
    let membershipVersion = 0;
    const poll = async (): Promise<number | null> => {
      if (!current()) return null;
      const bypassCooldown = bypassNextPoll;
      bypassNextPoll = false;
      const listedVersion = membershipVersion;
      const latest = () => current() && listedVersion === membershipVersion;
      try {
        const all = await api.list();
        if (!latest()) return null;
        const visibleOwned = await filterVisibleSharedTasks(
          all.filter(task => task.ownerAccountId === owner.accountId),
          owner.accountId,
          { openLink, closeLink, invoke },
          current,
          api.leave,
          {
            cooldown: remoteDisabledCooldown,
            bypassRemoteDisabledCooldown: bypassCooldown,
            sourceCache,
            getPresenceAvailability,
          },
        );
        if (!latest()) return null;
        const directory = readDeviceList
          ? await readDeviceList().catch(() => null)
          : null;
        if (!latest()) return null;
        const liveHosts = directory && !directory.stale && !directory.partial
          ? new Set(directory.devices.map(device => device.deviceId))
          : null;
        setOwned({
          owner,
          tasks: liveHosts
            ? visibleOwned.filter(task => liveHosts.has(task.hostDeviceId))
            : visibleOwned,
        });
        const tasks = all.filter(task => task.ownerAccountId !== owner.accountId);
        const peers = new Set(tasks.map((task) => sharedTaskHostPeer(task.sharedTaskId, task.hostDeviceId)));
        const isGone = (peer: string) => !peers.has(peer) && !all.authorityIncomplete
          && !all.unavailableSharedTaskIds?.includes(parseSharedTaskPeer(peer)?.sharedTaskId ?? '');
        forgetSharedTaskHostSessions(isGone);
        for (const peer of offlineHosts) {
          if (!isGone(peer)) continue;
          offlineHosts.delete(peer);
          remoteDisabledCooldown.recordReachable(peer);
        }
        for (const task of remoteSessionStore.getSessions()) {
          const peer = task.deviceLinkDeviceId;
          const share = peer ? parseSharedTaskPeer(peer) : null;
          if (share) knownShares.current.add(share.sharedTaskId);
          if (peer && share && !peers.has(peer) && !all.pendingGuestPeers?.has(peer)) {
            closeLink(peer);
            remoteSessionStore.removeDevice(peer);
          }
        }
        for (const sharedTaskId of knownShares.current) {
          if (!isShareRemoved(all, sharedTaskId)) continue;
          endSharedTaskAccess(sharedTaskId);
          knownShares.current.delete(sharedTaskId);
        }
        for (const task of tasks) {
          if (!latest()) return null;
          const peer = sharedTaskHostPeer(task.sharedTaskId, task.hostDeviceId);
          try {
            if (!CINDY_MAKE_ENABLED && isCindyMakeSource(task.sessionSource)) {
              await leaveHiddenSharedTask(task, closeLink, api.leave, current);
              continue;
            }
            const known = remoteSessionStore.getSessions().find(session => session.id === task.sessionId && session.deviceLinkDeviceId === peer);
            if (!CINDY_MAKE_ENABLED && isCindyMakeSource(known?.source)) {
              await leaveHiddenSharedTask(task, closeLink, api.leave, current);
              continue;
            }
            if (!bypassCooldown && remoteDisabledCooldown.shouldSkip(peer)) {
              continue;
            }
            readingPeer = peer;
            await openLink(peer);
            if (!latest()) return null;
            const session = await invoke<RemoteSession>(peer, 'local-db:sessions:get', [task.sessionId]);
            if (!latest()) return null;
            if (session.id !== task.sessionId) continue;
            offlineHosts.delete(peer);
            remoteDisabledCooldown.recordReachable(peer);
            if (!CINDY_MAKE_ENABLED && isCindyMakeSource(session.source)) {
              await leaveHiddenSharedTask(task, closeLink, api.leave, current);
              continue;
            }
            remoteSessionStore.setDeviceSessions(peer, task.title, [session]);
          } catch (error) {
            if (!latest()) return null;
            if (isDeterministicRemoteRefusalError(error)) {
              offlineHosts.delete(peer);
              remoteDisabledCooldown.recordDisabled(peer);
            } else if (isSharedTaskHostSessionLost(peer)
              && (isPeerOfflineError(error) || isTransientPeerUnreachableError(error))) {
              offlineHosts.add(peer);
              remoteDisabledCooldown.recordUnreachable(peer);
            }
          } finally {
            readingPeer = null;
          }
        }
        return all.length;
      } catch {
        if (current()) setOwned(null);
        return null;
      }
    };
    const poller = startSharedTaskListPoller({ poll, isVisible: () => AppState.currentState === 'active' });
    const refreshNow = () => {
      bypassNextPoll = true;
      poller.refresh();
    };
    const offMembership = onSharedTaskMembershipChanged(() => {
      membershipVersion += 1;
      refreshNow();
    });
    const offRefresh = onSharedTaskListRefresh(refreshNow);
    const offHostSession = onSharedTaskHostSessionReady(peer => {
      if (!current() || !offlineHosts.delete(peer)) return;
      remoteDisabledCooldown.recordReachable(peer);
      if (readingPeer !== peer) poller.refresh();
    });
    const offHostReset = onSharedTaskHostSessionsReset(() => {
      for (const peer of offlineHosts) remoteDisabledCooldown.recordReachable(peer);
      offlineHosts.clear();
    });
    const subscription = AppState.addEventListener('change', () => poller.visibilityChanged());
    return () => {
      disposed = true;
      poller.dispose();
      offMembership();
      offRefresh();
      offHostSession();
      offHostReset();
      subscription.remove();
    };
  }, [accountGeneration, api, closeLink, getPresenceAvailability, invoke, isAuthenticated, openLink, readDeviceList, sharedTaskAvailable, status]);
  return isAuthenticated && owned && isMobileAuthOwnerCurrent(owned.owner) ? owned.tasks : [];
}
