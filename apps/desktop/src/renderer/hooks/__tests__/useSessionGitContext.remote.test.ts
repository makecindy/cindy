// @vitest-environment jsdom

import path from 'node:path';
import { createElement, type ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { providerShareHostPeer, sharedTaskHostPeer } from '@cindy/device-link';

import type { Session } from '@/lib/ccAgent.types';

vi.mock('@/contexts/WorktreeContext', () => ({
  useWorktreeForSession: () => null,
}));
vi.mock('@/features/device-link/stickySessionOrigin', () => ({
  getStickySessionDeviceId: () => undefined,
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ dataOwnerId: 'owner-1' }),
}));

import { useSessionGitContext } from '../useSessionGitContext';
import { resolveRemoteSessionGitDir } from '../../../main/git-context/remoteSessionDirResolver';
import { createHostGitWatchClient } from '../../../main/host-git-watch';
import type { HostIpcProxy } from '../../../main/host-ipc-proxy';
import { PrRefsProvider } from '@/contexts/PrRefsContext';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import { installHiddenAnimationGate } from '@/lib/hiddenAnimationGate';
import {
  __resetSecondaryWindowStateForTests,
  applySecondaryWindowAssignment,
} from '@/lib/secondaryWindow';

const wrapper = ({ children }: { children: ReactNode }) =>
  createElement(PrRefsProvider, null, children);

