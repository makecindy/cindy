// @vitest-environment jsdom
/**
 * useRemoteSessionExit.test.tsx —— 驱动真实 remoteProjectsStore + stickySessionOrigin +
 * useRemoteSessionExit hook 验证远端会话退出与 toast 触发条件:
 *  1. 整库 clear() / 过滤 clear() (如 HMR / MainLayout 重挂 / stopped) 不踢人、不误弹 toast;
 *  2. 明确 removeDevice() 在 ownsWindowRoute=true 时弹出提示并退回;
 *  3. ownsWindowRoute=false (右侧栏内嵌 / 非焦点分屏) 绝不弹全局 toast 也不触发共享结束弹窗;
 *  4. clear() 后补来的 removeDevice() 或不含该会话的新快照仍能正确收敛。
 */

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RemoteConnectionStatus } from '@/features/cc-agent/hooks/useRemoteSessionConnection';
import { useRemoteSessionExit } from '@/features/cc-agent/hooks/useRemoteSessionExit';
import {
  getSessionDeviceId,
  remoteProjectsStore,
  useRemoteProjectSessions,
} from '@/features/device-link/remoteProjectsStore';
import {
  __resetStickySessionOriginForTest,
  getStickySessionDeviceId,
} from '@/features/device-link/stickySessionOrigin';
import type { Session } from '@/lib/ccAgent.types';

function makeSession(id: string, status: Session['status'] = 'active'): Session {
  return {
    id,
    title: `Task ${id}`,
    workingDir: '/tmp/project',
    status,
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
  } as Session;
}

interface HarnessProps {
  sessionId: string | undefined;
  remoteConn: RemoteConnectionStatus;
  ownsWindowRoute: boolean;
  onExit: () => void;
  onToastEnded: () => void;
  onNotifySharedTaskEnded?: (deviceId: string | undefined) => boolean;
  onIgnoredByEmbeddedView?: (sessionId: string) => void;
}

function useExitHarness(props: HarnessProps) {
  // 与 CCAgentSessionView 同一条订阅链:从真实 remoteProjectsStore 与 stickySessionOrigin 派生。
  const mirroredSession = useRemoteProjectSessions().find((session) => session.id === props.sessionId);
  const storeRemoteDeviceId = props.sessionId ? getSessionDeviceId(props.sessionId) : undefined;
  const remoteDeviceId = props.sessionId ? getStickySessionDeviceId(props.sessionId) : undefined;
  useRemoteSessionExit({
    sessionId: props.sessionId,
    storeRemoteDeviceId,
    remoteDeviceId,
    mirroredSession,
    remoteConn: props.remoteConn,
    ownsWindowRoute: props.ownsWindowRoute,
    onExit: props.onExit,
    onToastEnded: props.onToastEnded,
    onNotifySharedTaskEnded: props.onNotifySharedTaskEnded ?? (() => false),
    onIgnoredByEmbeddedView: props.onIgnoredByEmbeddedView,
  });
}

