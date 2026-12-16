// @vitest-environment jsdom

import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider, useNavigate } from 'react-router-dom';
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
  peekStickySessionDeviceId,
} from '@/features/device-link/stickySessionOrigin';
import type { Session } from '@/lib/ccAgent.types';
import * as sessionService from '@/lib/sessionService';
import { CCAgentIndexRedirect } from '@/features/cc-agent/CCAgentIndexRedirect';
import { FinishRouteIntent } from '@/features/cc-agent/__tests__/FinishRouteIntent';
import { loadSidebarCallback } from '@/features/cc-agent/__tests__/loadSidebarCallback';
import { clearLastView, saveLastChatView } from '@/features/cc-agent/lib/lastViewStore';
import { isRemoteSessionWriteBlocked } from '@/features/cc-agent/lib/remoteSessionWriteGuard';
import {
  getVisibleSidebarSessionIds, pickSessionIdAfterRemoval, useCanRedirectAfterDelete, useDeletedSessionExit,
} from '@/features/cc-agent/lib/sessionRemovalNavigation';

vi.mock('@/hooks/useCCSessions', () => {
  const sessions = [{ id: 'first', status: 'active' }, { id: 'neighbor', status: 'active' }];
  return { useCCSessions: () => ({ sessions, isLoading: false }) };
});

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
  onDeleted?: () => void;
  onToastEnded: () => void;
  onNotifySharedTaskEnded?: (deviceId: string | undefined) => boolean;
  onIgnoredByEmbeddedView?: (sessionId: string) => void;
}

