import { useEffect, useId, useMemo, useState } from 'react';
import {
  isDeterministicRemoteRefusalError,
  isRemoteDisabledError,
  isScopedPeer,
} from '@cindy/device-link';

import type { Session } from '@/lib/ccAgent.types';
import type {
  GitContextDirSource,
  GitContextSnapshot,
  GitHeadInfo,
  SessionGitDirResult,
  SessionPrRef,
  PrStatusResult,
} from '@/lib/gitContext.types';
import { useWorktreeForSession } from '@/contexts/WorktreeContext';
import { usePrActions, usePrRefsForSession, usePrStatuses } from '@/contexts/PrRefsContext';
import {
  isRemoteDeviceMarkedDisconnected,
  remoteProjectsStore,
} from '@/features/device-link/remoteProjectsStore';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import { getNativeWindowHidden, isWindowHidden } from '@/lib/hiddenAnimationGate';
import { MAX_STATUS_QUERIES, PR_STATUS_REFRESH_INTERVAL_MS, prStatusKey } from '@/lib/prStatus';
import { isGitPermissionDenied } from '@/lib/remotePrReadGate';
import { createLogger } from '@/lib/logger';
import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useIsSecondaryWindowWaitingForAssignment } from '@/lib/secondaryWindow';
import { extractIpcError, extractRemoteOptionalReadMiss } from '@/utils/ipcError';

const log = createLogger('useSessionGitContext');

export { MAX_STATUS_QUERIES, PR_STATUS_REFRESH_INTERVAL_MS, prStatusKey } from '@/lib/prStatus';

const DIR_RERESOLVE_INTERVAL_MS = 60_000;
const MAX_FAILURE_BACKOFF_MS = 15 * 60_000;

const EMPTY_REFS: SessionPrRef[] = [];
const GET_FOR_SESSION_CHANNEL = 'git-context:get-for-session';

function classifyDeterministicRemoteRefusal(
  err: unknown,
): 'local-control' | 'access-revoked' | 'remote-disabled' | null {
  if (isGitPermissionDenied(err)) return 'access-revoked';
  if (!isDeterministicRemoteRefusalError(err)) return null;
  const code = extractIpcError(err)?.code;
  if (code === 'DEVICE_LINK_CONTROL_DISABLED') return 'local-control';
  if (code === 'DEVICE_LINK_ACCESS_REVOKED') return 'access-revoked';
  if (code === 'DEVICE_LINK_REMOTE_DISABLED' || isRemoteDisabledError(err)) return 'remote-disabled';
  const text = err instanceof Error ? err.message : String(err ?? '');
  if (text.includes('CONTROL_DISABLED')) return 'local-control';
  if (text.includes('ACCESS_REVOKED')) return 'access-revoked';
  return 'remote-disabled';
}

function nextPollDelayMs(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return DIR_RERESOLVE_INTERVAL_MS;
  return Math.min(
    MAX_FAILURE_BACKOFF_MS,
    DIR_RERESOLVE_INTERVAL_MS * 2 ** Math.min(consecutiveFailures, 4),
  );
}

interface ResolvedBranch {
  head: GitHeadInfo | null;
  branchSource: GitContextDirSource;
}

const LAST_BRANCH_LIMIT = 64;
const lastBranchBySession = new Map<string, ResolvedBranch>();
subscribeDataOwnerGeneration(() => {
  lastBranchBySession.clear();
});

function rememberBranch(sessionId: string, value: ResolvedBranch): void {
  lastBranchBySession.delete(sessionId);
  if (!value.head && !value.branchSource) return;
  lastBranchBySession.set(sessionId, value);
  if (lastBranchBySession.size > LAST_BRANCH_LIMIT) {
    const oldest = lastBranchBySession.keys().next().value;
    if (oldest !== undefined) lastBranchBySession.delete(oldest);
  }
}

async function invokeRemoteGitContext<T>(
  deviceId: string,
  channel: string,
  args: unknown[],
  background: boolean,
): Promise<T> {
  const link = window.electronAPI?.deviceLink;
  if (!link) throw new Error('[DEVICE_LINK_NOT_CONNECTED] device-link unavailable');
  return (
    background
      ? await link.invoke(deviceId, channel, args, { background: true })
      : await link.invoke(deviceId, channel, args)
  ) as T;
}

export interface SessionGitContext {
  head: GitHeadInfo | null;
  branchSource: GitContextDirSource;
  prRefs: SessionPrRef[];
  prStatuses: Map<string, PrStatusResult>;
}