const sessionBase: Session = {
  id: 'session-1',
  userId: 'user-1',
  title: 'Remote task',
  workingDir: '/remote/project',
  workspaceKind: 'project',
  model: 'model',
  effort: 'medium',
  permissionMode: 'default',
  sdkSessionId: null,
  totalTokenUsage: 0,
  totalCostUsd: 0,
  contextTokens: 0,
  contextWindow: 1,
  fastMode: false,
  clearedAt: null,
  pinnedAt: null,
  userSendAt: null,
  status: 'active',
  agentKind: 'codex',
  extraDirs: [],
  remoteHostId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function makeGitContext() {
  return {
    getForSession: vi.fn(),
    watch: vi.fn().mockResolvedValue(undefined),
    unwatch: vi.fn().mockResolvedValue(undefined),
    onChanged: vi.fn(() => () => undefined),
    listPrRefs: vi.fn(),
    listAllPrRefs: vi.fn().mockResolvedValue([]),
    getPrStatuses: vi.fn(),
    onPrRefsChanged: vi.fn(() => () => undefined),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('useSessionGitContext remote routing', () => {
  it('keeps the resolved branch and renews the same watch on focus', async () => {
    const gitContext = makeGitContext();
    gitContext.getForSession.mockResolvedValue({
      workdir: '/local/project',
      head: { kind: 'branch', branch: 'main', shortSha: null },
      source: 'local',
    });
    gitContext.watch.mockRejectedValueOnce(new Error('Git watch stream is unavailable'));
    window.electronAPI = { gitContext, deviceLink: { invoke: vi.fn() } } as never;
    const { result, unmount } = renderHook(() => useSessionGitContext(sessionBase), { wrapper });
    await waitFor(() => {
      expect(gitContext.watch).toHaveBeenCalledTimes(1);
      expect(result.current.head?.branch).toBe('main');
      expect(result.current.branchSource).toBe('local');
    });
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => {
      expect(gitContext.watch).toHaveBeenCalledTimes(2);
      expect(result.current.head?.branch).toBe('main');
    });
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(gitContext.watch).toHaveBeenCalledTimes(3));
    const [directory, consumer] = gitContext.watch.mock.calls[0];
    expect(gitContext.watch.mock.calls).toEqual(Array.from({ length: 3 }, () => [directory, consumer]));
    unmount();
    expect(gitContext.unwatch).toHaveBeenCalledExactlyOnceWith('/local/project', consumer);
  });

  it('counts Host watch renewals on focus and on the timer, then stops on unmount', async () => {
    const directory = path.resolve('watch-budget-project');
    const session = { ...sessionBase, id: 'watch-budget', workingDir: directory };
    const owner = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
    const document = { id: 'watch-document', signal: new AbortController().signal };
    const stream = { id: 'watch-stream', owner, signal: new AbortController().signal };
    const reconnect = vi.fn();
    const invoke = vi.fn<HostIpcProxy['invoke']>().mockResolvedValue(undefined);
    const watchClient = createHostGitWatchClient({ invoke }, () => owner, reconnect);
    watchClient.update(stream);

    const gitContext = makeGitContext();
    gitContext.getForSession.mockResolvedValue({
      workdir: directory,
      head: { kind: 'branch', branch: 'main', shortSha: null },
      source: 'local',
    });
    gitContext.listPrRefs.mockResolvedValue([]);
    gitContext.watch.mockImplementation((workdir, consumer) => watchClient.change(document, workdir, consumer, true));
    gitContext.unwatch.mockImplementation((workdir, consumer) => watchClient.change(document, workdir, consumer, false));
    window.electronAPI = { gitContext, deviceLink: { invoke: vi.fn() } } as never;

    const expectedRead = { sessionId: session.id, workingDir: directory, worktreePath: null };
    const expectedWatch = [expect.objectContaining({ channel: 'git-context:watch' }), [directory, stream.id], {
      id: document.id, signal: stream.signal,
    }];
    const expectBudget = (count: number) => {
      expect(gitContext.getForSession.mock.calls).toEqual(Array.from({ length: count }, () => [expectedRead]));
      expect(invoke.mock.calls).toEqual(Array.from({ length: count }, () => expectedWatch));
    };
    const advance = (milliseconds: number) => act(async () => { await vi.advanceTimersByTimeAsync(milliseconds); });

    vi.useFakeTimers();
    try {
      const { unmount } = renderHook(() => useSessionGitContext(session), { wrapper });
      try {
        await advance(0);
        expectBudget(1);
        for (const count of [2, 3]) {
          await act(async () => { window.dispatchEvent(new Event('focus')); });
          expectBudget(count);
        }
        for (const count of [4, 5]) {
          await advance(60_000);
          expectBudget(count);
        }
      } finally {
        unmount();
      }
      await advance(0);
      expect(invoke).toHaveBeenCalledTimes(6);
      expect(invoke).toHaveBeenLastCalledWith(
        expect.objectContaining({ channel: 'git-context:unwatch' }), [directory, stream.id],
        { id: document.id, signal: stream.signal },
      );
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      await advance(120_000);
      expect(gitContext.getForSession).toHaveBeenCalledTimes(5);
      expect(invoke).toHaveBeenCalledTimes(6);
      expect(reconnect).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('SSH 会话在本机 main 侧解析远端 HEAD,不注册本地 watcher', async () => {
    const gitContext = makeGitContext();
    gitContext.getForSession.mockResolvedValue({
      workdir: '/srv/project',
      head: { kind: 'branch', branch: 'feature/ssh', shortSha: null },
      source: 'remote',
    });
    gitContext.listPrRefs.mockResolvedValue([]);
    gitContext.getPrStatuses.mockResolvedValue([]);
    window.electronAPI = {
      gitContext,
      deviceLink: { invoke: vi.fn() },
    } as never;

    const session = { ...sessionBase, remoteHostId: 'ssh-1' };
    const { result, unmount } = renderHook(() => useSessionGitContext(session), { wrapper });

    await waitFor(() => expect(result.current.head?.branch).toBe('feature/ssh'));
    expect(gitContext.getForSession).toHaveBeenCalledWith({
      sessionId: 'session-1',
      workingDir: '/remote/project',
      worktreePath: null,
      remoteHostId: 'ssh-1',
    });
    expect(gitContext.onChanged).not.toHaveBeenCalled();
    expect(gitContext.watch).not.toHaveBeenCalled();
    expect(gitContext.listAllPrRefs).toHaveBeenCalled();
    unmount();
    expect(gitContext.unwatch).not.toHaveBeenCalled();
  });

  it('device-link 会话把 HEAD、PR 引用和状态查询全部发往被控端', async () => {
    const gitContext = makeGitContext();
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === 'git-context:get-for-session') {
        return {
          workdir: '/controlled/repo',
          head: { kind: 'branch', branch: 'feature/device', shortSha: null },
          source: 'remote',
        };
      }
      if (channel === 'git-context:pr-refs:list') {
        return [
          {
            id: 'ref-1',
            sessionId: 'session-1',
            owner: 'octo',
            repo: 'repo',
            prNumber: 42,
            url: 'https://github.com/octo/repo/pull/42',
            firstSeenAt: 1,
            lastSeenAt: 2,
          },
        ];
      }
      return [
        {
          ok: true,
          owner: 'octo',
          repo: 'repo',
          prNumber: 42,
          status: 'open',
          title: 'Remote PR',
          htmlUrl: 'https://github.com/octo/repo/pull/42',
          branch: 'feature/device',
          unresolvedCount: 0,
        },
      ];
    });
    gitContext.getForSession.mockRejectedValue(new Error('must use device-link'));
    gitContext.listPrRefs.mockRejectedValue(new Error('must use device-link'));
    gitContext.getPrStatuses.mockRejectedValue(new Error('must use device-link'));
    window.electronAPI = {
      gitContext,
      deviceLink: { invoke },
    } as never;

    const session = { ...sessionBase, deviceLinkDeviceId: 'device-1', remoteHostId: 'ssh-1' };
    const { result, unmount } = renderHook(() => useSessionGitContext(session), { wrapper });

    await waitFor(() => {
      expect(result.current.head?.branch).toBe('feature/device');
      expect(result.current.prRefs).toHaveLength(1);
      expect(result.current.prStatuses.size).toBe(1);
    });
    expect(invoke).toHaveBeenCalledWith('device-1', 'git-context:get-for-session', [
      expect.objectContaining({ sessionId: 'session-1', remoteHostId: 'ssh-1' }),
    ]);
    expect(invoke).toHaveBeenCalledWith('device-1', 'git-context:pr-refs:list', ['session-1']);
    expect(invoke).toHaveBeenCalledWith('device-1', 'git-context:pr-status', [
      { sessionId: 'session-1', queries: [{ owner: 'octo', repo: 'repo', prNumber: 42 }] },
    ]);
    expect(gitContext.onChanged).not.toHaveBeenCalled();
    unmount();
    expect(gitContext.watch).not.toHaveBeenCalled();
    expect(gitContext.unwatch).not.toHaveBeenCalled();
  });

  it('切换任务或被控端断链时清掉旧的 Git / PR 展示', async () => {
    let disconnected = false;
    const gitContext = makeGitContext();
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (disconnected) throw new Error('disconnected');
      if (channel === 'git-context:get-for-session') {
        return {
          workdir: '/controlled/repo',
          head: { kind: 'branch', branch: 'feature/device', shortSha: null },
          source: 'remote',
        };
      }
      if (channel === 'git-context:pr-refs:list') {
        return [
          {
            id: 'ref-1',
            sessionId: (args[0] as string) ?? 'session-1',
            owner: 'octo',
            repo: 'repo',
            prNumber: 42,
            url: 'https://github.com/octo/repo/pull/42',
            firstSeenAt: 1,
            lastSeenAt: 2,
          },
        ];
      }
      return [
        {
          ok: true,
          owner: 'octo',
          repo: 'repo',
          prNumber: 42,
          status: 'open',
          title: 'Remote PR',
          htmlUrl: 'https://github.com/octo/repo/pull/42',
          branch: 'feature/device',
          unresolvedCount: 0,
        },
      ];
    });
    window.electronAPI = {
      gitContext,
      deviceLink: { invoke },
    } as never;

    const first = { ...sessionBase, deviceLinkDeviceId: 'device-1' };
    const { result, rerender, unmount } = renderHook(
      ({ session }: { session: Session }) => useSessionGitContext(session),
      { initialProps: { session: first }, wrapper },
    );
    await waitFor(() => {
      expect(result.current.head?.branch).toBe('feature/device');
      expect(result.current.prRefs).toHaveLength(1);
    });

    disconnected = true;
    rerender({ session: { ...first, id: 'session-2' } });
    await waitFor(() => {
      expect(result.current.head).toBeNull();
      expect(result.current.prRefs).toHaveLength(0);
      expect(result.current.prStatuses.size).toBe(0);
    });
    unmount();
  });

  it.each([
    {
      label: 'Agent 进入仓库时显示分支',
      dir: {
        workdir: '/Users/me/repo',
        head: { kind: 'branch', branch: 'feature/dialogue', shortSha: null },
        source: 'telemetry',
      },
    },
    {
      label: '对话目录不是 git 仓库时分支为空',
      dir: { workdir: null, head: null, source: null },
    },
  ])('对话任务照常返回消息里的 PR:$label', async ({ dir }) => {
    const gitContext = makeGitContext();
    gitContext.getForSession.mockResolvedValue(dir);
    const prRef = {
      id: 'ref-1',
      sessionId: 'session-1',
      owner: 'octo',
      repo: 'repo',
      prNumber: 7,
      url: 'https://github.com/octo/repo/pull/7',
      firstSeenAt: 1,
      lastSeenAt: 2,
    };
    gitContext.listAllPrRefs.mockResolvedValue([prRef]);
    gitContext.listPrRefs.mockResolvedValue([prRef]);
    gitContext.getPrStatuses.mockResolvedValue([
      {
        ok: true,
        owner: 'octo',
        repo: 'repo',
        prNumber: 7,
        status: 'merged',
        title: 'Dialogue PR',
        htmlUrl: 'https://github.com/octo/repo/pull/7',
        branch: 'feature/x',
        unresolvedCount: 0,
      },
    ]);
    window.electronAPI = {
      gitContext,
      deviceLink: { invoke: vi.fn() },
    } as never;

    const session = { ...sessionBase, workspaceKind: 'dialogue' as const };
    const { result, unmount } = renderHook(() => useSessionGitContext(session), { wrapper });

    await waitFor(() => {
      expect(gitContext.getForSession).toHaveBeenCalled();
      expect(result.current.prRefs).toHaveLength(1);
      expect(result.current.prStatuses.size).toBe(1);
    });
    await waitFor(() => expect(result.current.head).toEqual(dir.head));
    if (dir.workdir) {
      expect(gitContext.watch).toHaveBeenCalledWith(dir.workdir, expect.any(String));
    } else {
      expect(gitContext.watch).not.toHaveBeenCalled();
    }
    unmount();
  });

  it('切回看过的任务立即显示它自己上次的分支,不借用上一个任务的值', async () => {
    const gitContext = makeGitContext();
    const pending: Array<(value: unknown) => void> = [];
    gitContext.getForSession.mockImplementation(
      () => new Promise((resolve) => pending.push(resolve)),
    );
    gitContext.listPrRefs.mockResolvedValue([]);
    gitContext.getPrStatuses.mockResolvedValue([]);
    window.electronAPI = { gitContext, deviceLink: { invoke: vi.fn() } } as never;
    const branch = (name: string) => ({
      workdir: `/repo/${name}`,
      head: { kind: 'branch', branch: name, shortSha: null },
      source: 'worktree',
    });
    const a = { ...sessionBase, id: 'switch-a' };
    const b = { ...sessionBase, id: 'switch-b' };
    const { result, rerender, unmount } = renderHook(
      ({ session }: { session: Session }) => useSessionGitContext(session),
      { initialProps: { session: a }, wrapper },
    );
    pending.shift()!(branch('feature/a'));
    await waitFor(() => expect(result.current.head?.branch).toBe('feature/a'));

    rerender({ session: b });
    expect(result.current.head).toBeNull();
    pending.shift()!(branch('feature/b'));
    await waitFor(() => expect(result.current.head?.branch).toBe('feature/b'));

    rerender({ session: a });
    expect(result.current.head?.branch).toBe('feature/a');
    expect(result.current.branchSource).toBe('worktree');
    pending.shift()!(branch('feature/a2'));
    await waitFor(() => expect(result.current.head?.branch).toBe('feature/a2'));
    unmount();
  });

  it('同一任务的依赖变化在新结果回来前保留当前分支', async () => {
    const gitContext = makeGitContext();
    const pending: Array<(value: unknown) => void> = [];
    gitContext.getForSession.mockImplementation(
      () => new Promise((resolve) => pending.push(resolve)),
    );
    gitContext.listPrRefs.mockResolvedValue([]);
    gitContext.getPrStatuses.mockResolvedValue([]);
    window.electronAPI = { gitContext, deviceLink: { invoke: vi.fn() } } as never;
    const session: Session = { ...sessionBase, id: 'deps-change', workingDir: null };
    const { result, rerender, unmount } = renderHook(
      ({ session }: { session: Session }) => useSessionGitContext(session),
      { initialProps: { session }, wrapper },
    );
    pending.shift()!({
      workdir: '/repo',
      head: { kind: 'branch', branch: 'main', shortSha: null },
      source: 'telemetry',
    });
    await waitFor(() => expect(result.current.head?.branch).toBe('main'));

    rerender({ session: { ...session, workingDir: '/repo' } });
    await waitFor(() => expect(gitContext.getForSession).toHaveBeenCalledTimes(2));
    expect(result.current.head?.branch).toBe('main');
    pending.shift()!({ workdir: '/repo', head: null, source: null });
    await waitFor(() => expect(result.current.head).toBeNull());
    unmount();
  });

  it('被控端标记断线时跳过 HEAD 与 PR 引用的隧道查询,重连后恢复', async () => {
    const gitContext = makeGitContext();
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === 'git-context:get-for-session') {
        return {
          workdir: '/controlled/repo',
          head: { kind: 'branch', branch: 'feature/offline', shortSha: null },
          source: 'remote',
        };
      }
      return [];
    });
    window.electronAPI = {
      gitContext,
      deviceLink: { invoke },
    } as never;

    const session = { ...sessionBase, id: 'session-disconnected-gate', deviceLinkDeviceId: 'device-1' };
    try {
      remoteProjectsStore.setDeviceSessions('device-1', 'Test Device', [session]);
      remoteProjectsStore.markDeviceDisconnected('device-1');

      const first = renderHook(() => useSessionGitContext(session), { wrapper });
      await act(async () => {
        await Promise.resolve();
      });
      expect(first.result.current.head).toBeNull();
      expect(invoke).not.toHaveBeenCalledWith(
        'device-1',
        'git-context:get-for-session',
        expect.anything(),
      );
      expect(invoke).not.toHaveBeenCalledWith('device-1', 'git-context:pr-refs:list', [
        'session-disconnected-gate',
      ]);

      await act(async () => {
        remoteProjectsStore.setDeviceSessions('device-1', 'Test Device', [session]);
      });
      await waitFor(() => expect(first.result.current.head?.branch).toBe('feature/offline'));
      first.unmount();

      const second = renderHook(() => useSessionGitContext(session), { wrapper });
      await waitFor(() => {
        expect(invoke).toHaveBeenCalledWith('device-1', 'git-context:pr-refs:list', [
          'session-disconnected-gate',
        ]);
      });
      second.unmount();
    } finally {
      remoteProjectsStore.removeDevice('device-1');
    }
  });
});

function setDocumentVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

function makeRemoteEventHarness() {
  const hiddenListeners = new Set<(hidden: boolean) => void>();
  const presenceListeners = new Set<
    (snap: {
      deviceId: string;
      online: boolean;
      busy?: boolean;
      remoteControlEnabled?: boolean;
      appVersion?: string;
    }) => void
  >();
  const statusListeners = new Set<
    (payload: {
      status: 'stopped' | 'connecting' | 'online';
      directDataDeviceIds?: string[];
      dataPathChangedDeviceId?: string;
    }) => void
  >();
  const peerReopenedListeners = new Set<(payload: { deviceId: string }) => void>();
  const peerResetListeners = new Set<(payload: { deviceId: string; offline?: boolean }) => void>();
  const responsivenessListeners = new Set<
    (payload: { deviceId: string; unresponsive: boolean; recovered?: boolean }) => void
  >();
  const accessRevokedListeners = new Set<(payload: { deviceId: string }) => void>();
  const controlTargetListeners = new Set<
    (payload: { deviceId: string; enabled: boolean; disabledControlDeviceIds: string[] }) => void
  >();
  const ownershipListeners = new Set<(payload: { standby: boolean }) => void>();
  const makeSubscriber = <T,>(set: Set<(payload: T) => void>) => {
    const unsub = vi.fn((cb: (payload: T) => void) => {
      set.delete(cb);
    });
    const subscribe = vi.fn((cb: (payload: T) => void) => {
      set.add(cb);
      return () => unsub(cb);
    });
    return { subscribe, unsub, set };
  };
  const hidden = makeSubscriber(hiddenListeners);
  const presence = makeSubscriber(presenceListeners);
  const status = makeSubscriber(statusListeners);
  const reopened = makeSubscriber(peerReopenedListeners);
  const reset = makeSubscriber(peerResetListeners);
  const responsiveness = makeSubscriber(responsivenessListeners);
  const accessRevoked = makeSubscriber(accessRevokedListeners);
  const controlTarget = makeSubscriber(controlTargetListeners);
  const ownership = makeSubscriber(ownershipListeners);
  return {
    onWindowHiddenChange: hidden.subscribe,
    deviceLinkEvents: {
      onPresenceChanged: presence.subscribe,
      onStatusChanged: status.subscribe,
      onPeerLinkReopened: reopened.subscribe,
      onPeerLinkReset: reset.subscribe,
      onResponsivenessChanged: responsiveness.subscribe,
      onAccessRevoked: accessRevoked.subscribe,
      onControlTargetChanged: controlTarget.subscribe,
      onOwnershipChanged: ownership.subscribe,
    },
    emitHidden: (value: boolean) => {
      for (const cb of [...hiddenListeners]) cb(value);
    },
    emitPresence: (snap: {
      deviceId: string;
      online: boolean;
      busy?: boolean;
      remoteControlEnabled?: boolean;
      appVersion?: string;
    }) => {
      for (const cb of [...presenceListeners]) cb(snap);
    },
    emitStatus: (payload: {
      status: 'stopped' | 'connecting' | 'online';
      directDataDeviceIds?: string[];
      dataPathChangedDeviceId?: string;
    }) => {
      for (const cb of [...statusListeners]) cb(payload);
    },
    emitPeerReopened: (deviceId: string) => {
      for (const cb of [...peerReopenedListeners]) cb({ deviceId });
    },
    emitPeerReset: (deviceId: string, offline?: boolean) => {
      for (const cb of [...peerResetListeners]) cb({ deviceId, offline });
    },
    emitResponsiveness: (deviceId: string, unresponsive: boolean, recovered?: boolean) => {
      for (const cb of [...responsivenessListeners]) cb({ deviceId, unresponsive, recovered });
    },
    emitAccessRevoked: (deviceId: string) => {
      for (const cb of [...accessRevokedListeners]) cb({ deviceId });
    },
    emitControlTargetChanged: (deviceId: string, enabled: boolean) => {
      for (const cb of [...controlTargetListeners]) {
        cb({ deviceId, enabled, disabledControlDeviceIds: enabled ? [] : [deviceId] });
      }
    },
    emitOwnershipChanged: (standby: boolean) => {
      for (const cb of [...ownershipListeners]) cb({ standby });
    },
    listenerCounts: () => ({
      hidden: hiddenListeners.size,
      presence: presenceListeners.size,
      status: statusListeners.size,
      reopened: peerReopenedListeners.size,
      reset: peerResetListeners.size,
      responsiveness: responsivenessListeners.size,
      accessRevoked: accessRevokedListeners.size,
      controlTarget: controlTargetListeners.size,
      ownership: ownershipListeners.size,
    }),
    unsubscribes: {
      unsubHidden: hidden.unsub,
      unsubPresence: presence.unsub,
      unsubStatus: status.unsub,
      unsubReopened: reopened.unsub,
      unsubReset: reset.unsub,
      unsubResponsiveness: responsiveness.unsub,
    },
  };
}

