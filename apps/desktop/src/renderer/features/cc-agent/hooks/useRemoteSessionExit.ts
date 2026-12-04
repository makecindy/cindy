/**
 * useRemoteSessionExit —— 正在查看的远程会话 origin 从 remoteProjectsStore 消失时的退出处理。
 * ---------------------------------------------------------------------------
 * 仅在以下真实场景退回 /cc-agent:
 *   - 设备分片仍在镜像里,但该会话消失(被删除/移出)→ 静默退回。
 *   - 设备经 removeDevice() 被明确移出镜像(撤销访问/关被控/停用控制/删设备/共享结束)→
 *     仅在 ownsWindowRoute 时提示(共享任务弹 SharedTaskEndedNotice,其余弹 toast)并退回。
 *
 * 下列场景不退出、不误报「远程设备已结束本次远程连接」:
 *   - 本机 relay 瞬时重连(remoteConn === 'reconnecting')。
 *   - remoteProjectsStore.clear() 整库重置(如渲染层重挂、Vite HMR、停服竞态)。
 *   - 非路由宿主视图(!ownsWindowRoute,如右侧栏内嵌会话或非焦点分屏窗格)。
 */

import { useEffect, useRef, useSyncExternalStore } from 'react';

import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { notifySharedTaskEnded } from '@/features/device-link/SharedTaskEndedNotice';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';

import { decideRemoteSessionExit } from '../remoteSessionExit';
import type { RemoteConnectionStatus } from './useRemoteSessionConnection';

export interface UseRemoteSessionExitOptions {
  sessionId: string | undefined;
  storeRemoteDeviceId: string | undefined;
  remoteDeviceId: string | undefined;
  remoteConn: RemoteConnectionStatus;
  ownsWindowRoute: boolean;
  onExit(): void;
  onToastEnded(): void;
  onNotifySharedTaskEnded?: (deviceId: string | undefined) => boolean;
  onIgnoredByEmbeddedView?: (sessionId: string) => void;
}

function isDeviceInStore(deviceId: string | undefined): boolean {
  if (!deviceId) return false;
  return remoteProjectsStore.hasDevice?.(deviceId) ?? remoteProjectsStore.getDeviceIds().includes(deviceId);
}

function isDeviceExplicitlyRemoved(deviceId: string | undefined): boolean {
  if (!deviceId) return false;
  return remoteProjectsStore.wasDeviceExplicitlyRemoved?.(deviceId) ?? false;
}

export function useRemoteSessionExit({
  sessionId,
  storeRemoteDeviceId,
  remoteDeviceId,
  remoteConn,
  ownsWindowRoute,
  onExit,
  onToastEnded,
  onNotifySharedTaskEnded = notifySharedTaskEnded,
  onIgnoredByEmbeddedView,
}: UseRemoteSessionExitOptions): void {
  const wasRemoteSessionRef = useRef(false);
  const lastRemoteSessionIdRef = useRef<string | undefined>(undefined);
  // 切会话:在 render 阶段同步重置"曾是远程会话"标记(不靠 effect,避免新会话首帧误判)。
  if (lastRemoteSessionIdRef.current !== sessionId) {
    lastRemoteSessionIdRef.current = sessionId;
    wasRemoteSessionRef.current = false;
  }

  // 订阅目标设备分片存在性与显式移除态(均返回布尔值,不引入无关重渲染):
  // 若镜像先被 clear() 清空,随后重新拉回分片(发现会话已删)或收到 removeDevice(dev0),
  // 都能重新触发退出判定,不会卡在空状态。
  const remoteDeviceStillInStore = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    () => isDeviceInStore(remoteDeviceId),
  );
  const remoteDeviceExplicitlyRemoved = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    () => isDeviceExplicitlyRemoved(remoteDeviceId),
  );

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
    if (storeRemoteDeviceId !== undefined) {
      wasRemoteSessionRef.current = true;
      return;
    }
    const dev0 = getStickySessionDeviceId(sessionId);
    const decision = decideRemoteSessionExit({
      hasOrigin: false,
      wasRemote: wasRemoteSessionRef.current,
      reconnecting: remoteConn === 'reconnecting',
      deviceStillOnline: isDeviceInStore(dev0),
      deviceExplicitlyRemoved: isDeviceExplicitlyRemoved(dev0),
    });
    if (!decision.exit) return;
    wasRemoteSessionRef.current = false;
    if (!ownsWindowRoute) {
      callbacksRef.current.onIgnoredByEmbeddedView?.(sessionId);
      return;
    }
    const sharedTaskEnded = callbacksRef.current.onNotifySharedTaskEnded(dev0);
    if (decision.toastOffline && !sharedTaskEnded) {
      callbacksRef.current.onToastEnded();
    }
    callbacksRef.current.onExit();
  }, [
    sessionId,
    storeRemoteDeviceId,
    remoteConn,
    remoteDeviceStillInStore,
    remoteDeviceExplicitlyRemoved,
    ownsWindowRoute,
  ]);
}
