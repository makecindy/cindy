import { useEffect, useRef } from 'react';
import {
  isDeterministicRemoteRefusalError,
  isPeerOfflineError,
  isTransientPeerUnreachableError,
  parseSharedTaskPeer,
  sharedTaskHostPeer,
  startSharedTaskListPoller,
  type SharedTaskGuestList,
  type SharedTaskListItem,
} from '@cindy/device-link';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import { useAuth } from '@/contexts/AuthContext';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import type { Session } from '@/lib/ccAgent.types';
import { useIsSecondaryWindowWaitingForAssignment } from '@/lib/secondaryWindow';
import { remoteProjectsStore } from './remoteProjectsStore';
import { bindSharedTaskPushOwner, resetRemoteDataOwnerPushFence } from '@/lib/remoteDataOwnerPushFence';
import {
  clearAllSharedTaskRemoteDisabled,
  clearSharedTaskHostRemoteDisabled,
  clearSharedTaskPeerRemoteDisabled,
  handleSharedTaskHostPresence,
  isSharedTaskPeerRemoteDisabledCoolingDown,
  leaveHiddenSharedTask,
  recordSharedTaskPeerRemoteDisabled,
  recordSharedTaskPeerUnreachable,
  subscribeSharedTaskPeerRecovery,
} from './sharedTaskVisibility';
import { forgetLegacySharedTaskCompletions } from './remoteSessionActivityStore';
import { useRemoteConnectionV2 } from '@/features/remote-connection-v2/useRemoteConnectionV2';
import { isSharedTaskVaultUnreadableError, SHARED_TASK_VAULT_UNREADABLE_RETRY_MS } from './sharedTaskVaultRetry';

const membershipChangedEvent = 'cindy:shared-task-membership-changed';
const accessEndedEvent = 'cindy:shared-task-access-ended';
const IMMEDIATE_RECOVERY_READS = 3;
const RECOVERY_READ_MIN_INTERVAL_MS = 30_000;

export function notifySharedTaskMembershipChanged(): void {
  window.dispatchEvent(new Event(membershipChangedEvent));
}