describe('useSessionGitContext remote polling gates, backoff, and recovery', () => {
  it('pauses remote polling when window or document is hidden, uses background scheduling for timers, refreshes on visible, and cleans up on unmount', async () => {
    vi.useFakeTimers();
    setDocumentVisibility('visible');
    const gitContext = makeGitContext();
    const harness = makeRemoteEventHarness();
    let branchSeq = 0;
    const invoke = vi.fn(
      async (
        _deviceId: string,
        channel: string,
        _args?: unknown[],
        _scheduling?: { background?: boolean },
      ) => {
        if (channel === 'git-context:get-for-session') {
          branchSeq += 1;
          return {
            workdir: '/controlled/repo',
            head: { kind: 'branch', branch: `branch-${branchSeq}`, shortSha: null },
            source: 'remote',
          };
        }
        return [];
      },
    );
    window.electronAPI = {
      gitContext,
      onWindowHiddenChange: harness.onWindowHiddenChange,
      deviceLink: { invoke, ...harness.deviceLinkEvents },
    } as never;

    const getForSessionCalls = () =>
      invoke.mock.calls.filter((call) => call[1] === 'git-context:get-for-session');
    const session = { ...sessionBase, id: 'poll-visibility-1', deviceLinkDeviceId: 'dev-vis' };

    try {
      const { result, unmount } = renderHook(() => useSessionGitContext(session), { wrapper });
      try {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(getForSessionCalls()).toHaveLength(1);
        expect(getForSessionCalls()[0]).toHaveLength(3);
        expect(result.current.head?.branch).toBe('branch-1');

        await act(async () => {
          await vi.advanceTimersByTimeAsync(60_000);
        });
        expect(getForSessionCalls()).toHaveLength(2);
        expect(getForSessionCalls()[1][3]).toEqual({ background: true });
        expect(result.current.head?.branch).toBe('branch-2');

        await act(async () => {
          harness.emitHidden(true);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(60 * 60_000);
        });
        expect(getForSessionCalls()).toHaveLength(2);

        await act(async () => {
          harness.emitHidden(false);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(getForSessionCalls()).toHaveLength(3);
        expect(getForSessionCalls()[2]).toHaveLength(3);
        expect(result.current.head?.branch).toBe('branch-3');

        await act(async () => {
          setDocumentVisibility('hidden');
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(60 * 60_000);
        });
        expect(getForSessionCalls()).toHaveLength(3);

        await act(async () => {
          setDocumentVisibility('visible');
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(getForSessionCalls()).toHaveLength(4);
      } finally {
        unmount();
      }
      expect(harness.listenerCounts()).toEqual({
        hidden: 0,
        presence: 0,
        status: 0,
        reopened: 0,
        reset: 0,
        responsiveness: 0,
        accessRevoked: 0,
        controlTarget: 0,
        ownership: 0,
      });

      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        await vi.advanceTimersByTimeAsync(10 * 60_000);
      });
      expect(getForSessionCalls()).toHaveLength(4);
    } finally {
      setDocumentVisibility('visible');
      vi.useRealTimers();
    }
  });

  it('defers initial remote polling when mounted in a prewarmed spare secondary window until assigned', async () => {
    vi.useFakeTimers();
    const originalUrl = window.location.href;
    window.history.replaceState(null, '', '?secondaryWindow=1&spare=1');
    __resetSecondaryWindowStateForTests();
    const gitContext = makeGitContext();
    const invoke = vi.fn(async (_deviceId: string, channel: string) =>
      channel === 'git-context:get-for-session'
        ? {
            workdir: '/controlled/repo',
            head: { kind: 'branch', branch: 'assigned-branch', shortSha: null },
            source: 'remote',
          }
        : [],
    );
    window.electronAPI = { gitContext, deviceLink: { invoke } } as never;
    const session = { ...sessionBase, id: 'poll-spare-1', deviceLinkDeviceId: 'dev-spare' };

    try {
      const { result, unmount } = renderHook(() => useSessionGitContext(session), { wrapper });
      try {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(5 * 60_000);
        });
        expect(invoke).not.toHaveBeenCalled();
        expect(result.current.head).toBeNull();

        await act(async () => {
          applySecondaryWindowAssignment({
            assignmentId: 1,
            sessionId: 'poll-spare-1',
            deviceId: 'dev-spare',
          });
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(invoke).toHaveBeenCalledWith(
          'dev-spare',
          'git-context:get-for-session',
          [expect.objectContaining({ sessionId: 'poll-spare-1' })],
        );
        expect(result.current.head?.branch).toBe('assigned-branch');
      } finally {
        unmount();
      }
    } finally {
      __resetSecondaryWindowStateForTests();
      window.history.replaceState(null, '', originalUrl);
      vi.useRealTimers();
    }
  });

  it('skips remote polling while unresponsive, offline, or relay-stopped and wakes precisely on target peer recovery', async () => {
    vi.useFakeTimers();
    setDocumentVisibility('visible');
    const gitContext = makeGitContext();
    const harness = makeRemoteEventHarness();
    const invoke = vi.fn(async (_deviceId: string, channel: string) =>
      channel === 'git-context:get-for-session'
        ? {
            workdir: '/controlled/repo',
            head: { kind: 'branch', branch: 'recovered-branch', shortSha: null },
            source: 'remote',
          }
        : [],
    );
    window.electronAPI = {
      gitContext,
      onWindowHiddenChange: harness.onWindowHiddenChange,
      deviceLink: { invoke, ...harness.deviceLinkEvents },
    } as never;

    const getForSessionCalls = () =>
      invoke.mock.calls.filter((call) => call[1] === 'git-context:get-for-session');
    const session = { ...sessionBase, id: 'poll-circuit-1', deviceLinkDeviceId: 'dev-cb' };

    unresponsiveDevicesStore.apply('dev-cb', true);
    try {
      const { result, unmount } = renderHook(() => useSessionGitContext(session), { wrapper });
      try {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(60 * 60_000);
          window.dispatchEvent(new Event('focus'));
        });
        expect(getForSessionCalls()).toHaveLength(0);

        await act(async () => {
          unresponsiveDevicesStore.apply('dev-cb', false);
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(getForSessionCalls()).toHaveLength(1);
        expect(result.current.head?.branch).toBe('recovered-branch');

        await act(async () => {
          harness.emitPresence({ deviceId: 'dev-cb', online: false });
          await vi.advanceTimersByTimeAsync(60 * 60_000);
          window.dispatchEvent(new Event('focus'));
        });
        expect(getForSessionCalls()).toHaveLength(1);

        await act(async () => {
          harness.emitPresence({ deviceId: 'other-peer', online: true });
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(getForSessionCalls()).toHaveLength(1);

        await act(async () => {
          harness.emitPresence({ deviceId: 'dev-cb', online: true });
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(getForSessionCalls()).toHaveLength(2);

        await act(async () => {
          harness.emitStatus({ status: 'stopped' });
          await vi.advanceTimersByTimeAsync(10 * 60_000);
        });
        expect(getForSessionCalls()).toHaveLength(2);

        await act(async () => {
          harness.emitStatus({ status: 'stopped', directDataDeviceIds: ['dev-cb'] });
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(getForSessionCalls()).toHaveLength(3);

        await act(async () => {
          harness.emitStatus({ status: 'stopped', directDataDeviceIds: [] });
          await vi.advanceTimersByTimeAsync(5 * 60_000);
        });
        expect(getForSessionCalls()).toHaveLength(3);

        await act(async () => {
          harness.emitStatus({ status: 'online' });
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(getForSessionCalls()).toHaveLength(4);
      } finally {
        unmount();
      }
    } finally {
      unresponsiveDevicesStore.clearAll();
      setDocumentVisibility('visible');
      vi.useRealTimers();
    }
  });

  it('backs off exponentially on transient failures up to 15m and resets immediately on success or reconnect', async () => {
    vi.useFakeTimers();
    setDocumentVisibility('visible');
    const gitContext = makeGitContext();
    const harness = makeRemoteEventHarness();
    let shouldFail = true;
    const invoke = vi.fn(
      async (
        _deviceId: string,
        channel: string,
        _args?: unknown[],
        _scheduling?: { background?: boolean },
      ) => {
        if (channel !== 'git-context:get-for-session') return [];
        if (shouldFail) throw new Error('[DEVICE_LINK_TIMEOUT] SYNC_FAILED');
        return {
          workdir: '/controlled/repo',
          head: { kind: 'branch', branch: 'healthy-again', shortSha: null },
          source: 'remote',
        };
      },
    );
    window.electronAPI = {
      gitContext,
      onWindowHiddenChange: harness.onWindowHiddenChange,
      deviceLink: { invoke, ...harness.deviceLinkEvents },
    } as never;

    const getForSessionCalls = () =>
      invoke.mock.calls.filter((call) => call[1] === 'git-context:get-for-session');
    const session = { ...sessionBase, id: 'poll-backoff-1', deviceLinkDeviceId: 'dev-backoff' };

    try {
      const { result, unmount } = renderHook(() => useSessionGitContext(session), { wrapper });
      try {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(getForSessionCalls()).toHaveLength(1);

        await act(async () => {
          await vi.advanceTimersByTimeAsync(119_999);
          window.dispatchEvent(new Event('focus'));
        });
        expect(getForSessionCalls()).toHaveLength(1);

        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
        });
        expect(getForSessionCalls()).toHaveLength(2);
        expect(getForSessionCalls()[1][3]).toEqual({ background: true });

        await act(async () => {
          await vi.advanceTimersByTimeAsync(239_999);
        });
        expect(getForSessionCalls()).toHaveLength(2);

        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
        });
        expect(getForSessionCalls()).toHaveLength(3);

        await act(async () => {
          await vi.advanceTimersByTimeAsync(4 * 60_000);
        });
        expect(getForSessionCalls()).toHaveLength(3);

        await act(async () => {
          await vi.advanceTimersByTimeAsync(4 * 60_000);
        });
        expect(getForSessionCalls()).toHaveLength(4);

        await act(async () => {
          await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
        });
        expect(getForSessionCalls()).toHaveLength(4);

        shouldFail = false;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
        });
        expect(getForSessionCalls()).toHaveLength(5);
        expect(result.current.head?.branch).toBe('healthy-again');

        shouldFail = true;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(60_000);
        });
        expect(getForSessionCalls()).toHaveLength(6);

        shouldFail = false;
        await act(async () => {
          harness.emitPeerReopened('dev-backoff');
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(getForSessionCalls()).toHaveLength(7);
        expect(result.current.head?.branch).toBe('healthy-again');
      } finally {
        unmount();
      }
    } finally {
      setDocumentVisibility('visible');
      vi.useRealTimers();
    }
  });

  it('stops polling when channel is not allowed remotely until peer reconnects or upgrades', async () => {
    vi.useFakeTimers();
    setDocumentVisibility('visible');
    const gitContext = makeGitContext();
    const harness = makeRemoteEventHarness();
    let unsupported = true;
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel !== 'git-context:get-for-session') return [];
      if (unsupported) {
        throw new Error(
          "[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'git-context:get-for-session' not allowed remotely",
        );
      }
      return {
        workdir: '/controlled/repo',
        head: { kind: 'branch', branch: 'upgraded-host', shortSha: null },
        source: 'remote',
      };
    });
    window.electronAPI = {
      gitContext,
      onWindowHiddenChange: harness.onWindowHiddenChange,
      deviceLink: { invoke, ...harness.deviceLinkEvents },
    } as never;

    const getForSessionCalls = () =>
      invoke.mock.calls.filter((call) => call[1] === 'git-context:get-for-session');
    const session = { ...sessionBase, id: 'poll-unsupported-1', deviceLinkDeviceId: 'dev-old-host' };

    try {
      const { result, unmount } = renderHook(() => useSessionGitContext(session), { wrapper });
      try {
        await act(async () => {
          harness.emitPresence({
            deviceId: 'dev-old-host',
            online: true,
            appVersion: '0.1.174',
          });
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(getForSessionCalls()).toHaveLength(1);

        await act(async () => {
          window.dispatchEvent(new Event('focus'));
          window.dispatchEvent(new Event('focus'));
          await vi.advanceTimersByTimeAsync(30 * 60_000);
        });
        expect(getForSessionCalls()).toHaveLength(1);

        unsupported = false;
        await act(async () => {
          harness.emitPresence({
            deviceId: 'dev-old-host',
            online: true,
            appVersion: '0.1.175',
          });
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(getForSessionCalls()).toHaveLength(2);
        expect(result.current.head?.branch).toBe('upgraded-host');
      } finally {
        unmount();
      }
    } finally {
      setDocumentVisibility('visible');
      vi.useRealTimers();
    }
  });

  it.each(['local', 'ssh', 'device', 'hidden', 'timeout'])(
    'coalesces focus during a pending HEAD read and respects visibility and backoff (%s)',
    async (mode) => {
      vi.useFakeTimers();
      setDocumentVisibility('visible');
      const gitContext = makeGitContext();
      const session = {
        ...sessionBase,
        id: `focus-pending-${mode}`,
        remoteHostId: mode === 'ssh' ? 'ssh-1' : null,
        deviceLinkDeviceId: mode === 'local' || mode === 'ssh' ? undefined : 'dev-focus',
      };
      const snapshot = (branch: string) => ({
        workdir: session.workingDir,
        head: { kind: 'branch', branch, shortSha: null },
        source: mode === 'local' ? 'workingDir' : 'remote',
      });
      let finish!: () => void;
      const read = vi.fn().mockImplementationOnce(() => new Promise((resolve, reject) => {
        finish = () => mode === 'timeout'
          ? reject(new Error('[DEVICE_LINK_TIMEOUT] timeout'))
          : resolve(snapshot('old'));
      })).mockResolvedValue(snapshot('current'));
      gitContext.getForSession = read;
      gitContext.listPrRefs.mockResolvedValue([]);
      const invoke = (_id: string, channel: string) =>
        channel === 'git-context:get-for-session' ? read() : Promise.resolve([]);
      window.electronAPI = { gitContext, deviceLink: { invoke } } as never;
      const { result, unmount } = renderHook(() => useSessionGitContext(session), { wrapper });
      try {
        window.dispatchEvent(new Event('focus'));
        window.dispatchEvent(new Event('focus'));
        expect(read).toHaveBeenCalledTimes(1);
        if (mode === 'hidden') {
          setDocumentVisibility('hidden');
          document.dispatchEvent(new Event('visibilitychange'));
        }
        await act(async () => { finish(); });
        if (mode === 'hidden' || mode === 'timeout') {
          await act(async () => { await vi.advanceTimersByTimeAsync(119_999); });
          expect(read).toHaveBeenCalledTimes(1);
          await act(async () => {
            setDocumentVisibility('visible');
            document.dispatchEvent(new Event('visibilitychange'));
            await vi.advanceTimersByTimeAsync(1);
          });
        }
        expect(result.current.head?.branch).toBe('current');
        expect(read).toHaveBeenCalledTimes(2);
      } finally {
        unmount();
        setDocumentVisibility('visible');
        vi.useRealTimers();
      }
    },
  );

  it.each(['timeout', 'disconnected', 'signal', 'closed', 'empty'])(
    'SSH focus refresh clears a previous branch only after a successful empty probe (%s)',
    async (mode) => {
      const session = { ...sessionBase, id: `ssh-probe-${mode}`, remoteHostId: 'ssh-1' };
      const gitContext = makeGitContext();
      let connected = true;
      const exec = vi.fn().mockResolvedValueOnce({ stdout: 'branch:main\n' });
      if (mode === 'timeout') exec.mockRejectedValueOnce(new Error('timeout'));
      else if (mode === 'signal') exec.mockResolvedValueOnce({ stdout: '', exitCode: null });
      else if (mode === 'closed') exec.mockResolvedValueOnce({ stdout: '', exitCode: undefined });
      else exec.mockResolvedValueOnce({ stdout: '', exitCode: 0 });
      const read = vi.fn(() => resolveRemoteSessionGitDir({
        host: { getStatus: () => connected ? 'ready' : 'disconnected', exec },
        fallbackWorkingDir: '/repo',
        fallbackWorktreePath: null,
      }));
      gitContext.getForSession = read;
      gitContext.listPrRefs.mockResolvedValue([]);
      window.electronAPI = { gitContext } as never;
      const { result, unmount } = renderHook(() => useSessionGitContext(session), { wrapper });
      try {
        await act(async () => {
          connected = mode !== 'disconnected';
          window.dispatchEvent(new Event('focus'));
        });
        expect(read).toHaveBeenCalledTimes(2);
        expect(result.current.head?.branch).toBe(mode === 'empty' ? undefined : 'main');
      } finally {
        unmount();
      }
    },
  );

  it('对端 SSH 超时不触发 Device Link 退避，恢复后聚焦立即刷新', async () => {
    vi.useFakeTimers();
    const session = {
      ...sessionBase, id: 'peer-ssh', deviceLinkDeviceId: 'dev-focus', remoteHostId: 'ssh-1',
    };
    const exec = vi.fn().mockResolvedValueOnce({ stdout: 'branch:main\n', exitCode: 0 })
      .mockRejectedValue(new Error('timeout'));
    const invoke = (_id: string, channel: string) =>
      channel === 'git-context:get-for-session'
        ? resolveRemoteSessionGitDir({
            host: { getStatus: () => 'ready', exec },
            fallbackWorkingDir: '/repo',
            fallbackWorktreePath: null,
          })
        : Promise.resolve([]);
    window.electronAPI = { gitContext: makeGitContext(), deviceLink: { invoke } } as never;
    const { result, unmount } = renderHook(() => useSessionGitContext(session), { wrapper });
    try {
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      expect(exec).toHaveBeenCalledTimes(2);
      expect(result.current.head?.branch).toBe('main');
      await act(async () => { await vi.advanceTimersByTimeAsync(600_000); });
      expect(result.current.head).toBeNull();
      exec.mockResolvedValue({ stdout: 'branch:current\n', exitCode: 0 });
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      expect(result.current.head?.branch).toBe('current');
      expect(exec).toHaveBeenCalledTimes(13);
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it.each(['local', 'ssh', 'device'])(
    'publishes each success and keeps it cached when a focus refresh times out (%s)',
    async (mode) => {
      const gitContext = makeGitContext();
      const session = {
        ...sessionBase,
        id: `focus-cache-${mode}`,
        remoteHostId: mode === 'ssh' ? 'ssh-1' : null,
        deviceLinkDeviceId: mode === 'device' ? 'dev-focus' : undefined,
      };
      let succeed!: (branch: string) => void;
      let timeout!: () => void;
      const read = vi.fn(() => new Promise((resolve, reject) => {
        succeed = (branch) => resolve({
          workdir: session.workingDir,
          head: { kind: 'branch', branch, shortSha: null },
          source: 'workingDir',
        });
        timeout = () => reject(new Error('timeout'));
      }));
      gitContext.getForSession = read;
      gitContext.listPrRefs.mockResolvedValue([]);
      const invoke = (_id: string, channel: string) =>
        channel === 'git-context:get-for-session' ? read() : Promise.resolve([]);
      window.electronAPI = { gitContext, deviceLink: { invoke } } as never;
      const { result, unmount } = renderHook(() => useSessionGitContext(session), { wrapper });
      try {
        for (const branch of ['first', 'second']) {
          window.dispatchEvent(new Event('focus'));
          await act(async () => { succeed(branch); });
          expect(result.current.head?.branch).toBe(branch);
          if (mode === 'local') expect(gitContext.watch).toHaveBeenCalled();
        }
        expect(read).toHaveBeenCalledTimes(3);
        await act(async () => { timeout(); });
        expect(result.current.head?.branch).toBe('second');
      } finally {
        unmount();
      }
      const reopened = renderHook(() => useSessionGitContext(session), { wrapper });
      try {
        expect(reopened.result.current.head?.branch).toBe('second');
      } finally {
        reopened.unmount();
      }
    },
  );

  it('prevents concurrent overlapping calls on focus/timer and retries immediately when recovery happens mid-flight', async () => {
    vi.useFakeTimers();
    setDocumentVisibility('visible');
    const gitContext = makeGitContext();
    const harness = makeRemoteEventHarness();
    const pending: Array<{
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
    }> = [];
    const invoke = vi.fn((_deviceId: string, channel: string) => {
      if (channel !== 'git-context:get-for-session') return Promise.resolve([]);
      return new Promise((resolve, reject) => {
        pending.push({ resolve, reject });
      });
    });
    window.electronAPI = {
      gitContext,
      onWindowHiddenChange: harness.onWindowHiddenChange,
      deviceLink: { invoke, ...harness.deviceLinkEvents },
    } as never;

    const getForSessionCalls = () =>
      invoke.mock.calls.filter((call) => call[1] === 'git-context:get-for-session');
    const session = { ...sessionBase, id: 'poll-inflight-1', deviceLinkDeviceId: 'dev-inflight' };

    try {
      const { result, unmount } = renderHook(() => useSessionGitContext(session), { wrapper });
      try {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(getForSessionCalls()).toHaveLength(1);

        await act(async () => {
          window.dispatchEvent(new Event('focus'));
          window.dispatchEvent(new Event('focus'));
          await vi.advanceTimersByTimeAsync(5 * 60_000);
        });
        expect(getForSessionCalls()).toHaveLength(1);

        await act(async () => {
          harness.emitPeerReopened('dev-inflight');
          pending.shift()!.reject(new Error('[DEVICE_LINK_TIMEOUT] stale failure'));
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(getForSessionCalls()).toHaveLength(2);

        await act(async () => {
          pending.shift()!.resolve({
            workdir: '/controlled/repo',
            head: { kind: 'branch', branch: 'post-reopen', shortSha: null },
            source: 'remote',
          });
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(result.current.head?.branch).toBe('post-reopen');
      } finally {
        unmount();
      }
    } finally {
      setDocumentVisibility('visible');
      vi.useRealTimers();
    }
  });

  it('does not bypass exponential backoff on routine online presence busy ticks or steady online status events', async () => {
    vi.useFakeTimers();
    setDocumentVisibility('visible');
    const gitContext = makeGitContext();
    const harness = makeRemoteEventHarness();
    let shouldFail = true;
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel !== 'git-context:get-for-session') return [];
      if (shouldFail) throw new Error('[DEVICE_LINK_TIMEOUT] SYNC_FAILED');
      return {
        workdir: '/controlled/repo',
        head: { kind: 'branch', branch: 'after-true-recovery', shortSha: null },
        source: 'remote',
      };
    });
    window.electronAPI = {
      gitContext,
      onWindowHiddenChange: harness.onWindowHiddenChange,
      deviceLink: { invoke, ...harness.deviceLinkEvents },
    } as never;

    const getForSessionCalls = () =>
      invoke.mock.calls.filter((call) => call[1] === 'git-context:get-for-session');
    const session = { ...sessionBase, id: 'poll-busy-1', deviceLinkDeviceId: 'dev-busy' };

    try {
      const { result, unmount } = renderHook(() => useSessionGitContext(session), { wrapper });
      try {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(getForSessionCalls()).toHaveLength(1);

        await act(async () => {
          harness.emitPresence({ deviceId: 'dev-busy', online: true, busy: true, appVersion: '0.1.174' });
          harness.emitPresence({ deviceId: 'dev-busy', online: true, busy: false, appVersion: '0.1.174' });
          harness.emitPresence({ deviceId: 'dev-busy', online: true, busy: true, appVersion: '0.1.174' });
          harness.emitStatus({ status: 'online' });
          harness.emitStatus({ status: 'online' });
          await vi.advanceTimersByTimeAsync(60_000);
        });
        expect(getForSessionCalls()).toHaveLength(1);

        shouldFail = false;
        await act(async () => {
          harness.emitPresence({ deviceId: 'dev-busy', online: false });
          harness.emitPresence({ deviceId: 'dev-busy', online: true, busy: false, appVersion: '0.1.174' });
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(getForSessionCalls()).toHaveLength(2);
        expect(result.current.head?.branch).toBe('after-true-recovery');
      } finally {
        unmount();
      }
    } finally {
      setDocumentVisibility('visible');
      vi.useRealTimers();
    }
  });

  it('hides cached Git and PR information immediately when the same session becomes scoped', async () => {
    const gitContext = makeGitContext();
    const session = { ...sessionBase, id: 'cached-before-sharing' };
    const ref = { id: 'pr', sessionId: session.id, owner: 'a', repo: 'b', prNumber: 1 };
    gitContext.getForSession.mockResolvedValue({ head: { branch: 'main' }, source: 'remote' });
    gitContext.listAllPrRefs.mockResolvedValue([ref]);
    gitContext.listPrRefs.mockResolvedValue([ref]);
    gitContext.getPrStatuses.mockResolvedValue([{ ...ref, ok: true, status: 'open' }]);
    const invoke = vi.fn().mockResolvedValue([]);
    window.electronAPI = { gitContext, deviceLink: { invoke } } as never;
    const { result, rerender, unmount } = renderHook(
      (value: Session) => useSessionGitContext(value),
      { wrapper, initialProps: session },
    );
    try {
      await act(async () => {});
      expect(result.current.head?.branch).toBe('main');
      expect(result.current.prStatuses.size).toBe(1);
      rerender({ ...session, deviceLinkDeviceId: sharedTaskHostPeer('task-1', 'host-1') });
      expect(result.current).toEqual({ head: null, branchSource: null, prRefs: [], prStatuses: new Map() });
      expect(invoke).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });

  it.each([sharedTaskHostPeer('task-1', 'host-1'), providerShareHostPeer('share-1', 'host-1')])(
    'never reads Git or PRs for a scoped peer %s, including on focus and reconnect',
    async (deviceLinkDeviceId) => {
      vi.useFakeTimers();
      vi.spyOn(document, 'hasFocus').mockReturnValue(true);
      const gitContext = makeGitContext();
      const harness = makeRemoteEventHarness();
      const invoke = vi.fn().mockRejectedValue(new Error('[PERMISSION_DENIED] denied'));
      window.electronAPI = { gitContext, deviceLink: { invoke, ...harness.deviceLinkEvents } } as never;
      const { result, unmount } = renderHook(
        () => useSessionGitContext({ ...sessionBase, deviceLinkDeviceId }),
        { wrapper },
      );
      try {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
          for (let i = 0; i < 3; i++) {
            window.dispatchEvent(new Event('focus'));
            await vi.advanceTimersByTimeAsync(1000);
          }
          harness.emitPeerReopened(deviceLinkDeviceId);
          await vi.advanceTimersByTimeAsync(60_000);
        });
        expect(invoke).not.toHaveBeenCalled();
        expect(gitContext.getForSession).not.toHaveBeenCalled();
        expect(gitContext.watch).not.toHaveBeenCalled();
        expect(gitContext.onChanged).not.toHaveBeenCalled();
        expect(gitContext.listPrRefs).not.toHaveBeenCalled();
        expect(gitContext.getPrStatuses).not.toHaveBeenCalled();
        expect(result.current).toEqual({ head: null, branchSource: null, prRefs: [], prStatuses: new Map() });
      } finally {
        unmount();
        vi.useRealTimers();
      }
    },
  );

  it('stops denied HEAD reads until the same link reopens or resets', async () => {
    vi.useFakeTimers();
    const harness = makeRemoteEventHarness();
    const reads = vi.fn().mockRejectedValue(new Error("Error invoking remote method 'device-link:invoke': Error: [PERMISSION_DENIED] denied"));
    const invoke = (_peer: string, channel: string) => channel === 'git-context:get-for-session' ? reads() : Promise.resolve([]);
    window.electronAPI = { gitContext: makeGitContext(), deviceLink: { invoke, ...harness.deviceLinkEvents } } as never;
    const { unmount } = renderHook(
      () => useSessionGitContext({ ...sessionBase, id: 'denied-head', deviceLinkDeviceId: 'home' }),
      { wrapper },
    );
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
        window.dispatchEvent(new Event('focus'));
        harness.emitPeerReopened('other');
        await vi.advanceTimersByTimeAsync(16 * 60_000);
      });
      expect(reads).toHaveBeenCalledTimes(1);
      await act(async () => {
        harness.emitPeerReopened('home');
        await vi.advanceTimersByTimeAsync(16 * 60_000);
      });
      expect(reads).toHaveBeenCalledTimes(2);
      await act(async () => harness.emitPeerReset('home', false));
      expect(reads).toHaveBeenCalledTimes(3);
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it('works with installHiddenAnimationGate when mounted hidden and honors access/control/ownership gates on a direct connection', async () => {
    vi.useFakeTimers();
    const gitContext = makeGitContext();
    const harness = makeRemoteEventHarness();
    const invoke = vi.fn(async (_deviceId: string, channel: string) =>
      channel === 'git-context:get-for-session'
        ? {
            workdir: '/controlled/repo',
            head: { kind: 'branch', branch: 'gate-branch', shortSha: null },
            source: 'remote',
          }
        : [],
    );
    window.electronAPI = {
      gitContext,
      onWindowHiddenChange: harness.onWindowHiddenChange,
      deviceLink: { invoke, ...harness.deviceLinkEvents },
    } as never;

    const getForSessionCalls = () =>
      invoke.mock.calls.filter((call) => call[1] === 'git-context:get-for-session');
    const disposeGate = installHiddenAnimationGate();
    const deviceId = 'direct-peer';
    const session = {
      ...sessionBase,
      id: 'poll-gate-combo-1',
      deviceLinkDeviceId: deviceId,
    };

    try {
      setDocumentVisibility('hidden');
      const { result, unmount } = renderHook(() => useSessionGitContext(session), { wrapper });
      try {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(5 * 60_000);
        });
        expect(getForSessionCalls()).toHaveLength(0);

        await act(async () => {
          setDocumentVisibility('visible');
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(getForSessionCalls()).toHaveLength(1);
        expect(result.current.head?.branch).toBe('gate-branch');

        await act(async () => {
          harness.emitStatus({ status: 'stopped', directDataDeviceIds: [deviceId] });
          await vi.advanceTimersByTimeAsync(60_000);
        });
        expect(getForSessionCalls()).toHaveLength(2);

        await act(async () => {
          harness.emitAccessRevoked(deviceId);
          await vi.advanceTimersByTimeAsync(5 * 60_000);
        });
        expect(getForSessionCalls()).toHaveLength(2);

        await act(async () => {
          harness.emitPeerReopened(deviceId);
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(getForSessionCalls()).toHaveLength(3);

        await act(async () => {
          harness.emitControlTargetChanged(deviceId, false);
          await vi.advanceTimersByTimeAsync(5 * 60_000);
        });
        expect(getForSessionCalls()).toHaveLength(3);

        await act(async () => {
          harness.emitControlTargetChanged(deviceId, true);
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(getForSessionCalls()).toHaveLength(4);

        await act(async () => {
          harness.emitOwnershipChanged(true);
          await vi.advanceTimersByTimeAsync(5 * 60_000);
        });
        expect(getForSessionCalls()).toHaveLength(4);

        await act(async () => {
          harness.emitOwnershipChanged(false);
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(getForSessionCalls()).toHaveLength(5);
      } finally {
        unmount();
      }
    } finally {
      disposeGate();
      setDocumentVisibility('visible');
      vi.useRealTimers();
    }
  });

  it.each(['local', 'ssh'] as const)(
    'keeps fixed 60s refresh cadence without backoff after transient %s getForSession errors',
    async (mode) => {
      vi.useFakeTimers();
      const gitContext = makeGitContext();
      let shouldFail = true;
      gitContext.getForSession.mockImplementation(async () => {
        if (shouldFail) throw new Error('transient ipc failure');
        return {
          workdir: mode === 'local' ? '/local/project' : '/srv/project',
          head: { kind: 'branch', branch: 'recovered-branch', shortSha: null },
          source: mode === 'local' ? 'local' : 'remote',
        };
      });
      gitContext.listPrRefs.mockResolvedValue([]);
      gitContext.getPrStatuses.mockResolvedValue([]);
      const harness = makeRemoteEventHarness();
      window.electronAPI = {
        gitContext,
        onWindowHiddenChange: harness.onWindowHiddenChange,
        deviceLink: { invoke: vi.fn(), ...harness.deviceLinkEvents },
      } as never;

      const session =
        mode === 'local'
          ? { ...sessionBase, id: 'poll-local-no-backoff' }
          : { ...sessionBase, id: 'poll-ssh-no-backoff', remoteHostId: 'ssh-no-backoff' };

      const { result, unmount } = renderHook(() => useSessionGitContext(session), { wrapper });
      try {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(gitContext.getForSession).toHaveBeenCalledTimes(1);
        expect(result.current.head).toBeNull();

        await act(async () => {
          await vi.advanceTimersByTimeAsync(60_000);
        });
        expect(gitContext.getForSession).toHaveBeenCalledTimes(2);

        await act(async () => {
          harness.emitHidden(true);
          await vi.advanceTimersByTimeAsync(5 * 60_000);
        });
        expect(gitContext.getForSession).toHaveBeenCalledTimes(2);

        shouldFail = false;
        await act(async () => {
          harness.emitHidden(false);
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(gitContext.getForSession).toHaveBeenCalledTimes(3);
        expect(result.current.head?.branch).toBe('recovered-branch');
        await act(async () => { window.dispatchEvent(new Event('focus')); });
        expect(gitContext.getForSession).toHaveBeenCalledTimes(4);
      } finally {
        unmount();
        setDocumentVisibility('visible');
        vi.useRealTimers();
      }
    },
  );

  it('keeps local-control, access-revoked, and remote-disabled refusals isolated from routine presence and unrelated events', async () => {
    vi.useFakeTimers();
    const gitContext = makeGitContext();
    const harness = makeRemoteEventHarness();
    let mode: 'ok' | 'control-disabled' | 'access-revoked' | 'remote-disabled' = 'ok';
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel !== 'git-context:get-for-session') return [];
      if (mode === 'control-disabled') {
        throw new Error('[DEVICE_LINK_CONTROL_DISABLED] device control is disabled locally');
      }
      if (mode === 'access-revoked') {
        throw new Error('[DEVICE_LINK_ACCESS_REVOKED] access revoked');
      }
      if (mode === 'remote-disabled') {
        throw new Error('[DEVICE_LINK_REMOTE_DISABLED] remote control off');
      }
      return {
        workdir: '/controlled/repo',
        head: { kind: 'branch', branch: 'isolated-refusal', shortSha: null },
        source: 'remote',
      };
    });
    window.electronAPI = {
      gitContext,
      onWindowHiddenChange: harness.onWindowHiddenChange,
      deviceLink: { invoke, ...harness.deviceLinkEvents },
    } as never;

    const getForSessionCalls = () =>
      invoke.mock.calls.filter((call) => call[1] === 'git-context:get-for-session');
    const deviceId = 'dev-refusal-isolation';
    const session = { ...sessionBase, id: 'poll-refusal-iso', deviceLinkDeviceId: deviceId };

    const { unmount } = renderHook(() => useSessionGitContext(session), { wrapper });
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(getForSessionCalls()).toHaveLength(1);

      await act(async () => {
        harness.emitControlTargetChanged(deviceId, false);
        harness.emitPresence({ deviceId, online: true, busy: true });
        harness.emitPresence({ deviceId, online: true, busy: false });
        harness.emitPresence({ deviceId, online: false });
        harness.emitPresence({ deviceId, online: true, remoteControlEnabled: true });
        harness.emitPeerReopened(deviceId);
        harness.emitPeerReset(deviceId, false);
        window.dispatchEvent(new Event('focus'));
        await vi.advanceTimersByTimeAsync(5 * 60_000);
      });
      expect(getForSessionCalls()).toHaveLength(1);

      await act(async () => {
        harness.emitControlTargetChanged(deviceId, true);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(getForSessionCalls()).toHaveLength(2);

      mode = 'control-disabled';
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(getForSessionCalls()).toHaveLength(3);

      mode = 'ok';
      await act(async () => {
        harness.emitPresence({ deviceId, online: true, busy: true });
        harness.emitPeerReopened(deviceId);
        await vi.advanceTimersByTimeAsync(5 * 60_000);
      });
      expect(getForSessionCalls()).toHaveLength(3);

      await act(async () => {
        harness.emitControlTargetChanged(deviceId, true);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(getForSessionCalls()).toHaveLength(4);

      mode = 'access-revoked';
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(getForSessionCalls()).toHaveLength(5);

      mode = 'ok';
      await act(async () => {
        harness.emitPresence({ deviceId, online: true, busy: true });
        harness.emitPresence({ deviceId, online: false });
        harness.emitPresence({ deviceId, online: true, remoteControlEnabled: true });
        await vi.advanceTimersByTimeAsync(5 * 60_000);
      });
      expect(getForSessionCalls()).toHaveLength(5);

      await act(async () => {
        harness.emitPeerReopened(deviceId);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(getForSessionCalls()).toHaveLength(6);

      mode = 'remote-disabled';
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(getForSessionCalls()).toHaveLength(7);

      mode = 'ok';
      await act(async () => {
        harness.emitPresence({ deviceId, online: true, busy: true });
        harness.emitPresence({ deviceId, online: true, busy: false });
        await vi.advanceTimersByTimeAsync(5 * 60_000);
      });
      expect(getForSessionCalls()).toHaveLength(7);

      await act(async () => {
        harness.emitPresence({ deviceId, online: true, remoteControlEnabled: false });
        harness.emitPresence({ deviceId, online: true, remoteControlEnabled: true });
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(getForSessionCalls()).toHaveLength(8);
    } finally {
      unmount();
      setDocumentVisibility('visible');
      vi.useRealTimers();
    }
  });
});
