import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { remoteProjectsStore, type RemoteSessionStatus } from '@/features/device-link/remoteProjectsStore';
import { notifySharedTaskEnded } from '@/features/device-link/SharedTaskEndedNotice';
import type { Session } from '@/lib/ccAgent.types';

import { decideRemoteSessionExit } from '../remoteSessionExit';
import type { RemoteConnectionStatus } from './useRemoteSessionConnection';

export interface UseRemoteSessionExitOptions {
  sessionId: string | undefined;
  storeRemoteDeviceId: string | undefined;
  remoteDeviceId: string | undefined;
  mirroredSession: Session | null | undefined;
  remoteConn: RemoteConnectionStatus;
  ownsWindowRoute: boolean;
  onDeleted(): void;
  onExit(): void;
  onToastEnded(): void;
  onNotifySharedTaskEnded?: (deviceId: string | undefined) => boolean;
  onIgnoredByEmbeddedView?: (sessionId: string) => void;
}

export function useRemoteSessionExit({
  sessionId,
  storeRemoteDeviceId,
  remoteDeviceId,
  mirroredSession,
  remoteConn,
  ownsWindowRoute,
  onDeleted,
  onExit,
  onToastEnded,
  onNotifySharedTaskEnded = notifySharedTaskEnded,
  onIgnoredByEmbeddedView,
}: UseRemoteSessionExitOptions): void {
  const wasRemoteSessionRef = useRef(false);
  const lastRemoteSessionIdRef = useRef<string | undefined>(undefined);
  const lastBucket = useRef<{ deviceId: string; status: RemoteSessionStatus } | undefined>(undefined);
  const [deletedSession, setDeletedSession] = useState<{ deviceId: string; sessionId: string } | null>(null);
  if (lastRemoteSessionIdRef.current !== sessionId) {
    lastRemoteSessionIdRef.current = sessionId;
    wasRemoteSessionRef.current = false;
    lastBucket.current = undefined;
  }

  const bucket = lastBucket.current;
  const completeSnapshot = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    () => !!bucket && bucket.deviceId === remoteDeviceId
      && (remoteProjectsStore.hasCompleteSessionSnapshot?.(bucket.deviceId, bucket.status) ?? false),
  );
  const remoteDeviceExplicitlyRemoved = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    () => !!remoteDeviceId && (remoteProjectsStore.wasDeviceExplicitlyRemoved?.(remoteDeviceId) ?? false),
  );
  const matchingDeletion = deletedSession !== null
    && deletedSession.deviceId === remoteDeviceId && deletedSession.sessionId === sessionId;

  useEffect(() => {
    if (!sessionId || !remoteDeviceId) return;
    return remoteProjectsStore.subscribePatches?.((deviceId, patchedId, patch) => {
      if (deviceId === remoteDeviceId && patchedId === sessionId && patch.status === 'deleted') {
        setDeletedSession({ deviceId, sessionId });
      }
    });
  }, [sessionId, remoteDeviceId]);

  useEffect(() => {
    if (!mirroredSession || mirroredSession.deviceLinkDeviceId !== remoteDeviceId || !remoteDeviceId) return;
    const { status, source } = mirroredSession;
    lastBucket.current = (status === 'active' || status === 'archived') && source !== 'bot' && source !== 'side-chat'
      ? { deviceId: remoteDeviceId, status }
      : undefined;
    if (matchingDeletion) setDeletedSession(null);
  }, [mirroredSession, remoteDeviceId, matchingDeletion]);

  const callbacksRef = useRef({
    onDeleted,
    onExit,
    onToastEnded,
    onNotifySharedTaskEnded,
    onIgnoredByEmbeddedView,
  });
  callbacksRef.current = {
    onDeleted,
    onExit,
    onToastEnded,
    onNotifySharedTaskEnded,
    onIgnoredByEmbeddedView,
  };

  useEffect(() => {
    if (!sessionId) return;
    const hasOrigin = storeRemoteDeviceId !== undefined;
    if (hasOrigin) wasRemoteSessionRef.current = true;
    const decision = decideRemoteSessionExit({
      hasOrigin,
      wasRemote: wasRemoteSessionRef.current,
      reconnecting: remoteConn === 'reconnecting',
      sessionConfirmedMissing: matchingDeletion || completeSnapshot,
      deviceExplicitlyRemoved: remoteDeviceExplicitlyRemoved,
    });
    if (!decision.exit) return;
    wasRemoteSessionRef.current = false;
    if (!ownsWindowRoute) {
      callbacksRef.current.onIgnoredByEmbeddedView?.(sessionId);
      return;
    }
    const sharedTaskEnded = callbacksRef.current.onNotifySharedTaskEnded(remoteDeviceId);
    if (decision.toastOffline && !sharedTaskEnded) {
      callbacksRef.current.onToastEnded();
    }
    if (matchingDeletion) callbacksRef.current.onDeleted();
    else callbacksRef.current.onExit();
  }, [
    sessionId,
    storeRemoteDeviceId,
    remoteDeviceId,
    remoteConn,
    matchingDeletion,
    completeSnapshot,
    remoteDeviceExplicitlyRemoved,
    ownsWindowRoute,
  ]);
}