export function useSharedTaskTasks(): void {
  const { isAuthenticated, dataOwnerId, dataOwnerRecoveryEpoch } = useAuth();
  const ownerGeneration = getDataOwnerGeneration().generation;
  const waitingForAssignment = useIsSecondaryWindowWaitingForAssignment();
  const sharingVaultUnreadable = useRemoteConnectionV2().localCredentialsUnreadable?.sharingVault === true;
  const sharingVaultUnreadableRef = useRef(sharingVaultUnreadable);
  sharingVaultUnreadableRef.current = sharingVaultUnreadable;
  const vaultRetryRef = useRef<{
    owner: ReturnType<typeof getDataOwnerGeneration>;
    retryAt: number;
  } | null>(null);
  const pollerRefreshRef = useRef<(() => void) | null>(null);
  const wasSharingVaultUnreadableRef = useRef(sharingVaultUnreadable);
  useEffect(() => {
    if (!isAuthenticated || waitingForAssignment) return;
    let disposed = false;
    const owner = getDataOwnerGeneration();
    const currentOwner = () => !disposed && isDataOwnerGenerationCurrent(owner);
    const vaultRetry = {
      owner,
      retryAt: sharingVaultUnreadableRef.current
        ? Date.now() + SHARED_TASK_VAULT_UNREADABLE_RETRY_MS
        : 0,
    };
    vaultRetryRef.current = vaultRetry;
    const linked = new Map<string, string>();
    const lostHostSessions = new Map<string, { offlineBackoff: boolean }>();
    const earlyRetryUsed = new Set<string>();
    const recoveryReads = new Map<string, { count: number; at: number }>();
    const recoveryTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const cancelRecoveryTimer = (peer: string) => {
      clearTimeout(recoveryTimers.get(peer));
      recoveryTimers.delete(peer);
    };
    const readRecoveredPeer = (peer: string) => {
      cancelRecoveryTimer(peer);
      const previous = recoveryReads.get(peer);
      const now = Date.now();
      const waitMs = previous && previous.count >= IMMEDIATE_RECOVERY_READS
        ? previous.at + RECOVERY_READ_MIN_INTERVAL_MS - now
        : 0;
      if (waitMs > 0 && waitMs <= RECOVERY_READ_MIN_INTERVAL_MS) {
        recoveryTimers.set(peer, setTimeout(() => {
          if (currentOwner()) readRecoveredPeer(peer);
        }, waitMs));
        return;
      }
      if (!clearSharedTaskHostRemoteDisabled(peer)) return;
      recoveryReads.set(peer, { count: (previous?.count ?? 0) + 1, at: now });
    };
    let activeRead: { peer: string; recovered: boolean } | null = null;
    let bypassNextPoll = false;
    const poll = async ({ fresh }: { fresh: boolean }): Promise<number | null> => {
      if (!currentOwner()) return null;
      if (Date.now() < vaultRetry.retryAt) return null;
      const bypassAllCooldown = bypassNextPoll;
      bypassNextPoll = false;
      try {
        const result = await window.electronAPI.sharedTask.account({
          action: 'list', includePendingGuests: true, ...(fresh ? { fresh: true } : {}),
        }) as SharedTaskGuestList | SharedTaskListItem[];
        if (!currentOwner()) return null;
        vaultRetry.retryAt = 0;
        const sharedTasks = Array.isArray(result) ? result : result.sharedTasks;
        const current = new Set(sharedTasks.map((sharedTask) => sharedTaskHostPeer(sharedTask.sharedTaskId, sharedTask.hostDeviceId)));
        if (!Array.isArray(result)) for (const peer of result.pendingGuestPeers) current.add(peer);
        for (const id of remoteProjectsStore.getAllDeviceIds()) {
          if (!parseSharedTaskPeer(id) || current.has(id)) continue;
          linked.delete(id);
          lostHostSessions.delete(id);
          resetRemoteDataOwnerPushFence(id);
          remoteProjectsStore.removeDevice(id);
          void window.electronAPI.deviceLink.closeLink(id);
        }
        for (const id of earlyRetryUsed) if (!current.has(id)) earlyRetryUsed.delete(id);
        for (const id of recoveryReads.keys()) {
          if (current.has(id)) continue;
          recoveryReads.delete(id);
          cancelRecoveryTimer(id);
        }
        for (const sharedTask of sharedTasks) {
          if (!currentOwner()) return null;
          const peer = sharedTaskHostPeer(sharedTask.sharedTaskId, sharedTask.hostDeviceId);
          const read = { peer, recovered: false };
          try {
            const known = remoteProjectsStore.getDeviceSessions(peer).find(session => session.id === sharedTask.sessionId);
            if (!CINDY_MAKE_ENABLED && (isCindyMakeSource(known?.source) || isCindyMakeSource(sharedTask.sessionSource))) {
              await leaveHiddenSharedTask(sharedTask, currentOwner);
              linked.delete(peer);
              continue;
            }
            if (!bypassAllCooldown && isSharedTaskPeerRemoteDisabledCoolingDown(peer)) {
              remoteProjectsStore.markDeviceDisconnected(peer);
              continue;
            }
            activeRead = read;
            bindSharedTaskPushOwner(peer, sharedTask.ownerAccountId);
            if (!linked.has(peer)) {
              await window.electronAPI.deviceLink.openLink(peer);
              if (!currentOwner()) return null;
              await window.electronAPI.deviceLink.subscribe(peer, ['session:' + sharedTask.sessionId]);
              if (!currentOwner()) return null;
              linked.set(peer, sharedTask.sessionId);
            }
            const session = await window.electronAPI.deviceLink.invoke(peer, 'local-db:sessions:get', [sharedTask.sessionId]) as Session;
            if (!currentOwner()) return null;
            if (session?.id !== sharedTask.sessionId) throw new Error('SharedTask task mismatch');
            lostHostSessions.delete(peer);
            earlyRetryUsed.delete(peer);
            recoveryReads.delete(peer);
            cancelRecoveryTimer(peer);
            clearSharedTaskPeerRemoteDisabled(peer);
            if (!CINDY_MAKE_ENABLED && isCindyMakeSource(session.source)) {
              await leaveHiddenSharedTask(sharedTask, currentOwner);
              linked.delete(peer);
              continue;
            }
            remoteProjectsStore.setDeviceSessions(peer, sharedTask.title, [session]);
          } catch (error) {
            if (!currentOwner()) return null;
            const lostHost = lostHostSessions.get(peer);
            const peerOffline = isPeerOfflineError(error);
            const peerUnreachable = isTransientPeerUnreachableError(error);
            const offlineBackoff = !!lostHost && peerOffline;
            if (lostHost) lostHost.offlineBackoff = offlineBackoff;
            if (isDeterministicRemoteRefusalError(error)) {
              linked.delete(peer);
              cancelRecoveryTimer(peer);
              recordSharedTaskPeerRemoteDisabled(peer);
            } else if (read.recovered && (peerOffline || peerUnreachable) && !earlyRetryUsed.has(peer)) {
              earlyRetryUsed.add(peer);
              clearSharedTaskHostRemoteDisabled(peer);
            } else if (offlineBackoff || peerUnreachable) {
              cancelRecoveryTimer(peer);
              recordSharedTaskPeerUnreachable(peer);
            }
            remoteProjectsStore.markDeviceDisconnected(peer);
          } finally {
            activeRead = null;
          }
        }
        return sharedTasks.length;
      } catch (error) {
        if (!currentOwner()) return null;
        if (sharingVaultUnreadableRef.current && isSharedTaskVaultUnreadableError(error)) {
          vaultRetry.retryAt = Date.now() + SHARED_TASK_VAULT_UNREADABLE_RETRY_MS;
        }
        return null;
      }
    };
    const poller = startSharedTaskListPoller({ poll, isVisible: () => document.visibilityState !== 'hidden' });
    pollerRefreshRef.current = () => poller.refresh();
    const refresh = () => poller.refresh();
    const refreshMembershipChanged = () => {
      bypassNextPoll = true;
      poller.refresh();
    };
    const visibilityChanged = () => poller.visibilityChanged();
    document.addEventListener('visibilitychange', visibilityChanged);
    window.addEventListener(membershipChangedEvent, refreshMembershipChanged);
    window.addEventListener(accessEndedEvent, refreshMembershipChanged);
    const offRecovery = subscribeSharedTaskPeerRecovery(() => {
      if (currentOwner()) refresh();
    });
    const offStatus = window.electronAPI.deviceLink.onStatusChanged((state) => {
      if (state.status === 'online') {
        clearAllSharedTaskRemoteDisabled();
        refresh();
      }
    });
    const offPresence = window.electronAPI.deviceLink.onPresenceChanged?.((snap) => {
      if (currentOwner()) handleSharedTaskHostPresence(snap);
    });
    const forgetReadCompletion = ({ deviceId }: { deviceId: string }) => {
      if (currentOwner()) forgetLegacySharedTaskCompletions(deviceId);
    };
    const markActiveRead = (deviceId: string, recovered: boolean): boolean => {
      if (activeRead?.peer !== deviceId) return false;
      activeRead.recovered = recovered;
      return true;
    };
    const handlePeerReset = ({ deviceId }: { deviceId: string }) => {
      if (currentOwner()) markActiveRead(deviceId, false);
      forgetReadCompletion({ deviceId });
    };
    const handlePeerReopened = ({ deviceId }: { deviceId: string }) => {
      if (!currentOwner()) return;
      forgetLegacySharedTaskCompletions(deviceId);
      lostHostSessions.delete(deviceId);
      if (markActiveRead(deviceId, true)) clearSharedTaskHostRemoteDisabled(deviceId);
      else readRecoveredPeer(deviceId);
    };
    const offHostSession = window.electronAPI.deviceLink.onSharedTaskHostSession?.(({ deviceId, connected }) => {
      if (!currentOwner()) return;
      if (!connected) {
        markActiveRead(deviceId, false);
        cancelRecoveryTimer(deviceId);
        if (!lostHostSessions.has(deviceId)) lostHostSessions.set(deviceId, { offlineBackoff: false });
        return;
      }
      lostHostSessions.delete(deviceId);
      if (!markActiveRead(deviceId, true)) readRecoveredPeer(deviceId);
    });
    const offPeerReset = window.electronAPI.deviceLink.onPeerLinkReset?.(handlePeerReset);
    const offPeerReopened = window.electronAPI.deviceLink.onPeerLinkReopened?.(handlePeerReopened);
    return () => {
      disposed = true;
      if (vaultRetryRef.current === vaultRetry) vaultRetryRef.current = null;
      pollerRefreshRef.current = null;
      for (const [peer, timer] of recoveryTimers) {
        clearTimeout(timer);
        if (isDataOwnerGenerationCurrent(owner)) clearSharedTaskPeerRemoteDisabled(peer);
      }
      poller.dispose();
      document.removeEventListener('visibilitychange', visibilityChanged);
      window.removeEventListener(membershipChangedEvent, refreshMembershipChanged);
      window.removeEventListener(accessEndedEvent, refreshMembershipChanged);
      offRecovery();
      offStatus();
      offPresence?.();
      offPeerReset?.();
      offPeerReopened?.();
      offHostSession?.();
      for (const [peer, { offlineBackoff }] of lostHostSessions) {
        if (!isDataOwnerGenerationCurrent(owner)) break;
        if (offlineBackoff) clearSharedTaskPeerRemoteDisabled(peer);
      }
      for (const [peer, sessionId] of linked) {
        if (!isDataOwnerGenerationCurrent(owner)) break;
        void window.electronAPI.deviceLink.unsubscribe(peer, ['session:' + sessionId]).catch(() => undefined);
        remoteProjectsStore.removeDevice(peer);
        resetRemoteDataOwnerPushFence(peer);
      }
    };
  }, [dataOwnerId, ownerGeneration, dataOwnerRecoveryEpoch, isAuthenticated, waitingForAssignment]);
  useEffect(() => {
    const retry = vaultRetryRef.current;
    if (sharingVaultUnreadable) {
      wasSharingVaultUnreadableRef.current = true;
      if (retry && isDataOwnerGenerationCurrent(retry.owner)) {
        retry.retryAt = Math.max(
          retry.retryAt,
          Date.now() + SHARED_TASK_VAULT_UNREADABLE_RETRY_MS,
        );
      }
      return;
    }
    const wasUnreadable = wasSharingVaultUnreadableRef.current;
    wasSharingVaultUnreadableRef.current = false;
    if (!wasUnreadable) return;
    if (retry && isDataOwnerGenerationCurrent(retry.owner)) {
      retry.retryAt = 0;
      pollerRefreshRef.current?.();
    }
  }, [sharingVaultUnreadable]);
}