describe('useRemoteSessionExit (real remoteProjectsStore)', () => {
  beforeEach(() => {
    remoteProjectsStore.clear();
    remoteProjectsStore.__resetPinnedOriginsForTest();
    __resetStickySessionOriginForTest();
  });

  afterEach(() => {
    cleanup();
    remoteProjectsStore.clear();
    remoteProjectsStore.__resetPinnedOriginsForTest();
    __resetStickySessionOriginForTest();
  });

  it('整库 clear()(如 HMR / MainLayout 重挂)时不退出、不误弹远程连接结束 toast,重拉后无缝恢复', () => {
    const devId = 'dev-studio';
    const sessionId = 'sess-15429';
    remoteProjectsStore.setDeviceSessions(devId, 'Mac Studio', [makeSession(sessionId)]);

    const onExit = vi.fn();
    const onToastEnded = vi.fn();

    const { rerender } = renderHook((props: HarnessProps) => useExitHarness(props), {
      initialProps: {
        sessionId,
        remoteConn: 'connected',
        ownsWindowRoute: true,
        onExit,
        onToastEnded,
      },
    });

    // 模拟 useDeviceLinkRemoteProjects cleanup 调 clear()，但主进程 relay 仍 online（remoteConn 变为 host-offline）。
    act(() => {
      remoteProjectsStore.clear();
    });
    rerender({
      sessionId,
      remoteConn: 'host-offline',
      ownsWindowRoute: true,
      onExit,
      onToastEnded,
    });

    expect(remoteProjectsStore.wasDeviceExplicitlyRemoved(devId)).toBe(false);
    expect(onToastEnded).not.toHaveBeenCalled();
    expect(onExit).not.toHaveBeenCalled();

    // 重新 bootstrap 写回同一会话，继续保持正常。
    act(() => {
      remoteProjectsStore.setDeviceSessions(devId, 'Mac Studio', [makeSession(sessionId)]);
    });
    rerender({
      sessionId,
      remoteConn: 'connected',
      ownsWindowRoute: true,
      onExit,
      onToastEnded,
    });

    expect(onToastEnded).not.toHaveBeenCalled();
    expect(onExit).not.toHaveBeenCalled();
  });

  it('过滤 clear(predicate)(如 relay stopped)不把设备记为显式移除,不误弹 toast', () => {
    const devId = 'dev-studio';
    const sessionId = 'sess-filtered-clear';
    remoteProjectsStore.setDeviceSessions(devId, 'Mac Studio', [makeSession(sessionId)]);

    const onExit = vi.fn();
    const onToastEnded = vi.fn();

    renderHook(() =>
      useExitHarness({
        sessionId,
        remoteConn: 'host-offline',
        ownsWindowRoute: true,
        onExit,
        onToastEnded,
      }),
    );

    act(() => {
      remoteProjectsStore.clear((id) => id === devId);
    });

    expect(remoteProjectsStore.wasDeviceExplicitlyRemoved(devId)).toBe(false);
    expect(onToastEnded).not.toHaveBeenCalled();
    expect(onExit).not.toHaveBeenCalled();
  });

  it('明确 removeDevice() 在 ownsWindowRoute=true 时弹出 toast 并退回;设备重连后清除移除标记', () => {
    const devId = 'dev-revoked';
    const sessionId = 'sess-revoked';
    remoteProjectsStore.setDeviceSessions(devId, 'Mac mini', [makeSession(sessionId)]);

    const onExit = vi.fn();
    const onToastEnded = vi.fn();

    renderHook(() =>
      useExitHarness({
        sessionId,
        remoteConn: 'host-offline',
        ownsWindowRoute: true,
        onExit,
        onToastEnded,
      }),
    );

    act(() => {
      remoteProjectsStore.removeDevice(devId);
    });

    expect(remoteProjectsStore.wasDeviceExplicitlyRemoved(devId)).toBe(true);
    expect(onToastEnded).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledTimes(1);

    // 之后设备重新恢复上线，explicitlyRemoved 标记应清除。
    act(() => {
      remoteProjectsStore.setDeviceSessions(devId, 'Mac mini', [makeSession('sess-new')]);
    });
    expect(remoteProjectsStore.wasDeviceExplicitlyRemoved(devId)).toBe(false);
  });

  it('非路由宿主视图(!ownsWindowRoute)遇到 removeDevice() 时不弹全局 toast、不触发共享结束弹窗、不跳转', () => {
    const devId = 'dev-embedded';
    const sessionId = 'sess-embedded';
    remoteProjectsStore.setDeviceSessions(devId, 'Mac mini', [makeSession(sessionId)]);

    const onExit = vi.fn();
    const onToastEnded = vi.fn();
    const onNotifySharedTaskEnded = vi.fn(() => true);
    const onIgnoredByEmbeddedView = vi.fn();

    renderHook(() =>
      useExitHarness({
        sessionId,
        remoteConn: 'host-offline',
        ownsWindowRoute: false,
        onExit,
        onToastEnded,
        onNotifySharedTaskEnded,
        onIgnoredByEmbeddedView,
      }),
    );

    act(() => {
      remoteProjectsStore.removeDevice(devId);
    });

    expect(onIgnoredByEmbeddedView).toHaveBeenCalledExactlyOnceWith(sessionId);
    expect(onNotifySharedTaskEnded).not.toHaveBeenCalled();
    expect(onToastEnded).not.toHaveBeenCalled();
    expect(onExit).not.toHaveBeenCalled();
  });

  it('共享任务结束(onNotifySharedTaskEnded=true)在 ownsWindowRoute=true 时退回且不重复弹 warning toast', () => {
    const peer = 'shared-task:st-1:host-1';
    const sessionId = 'sess-shared';
    remoteProjectsStore.setDeviceSessions(peer, 'Shared Task', [makeSession(sessionId)]);

    const onExit = vi.fn();
    const onToastEnded = vi.fn();
    const onNotifySharedTaskEnded = vi.fn(() => true);

    renderHook(() =>
      useExitHarness({
        sessionId,
        remoteConn: 'host-offline',
        ownsWindowRoute: true,
        onExit,
        onToastEnded,
        onNotifySharedTaskEnded,
      }),
    );

    act(() => {
      remoteProjectsStore.removeDevice(peer);
    });

    expect(onNotifySharedTaskEnded).toHaveBeenCalledExactlyOnceWith(peer);
    expect(onToastEnded).not.toHaveBeenCalled();
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('clear() 之后若设备真正被 removeDevice()，仍能收到通知并提示退回', () => {
    const devId = 'dev-clear-then-remove';
    const sessionId = 'sess-clear-then-remove';
    remoteProjectsStore.setDeviceSessions(devId, 'Mac Studio', [makeSession(sessionId)]);

    const onExit = vi.fn();
    const onToastEnded = vi.fn();

    renderHook(() =>
      useExitHarness({
        sessionId,
        remoteConn: 'host-offline',
        ownsWindowRoute: true,
        onExit,
        onToastEnded,
      }),
    );

    act(() => {
      remoteProjectsStore.clear();
    });
    expect(onToastEnded).not.toHaveBeenCalled();
    expect(onExit).not.toHaveBeenCalled();

    act(() => {
      remoteProjectsStore.removeDevice(devId);
    });
    expect(onToastEnded).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it.each(['active', 'archived'] as const)('clear() 后不完整的缓存和列表不会退出仍存在的 %s 会话', (status) => {
    const devId = 'dev-cache';
    const sessionId = 'sess-outside-cache';
    const current = makeSession(sessionId, status);
    const other = makeSession('sess-other', status);
    remoteProjectsStore.setDeviceSessions(devId, 'Mac Studio', [current], status);

    const onExit = vi.fn();
    const onToastEnded = vi.fn();
    renderHook(() => useExitHarness({
      sessionId, remoteConn: 'host-offline', ownsWindowRoute: true, onExit, onToastEnded,
    }));

    act(() => remoteProjectsStore.clear());
    act(() => remoteProjectsStore.hydrateFromCache([
      { deviceId: devId, deviceName: 'Mac Studio', sessions: [other] },
    ]));
    expect(onExit).not.toHaveBeenCalled();

    if (status === 'archived') {
      act(() => remoteProjectsStore.setDeviceSessions(devId, 'Mac Studio', []));
      expect(onExit).not.toHaveBeenCalled();
    }
    act(() => remoteProjectsStore.mergeDeviceSessions(devId, 'Mac Studio', [other], status));
    expect(onExit).not.toHaveBeenCalled();
    act(() => remoteProjectsStore.setDeviceSessions(devId, 'Mac Studio', [other], status, false));
    expect(onExit).not.toHaveBeenCalled();

    act(() => remoteProjectsStore.setDeviceSessions(devId, 'Mac Studio', [current, other], status));
    expect(getSessionDeviceId(sessionId)).toBe(devId);
    expect(onExit).not.toHaveBeenCalled();
    expect(onToastEnded).not.toHaveBeenCalled();
  });

  it('clear() 之后设备恢复上线但该会话已被删除 → 静默退回、不弹远端结束 toast', () => {
    const devId = 'dev-clear-then-deleted';
    const sessionId = 'sess-gone';
    remoteProjectsStore.setDeviceSessions(devId, 'Mac Studio', [makeSession(sessionId)]);

    const onExit = vi.fn();
    const onToastEnded = vi.fn();

    renderHook(() =>
      useExitHarness({
        sessionId,
        remoteConn: 'host-offline',
        ownsWindowRoute: true,
        onExit,
        onToastEnded,
      }),
    );

    act(() => {
      remoteProjectsStore.clear();
    });
    expect(onExit).not.toHaveBeenCalled();

    act(() => remoteProjectsStore.mergeDeviceSessions(devId, 'Mac Studio', [makeSession('sess-other')]));
    expect(onExit).not.toHaveBeenCalled();
    act(() => {
      remoteProjectsStore.setDeviceSessions(devId, 'Mac Studio', [makeSession('sess-other')]);
    });
    expect(onToastEnded).not.toHaveBeenCalled();
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('设备处于断连缓存态时该会话被 deleted patch 删除 → 静默退回，不误报远端结束连接', () => {
    const devId = 'dev-disconnected-delete';
    const sessionId = 'sess-deleted-offline';
    remoteProjectsStore.hydrateFromCache([
      { deviceId: devId, deviceName: 'Mac Studio', sessions: [makeSession(sessionId)] },
    ]);

    const onExit = vi.fn();
    const onToastEnded = vi.fn();

    renderHook(() =>
      useExitHarness({
        sessionId,
        remoteConn: 'host-offline',
        ownsWindowRoute: true,
        onExit,
        onToastEnded,
      }),
    );

    act(() => {
      remoteProjectsStore.markDeviceDisconnected(devId);
      remoteProjectsStore.applyPatch(devId, sessionId, { status: 'deleted' });
    });

    expect(remoteProjectsStore.hasDevice(devId)).toBe(true);
    expect(onToastEnded).not.toHaveBeenCalled();
    expect(onExit).toHaveBeenCalledTimes(1);
  });
});