function useExitHarness(props: HarnessProps) {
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
    onDeleted: props.onDeleted ?? props.onExit,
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
    clearLastView();
    vi.unstubAllGlobals();
    remoteProjectsStore.clear();
    remoteProjectsStore.__resetPinnedOriginsForTest();
    __resetStickySessionOriginForTest();
  });

  it('peeks at remote origins without remembering sessions that were never opened', () => {
    remoteProjectsStore.setDeviceSessions('mac', 'Mac', [makeSession('opened'), makeSession('untouched')]);
    expect(getStickySessionDeviceId('opened')).toBe('mac');
    expect(getSessionDeviceId('untouched')).toBe('mac');
    expect(peekStickySessionDeviceId('untouched')).toBeUndefined();
    remoteProjectsStore.removeDevice('mac');
    expect(peekStickySessionDeviceId('opened')).toBe('mac');
    expect(getStickySessionDeviceId('untouched')).toBeUndefined();
  });

  it.each([
    ['deleted', '/cc-agent/neighbor'],
    ['search jump then deletion', '/cc-agent/neighbor'],
    ['deleted then Settings', '/settings'],
    ['device removed', '/cc-agent/first'],
    ['absent from snapshot', '/cc-agent/first'],
  ] as const)('keeps the correct destination when %s precedes the remaining bulk receipt', async (event, expected) => {
    const device = 'fixture-device';
    const order = ['first', 'active', 'other', 'neighbor'];
    const otherDevice = 'second-fixture-device';
    const searchJump = event === 'search jump then deletion'
      ? { kind: 'conversation-search', sessionId: 'active', messageId: 'hit', messageClientId: 'client-hit' }
      : undefined;
    remoteProjectsStore.setDeviceSessions(device, 'Fixture A', [makeSession('active')]);
    remoteProjectsStore.setDeviceSessions(otherDevice, 'Fixture B', [makeSession('other')]);
    const selected = [...remoteProjectsStore.getDeviceSessions(device), ...remoteProjectsStore.getDeviceSessions(otherDevice)];
    saveLastChatView({ kind: 'session', sessionId: 'first' });
    const first = Promise.withResolvers<Session>();
    const second = Promise.withResolvers<Session>();
    const invoke = vi.fn((peer: string) => peer === device ? first.promise : second.promise);
    vi.stubGlobal('electronAPI', { deviceLink: { getState: async () => ({}), invoke } });
    const done = vi.fn();
    const notifyOffline = vi.fn();

    function Task() {
      const navigate = useNavigate();
      const onDeleted = useDeletedSessionExit();
      const canRedirectAfterDelete = useCanRedirectAfterDelete();
      useExitHarness({
        sessionId: 'active', remoteConn: 'connected', ownsWindowRoute: true,
        onDeleted,
        onExit: () => navigate('/cc-agent', { replace: true }),
        onToastEnded: notifyOffline,
      });
      const sidebar = { current: document };
      const resolveSessionRemovalRedirect = loadSidebarCallback('resolveSessionRemovalRedirect', {
        sidebarScrollRef: sidebar, getVisibleSidebarSessionIds, pickSessionIdAfterRemoval,
        sessionsById: new Map(), resolveSessionRoute: (id: string) => '/cc-agent/' + id,
      });
      const run = loadSidebarCallback('handleBulkDelete', {
        bulkActionPending: null, selectedSessions: selected, viewedSessionId: 'active',
        sidebarScrollRef: sidebar, getVisibleSidebarSessionIds, resolveSessionRemovalRedirect,
        canRedirectAfterDelete, navigate, remoteProjectsStore, sessionService,
        confirmDialog: async () => true, summarizeWorktreesForRemoval: async () => ({}),
        isRemoteSessionWriteBlocked, makerChatStore: { closeSessionQuery: vi.fn(), purgeSession: vi.fn() },
        discardComposerDraft: vi.fn(), cleanupSessionLayoutPrefs: vi.fn(), setBulkActionPending: vi.fn(),
        setSelectedSessionIds: vi.fn(), setSelectionAnchorSessionId: vi.fn(), t: (key: string) => key,
        toast: { success: vi.fn() },
      });
      return <>
        {order.map(id => <span key={id} data-sidebar-session-row="true" data-session-id={id} />)}
        {searchJump && <FinishRouteIntent />}
        <button onClick={() => void run().then(done)}>Delete selected</button>
      </>;
    }
    const router = createMemoryRouter([
      { path: '/cc-agent/active', element: <Task /> },
      { path: '/cc-agent', element: <CCAgentIndexRedirect /> },
      { path: '/cc-agent/:id', element: <p>Surviving task</p> },
      { path: '/settings', element: <h1>Settings</h1> },
    ], { initialEntries: [{ pathname: '/cc-agent/active', state: searchJump && { searchJump } }] });
    try {
      render(<RouterProvider router={router} />);
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Delete selected' }));
      const firstWrite = [device, 'local-db:sessions:patch-meta', ['active', { status: 'deleted' }]];
      const secondWrite = [otherDevice, 'local-db:sessions:patch-meta', ['other', { status: 'deleted' }]];
      expect(invoke.mock.calls).toEqual([firstWrite]);
      if (searchJump) {
        const { key } = router.state.location;
        await user.click(screen.getByRole('button', { name: 'Finish jump' }));
        expect(router.state.location.pathname).toBe('/cc-agent/active');
        expect(router.state.location.state.searchJump).toBeUndefined();
        expect(router.state.location.key).not.toBe(key);
        expect(done).not.toHaveBeenCalled();
      }
      act(() => {
        if (event === 'device removed') remoteProjectsStore.removeDevice(device);
        else if (event === 'absent from snapshot') remoteProjectsStore.setDeviceSessions(device, 'Fixture A', []);
        else remoteProjectsStore.applyPatch(device, 'active', { status: 'deleted' });
      });
      await waitFor(() => expect(router.state.location.pathname).toBe('/cc-agent/first'));
      expect(notifyOffline).toHaveBeenCalledTimes(event === 'device removed' ? 1 : 0);
      await act(async () => first.resolve(makeSession('active', 'deleted')));
      expect(invoke.mock.calls).toEqual([firstWrite, secondWrite]);
      if (event === 'deleted then Settings') await act(() => router.navigate('/settings'));
      await act(async () => second.resolve(makeSession('other', 'deleted')));
      await waitFor(() => expect(done).toHaveBeenCalledOnce());
      expect(router.state.location.pathname).toBe(expected);
    } finally {
      router.dispose();
    }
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