export function useSessionGitContext(session: Session): SessionGitContext {
  const sessionId = session.id;
  const watchConsumer = useId();
  const waitingForAssignment = useIsSecondaryWindowWaitingForAssignment();
  const worktreeMeta = useWorktreeForSession(sessionId);
  const deviceLinkDeviceId =
    session.deviceLinkDeviceId ?? getStickySessionDeviceId(sessionId) ?? null;
  const remoteHostId = session.remoteHostId ?? null;
  const scoped = isScopedPeer(deviceLinkDeviceId);
  const isDeviceLinkSession = Boolean(deviceLinkDeviceId);
  const isSshSession = Boolean(remoteHostId) && !isDeviceLinkSession;
  const isLocalSession = !isDeviceLinkSession && !isSshSession;
  const workingDir = session.workingDir ?? null;
  const worktreePath = isLocalSession
    ? (worktreeMeta?.path ?? null)
    : (session.worktreePath ?? null);

  const [resolved, setResolved] = useState<{ sessionId: string } & ResolvedBranch>(() => ({
    sessionId,
    head: lastBranchBySession.get(sessionId)?.head ?? null,
    branchSource: lastBranchBySession.get(sessionId)?.branchSource ?? null,
  }));
  const current =
    resolved.sessionId === sessionId
      ? resolved
      : (lastBranchBySession.get(sessionId) ?? { head: null, branchSource: null });
  const { head, branchSource } = current;

  useEffect(() => {
    if (waitingForAssignment || scoped) return;
    const publish = (next: ResolvedBranch) => {
      rememberBranch(sessionId, next);
      setResolved({ sessionId, ...next });
    };
    let cancelled = false;
    let inFlight = false;
    let focusPending = false;
    let resolveGen = 0;
    let recoveryEpoch = 0;
    let consecutiveFailures = 0;
    let nextRetryAt = 0;
    let hasAttempted = false;
    let channelUnsupported = false;
    let localControlDisabled = false;
    let accessRevoked = false;
    let remoteControlDisabled = false;
    let peerKnownOffline = false;
    let peerKnownUnresponsive = false;
    let relayKnownOffline = false;
    let ownershipStandby = false;
    let lastPresenceOnline: boolean | null = null;
    let lastPresenceRemoteControlEnabled: boolean | null = null;
    let lastPresenceVersion: string | undefined;
    let lastRelayStatus: 'stopped' | 'connecting' | 'online' | null = null;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let nativeWindowHidden: boolean | undefined = getNativeWindowHidden();
    const watchedRef: { current: string | null } = { current: null };
    const pendingPush: { current: GitContextSnapshot | null } = { current: null };
    let lastSource: GitContextDirSource = lastBranchBySession.get(sessionId)?.branchSource ?? null;

    const clearTimer = () => {
      if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
    };

    const isVisible = () =>
      (typeof document === 'undefined' ||
        (!document.hidden && document.visibilityState !== 'hidden')) &&
      !(nativeWindowHidden ?? isWindowHidden());

    const isRemoteReachable = () => {
      if (!isDeviceLinkSession || !deviceLinkDeviceId) return true;
      if (
        channelUnsupported ||
        localControlDisabled ||
        accessRevoked ||
        remoteControlDisabled ||
        peerKnownOffline ||
        peerKnownUnresponsive ||
        relayKnownOffline ||
        ownershipStandby
      ) {
        return false;
      }
      if (isRemoteDeviceMarkedDisconnected(deviceLinkDeviceId)) return false;
      if (unresponsiveDevicesStore.has(deviceLinkDeviceId)) return false;
      return true;
    };

    const unsubscribe = isLocalSession
      ? window.electronAPI.gitContext.onChanged((snapshot) => {
          if (watchedRef.current === null) {
            pendingPush.current = snapshot;
            return;
          }
          if (snapshot.workdir === watchedRef.current) {
            publish({ head: snapshot.head, branchSource: lastSource });
          }
        })
      : () => undefined;

    const scheduleNext = (delayOverrideMs?: number) => {
      clearTimer();
      if (cancelled || inFlight || !isVisible() || !isRemoteReachable()) return;
      const delayMs =
        delayOverrideMs !== undefined
          ? Math.max(0, delayOverrideMs)
          : nextPollDelayMs(consecutiveFailures);
      pollTimer = setTimeout(() => {
        pollTimer = null;
        if (cancelled || !isVisible() || !isRemoteReachable()) return;
        void resolveAndWatch({ background: true });
      }, delayMs);
    };

    const resolveAndWatch = async ({
      background,
      focusRefresh = false,
    }: { background: boolean; focusRefresh?: boolean }) => {
      if (cancelled || inFlight || !isVisible() || !isRemoteReachable()) return;
      clearTimer();
      inFlight = true;
      focusPending = false;
      hasAttempted = true;
      const gen = ++resolveGen;
      const startRecoveryEpoch = recoveryEpoch;
      let shouldRetryAfterRecovery = false;
      try {
        const input = {
          sessionId,
          workingDir,
          worktreePath,
          ...(remoteHostId ? { remoteHostId } : {}),
        };
        const res = isDeviceLinkSession
          ? await invokeRemoteGitContext<SessionGitDirResult>(
              deviceLinkDeviceId as string,
              GET_FOR_SESSION_CHANNEL,
              [input],
              background,
            )
          : await window.electronAPI.gitContext.getForSession(input);
        if (cancelled || gen !== resolveGen) return;
        consecutiveFailures = 0;
        nextRetryAt = 0;
        if (res.sshProbeFailed) {
          log.warn('git context resolve failed', 'SSH_GIT_PROBE_FAILED');
          if (focusRefresh) return;
        }
        lastSource = res.source;
        publish({ head: res.head, branchSource: res.source });
        const next = res.workdir;
        if (!isLocalSession) return;
        const prev = watchedRef.current;
        if (prev !== next) {
          watchedRef.current = next;
          if (next && pendingPush.current?.workdir === next) {
            publish({ head: pendingPush.current.head, branchSource: lastSource });
          }
          pendingPush.current = null;
          if (prev) void window.electronAPI.gitContext.unwatch(prev, watchConsumer).catch(() => undefined);
        }
        if (next && !cancelled && gen === resolveGen) {
          void window.electronAPI.gitContext.watch(next, watchConsumer).catch((error: unknown) => {
            if (!cancelled && gen === resolveGen) log.debug('git context watch failed', String(error));
          });
        }
      } catch (err) {
        if (cancelled || gen !== resolveGen) return;
        if (startRecoveryEpoch !== recoveryEpoch) {
          shouldRetryAfterRecovery = true;
          return;
        }
        const isOptionalReadMiss = Boolean(
          isDeviceLinkSession &&
            extractRemoteOptionalReadMiss(err, GET_FOR_SESSION_CHANNEL, {
              allowMissingHandler: false,
            }),
        );
        if (isOptionalReadMiss) {
          channelUnsupported = true;
          log.debug('git context resolve failed', 'channel unsupported by peer', GET_FOR_SESSION_CHANNEL);
        } else {
          if (isDeviceLinkSession) {
            const refusal = classifyDeterministicRemoteRefusal(err);
            if (refusal === 'local-control') {
              localControlDisabled = true;
            } else if (refusal === 'access-revoked') {
              accessRevoked = true;
            } else if (refusal === 'remote-disabled') {
              remoteControlDisabled = true;
            } else {
              consecutiveFailures += 1;
              nextRetryAt = Date.now() + nextPollDelayMs(consecutiveFailures);
            }
          }
          log.warn('git context resolve failed', String(err));
        }
        if (focusRefresh && (!isDeviceLinkSession || consecutiveFailures > 0)) return;
        lastSource = null;
        publish({ head: null, branchSource: null });
      } finally {
        if (gen === resolveGen) {
          inFlight = false;
          if (!cancelled) {
            const refreshOnFocus = focusPending && consecutiveFailures === 0;
            if ((shouldRetryAfterRecovery || refreshOnFocus) && isVisible() && isRemoteReachable()) {
              void resolveAndWatch({ background: false, focusRefresh: refreshOnFocus });
            } else {
              scheduleNext();
            }
          }
        }
      }
    };

    const handlePeerRecovered = ({ clearUnsupported }: { clearUnsupported: boolean }) => {
      if (cancelled) return;
      recoveryEpoch += 1;
      consecutiveFailures = 0;
      nextRetryAt = 0;
      if (clearUnsupported) channelUnsupported = false;
      if (!isVisible() || !isRemoteReachable()) {
        clearTimer();
        return;
      }
      if (inFlight) return;
      void resolveAndWatch({ background: false });
    };

    const onFocus = () => {
      if (inFlight && isVisible() && isRemoteReachable()) {
        focusPending = true;
        return;
      }
      const remaining = nextRetryAt - Date.now();
      if (isDeviceLinkSession && remaining > 0) {
        scheduleNext(remaining);
        return;
      }
      void resolveAndWatch({ background: false });
    };

    let wasVisible = isVisible();
    const handleVisibilityChange = () => {
      const nextVisible = isVisible();
      if (nextVisible === wasVisible) return;
      wasVisible = nextVisible;
      if (nextVisible) onFocus();
      else clearTimer();
    };

    const offHidden = window.electronAPI?.onWindowHiddenChange?.((hidden) => {
      nativeWindowHidden = hidden;
      handleVisibilityChange();
    });
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', onFocus);

    const remoteCleanups: Array<(() => void) | undefined> = [];
    if (isDeviceLinkSession && deviceLinkDeviceId) {
      let wasDisconnected = isRemoteDeviceMarkedDisconnected(deviceLinkDeviceId);
      remoteCleanups.push(
        remoteProjectsStore.subscribe(() => {
          const disconnected = isRemoteDeviceMarkedDisconnected(deviceLinkDeviceId);
          if (disconnected === wasDisconnected) return;
          wasDisconnected = disconnected;
          if (disconnected) {
            clearTimer();
          } else {
            handlePeerRecovered({ clearUnsupported: false });
          }
        }),
      );

      let wasUnresponsive = unresponsiveDevicesStore.has(deviceLinkDeviceId);
      remoteCleanups.push(
        unresponsiveDevicesStore.subscribe(() => {
          const unresponsive = unresponsiveDevicesStore.has(deviceLinkDeviceId);
          if (unresponsive === wasUnresponsive) return;
          wasUnresponsive = unresponsive;
          if (unresponsive) {
            clearTimer();
          } else {
            peerKnownUnresponsive = false;
            handlePeerRecovered({ clearUnsupported: false });
          }
        }),
      );

      const link = window.electronAPI?.deviceLink;
      remoteCleanups.push(
        link?.onPresenceChanged?.((snapshot) => {
          if (cancelled || snapshot.deviceId !== deviceLinkDeviceId) return;
          const prevOnline = lastPresenceOnline;
          const prevRemoteControlEnabled = lastPresenceRemoteControlEnabled;
          const presenceRemoteControlEnabled = snapshot.remoteControlEnabled !== false;
          if (!snapshot.online) {
            lastPresenceOnline = false;
            lastPresenceRemoteControlEnabled = presenceRemoteControlEnabled;
            lastPresenceVersion = undefined;
            peerKnownOffline = true;
            clearTimer();
            return;
          }
          if (!presenceRemoteControlEnabled) {
            lastPresenceOnline = true;
            lastPresenceRemoteControlEnabled = false;
            peerKnownOffline = false;
            remoteControlDisabled = true;
            clearTimer();
            return;
          }
          const versionChanged =
            typeof snapshot.appVersion === 'string' &&
            lastPresenceVersion !== undefined &&
            lastPresenceVersion !== snapshot.appVersion;
          if (typeof snapshot.appVersion === 'string') {
            lastPresenceVersion = snapshot.appVersion;
          }
          lastPresenceOnline = true;
          lastPresenceRemoteControlEnabled = true;
          const recoveredOffline = peerKnownOffline || prevOnline === false;
          const recoveredRemoteControl =
            remoteControlDisabled &&
            (prevRemoteControlEnabled === false || prevOnline === false);
          peerKnownOffline = false;
          if (recoveredRemoteControl) {
            remoteControlDisabled = false;
          }
          if (recoveredOffline || recoveredRemoteControl || versionChanged || !hasAttempted) {
            handlePeerRecovered({
              clearUnsupported: recoveredOffline || recoveredRemoteControl || versionChanged,
            });
          }
        }),
      );

      remoteCleanups.push(
        link?.onStatusChanged?.((payload) => {
          if (cancelled) return;
          const previousStatus = lastRelayStatus;
          lastRelayStatus = payload.status;
          const hasDirect =
            Array.isArray(payload.directDataDeviceIds) &&
            payload.directDataDeviceIds.includes(deviceLinkDeviceId);
          const reachable = payload.status === 'online' || hasDirect;
          if (!reachable) {
            relayKnownOffline = true;
            clearTimer();
            return;
          }
          const wasRelayOffline = relayKnownOffline;
          relayKnownOffline = false;
          const pathChanged = payload.dataPathChangedDeviceId === deviceLinkDeviceId;
          const transitionedRelayOnline =
            payload.status === 'online' && previousStatus !== null && previousStatus !== 'online';
          if (wasRelayOffline || pathChanged || transitionedRelayOnline) {
            handlePeerRecovered({ clearUnsupported: wasRelayOffline || pathChanged });
          }
        }),
      );

      remoteCleanups.push(
        link?.onPeerLinkReopened?.((event) => {
          if (cancelled || event.deviceId !== deviceLinkDeviceId) return;
          peerKnownOffline = false;
          accessRevoked = false;
          remoteControlDisabled = false;
          handlePeerRecovered({ clearUnsupported: true });
        }),
      );

      remoteCleanups.push(
        link?.onPeerLinkReset?.((event) => {
          if (cancelled || event.deviceId !== deviceLinkDeviceId) return;
          if (event.offline === true) {
            peerKnownOffline = true;
            channelUnsupported = false;
            clearTimer();
          } else {
            peerKnownOffline = false;
            accessRevoked = false;
            remoteControlDisabled = false;
            handlePeerRecovered({ clearUnsupported: true });
          }
        }),
      );

      remoteCleanups.push(
        link?.onResponsivenessChanged?.((event) => {
          if (cancelled || event.deviceId !== deviceLinkDeviceId) return;
          if (event.unresponsive) {
            peerKnownUnresponsive = true;
            clearTimer();
            return;
          }
          const wasKnownUnresponsive = peerKnownUnresponsive;
          peerKnownUnresponsive = false;
          if (
            event.recovered === true ||
            (wasKnownUnresponsive && event.recovered !== false)
          ) {
            handlePeerRecovered({ clearUnsupported: false });
          }
        }),
      );

      remoteCleanups.push(
        link?.onAccessRevoked?.((event) => {
          if (cancelled || event.deviceId !== deviceLinkDeviceId) return;
          accessRevoked = true;
          channelUnsupported = false;
          clearTimer();
        }),
      );

      remoteCleanups.push(
        link?.onControlTargetChanged?.((event) => {
          if (cancelled || event.deviceId !== deviceLinkDeviceId) return;
          if (event.enabled === false) {
            localControlDisabled = true;
            clearTimer();
            return;
          }
          const wasLocalControlDisabled = localControlDisabled;
          localControlDisabled = false;
          if (wasLocalControlDisabled) {
            handlePeerRecovered({ clearUnsupported: true });
          }
        }),
      );

      remoteCleanups.push(
        link?.onOwnershipChanged?.((payload) => {
          if (cancelled) return;
          if (payload?.standby) {
            ownershipStandby = true;
            clearTimer();
            return;
          }
          const wasStandby = ownershipStandby;
          ownershipStandby = false;
          if (wasStandby) {
            handlePeerRecovered({ clearUnsupported: true });
          }
        }),
      );
    }

    if (isVisible() && isRemoteReachable()) {
      void resolveAndWatch({ background: false });
    }

    return () => {
      cancelled = true;
      clearTimer();
      unsubscribe();
      offHidden?.();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', onFocus);
      for (const cleanup of remoteCleanups) cleanup?.();
      if (watchedRef.current) {
        void window.electronAPI.gitContext.unwatch(watchedRef.current, watchConsumer).catch(() => undefined);
      }
    };
  }, [
    sessionId,
    watchConsumer,
    waitingForAssignment,
    scoped,
    isLocalSession,
    isSshSession,
    isDeviceLinkSession,
    deviceLinkDeviceId,
    remoteHostId,
    workingDir,
    worktreePath,
  ]);

  const { registerPrConsumer, trackScopedSession } = usePrActions();
  const sharedPrRefs = usePrRefsForSession(sessionId);
  const { statuses: allStatuses } = usePrStatuses(sessionId);
  useEffect(() => {
    if (waitingForAssignment) return undefined;
    if (scoped) return trackScopedSession(sessionId);
    return registerPrConsumer(sessionId, deviceLinkDeviceId ?? undefined);
  }, [sessionId, deviceLinkDeviceId, scoped, registerPrConsumer, trackScopedSession, waitingForAssignment]);

  const prRefs = scoped ? EMPTY_REFS : sharedPrRefs;
  const prStatuses = useMemo(() => {
    const map = new Map<string, PrStatusResult>();
    for (const ref of prRefs.slice(0, MAX_STATUS_QUERIES)) {
      const key = prStatusKey(ref);
      const status = allStatuses.get(key);
      if (status) map.set(key, status);
    }
    return map;
  }, [prRefs, allStatuses]);

  if (scoped) return { head: null, branchSource: null, prRefs, prStatuses };
  return { head, branchSource, prRefs, prStatuses };
}
