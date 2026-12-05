/**
 * useRemoteSessionExit —— 正在查看的远程会话 origin 从 remoteProjectsStore 消失时的退出处理。
 * ---------------------------------------------------------------------------
 * 仅在以下真实场景退回 /cc-agent:
 *   - 完整会话快照确认任务不在原状态桶，或收到明确删除推送 → 静默退回。
 *   - 设备经 removeDevice() 被明确移出镜像(撤销访问/关被控/停用控制/删设备/共享结束)→
 *     仅在 ownsWindowRoute 时提示(共享任务弹 SharedTaskEndedNotice,其余弹 toast)并退回。
 *
 * 下列场景不退出、不误报「远程设备已结束本次远程连接」:
 *   - 本机 relay 瞬时重连(remoteConn === 'reconnecting')。
 *   - remoteProjectsStore.clear() 整库重置(如渲染层重挂、Vite HMR、停服竞态)。
 *   - 非路由宿主视图(!ownsWindowRoute,如右侧栏内嵌会话或非焦点分屏窗格)。
 */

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
  onExit,
  onToastEnded,
  onNotifySharedTaskEnded = notifySharedTaskEnded,
  onIgnoredByEmbeddedView,
}: UseRemoteSessionExitOptions): void {
  const wasRemoteSessionRef = useRef(false);
  const lastRemoteSessionIdRef = useRef<string | undefined>(undefined);
  const lastBucket = useRef<{ deviceId: string; status: RemoteSessionStatus } | undefined>(undefined);
  const [deletedSession, setDeletedSession] = useState<{ deviceId: string; sessionId: string } | null>(null);
  // 切会话:在 render 阶段同步重置"曾是远程会话"标记(不靠 effect,避免新会话首帧误判)。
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
    onExit,
    onToastEnded,
    onNotifySharedTaskEnded,
    onIgnoredByEmbeddedView,
  });
  callbacksRef.current = {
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
    callbacksRef.current.onExit();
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
