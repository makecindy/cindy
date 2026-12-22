// @vitest-environment jsdom

import { act, render, renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SessionPrRef } from '@/lib/gitContext.types';

let mockOwner: string | null = 'owner-1';
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ dataOwnerId: mockOwner }),
}));

import {
  PrRefsProvider,
  usePrActions,
  usePrRefsForSession,
  usePrStatus,
} from '@/contexts/PrRefsContext';

function makeRef(sessionId: string, prNumber: number): SessionPrRef {
  return {
    id: `ref-${sessionId}-${prNumber}`,
    sessionId,
    owner: 'octo',
    repo: 'repo',
    prNumber,
    url: `https://github.com/octo/repo/pull/${prNumber}`,
    firstSeenAt: 1,
    lastSeenAt: 2,
  };
}

interface GitContextMock {
  listAllPrRefs: ReturnType<typeof vi.fn>;
  listPrRefs: ReturnType<typeof vi.fn>;
  getPrStatuses: ReturnType<typeof vi.fn>;
  onPrRefsChanged: ReturnType<typeof vi.fn>;
}

function installElectronApi(): {
  gitContext: GitContextMock;
  invoke: ReturnType<typeof vi.fn>;
  emitPrRefsChanged: (sessionId: string) => void;
} {
  let changedCb: ((data: { sessionId: string }) => void) | null = null;
  const gitContext: GitContextMock = {
    listAllPrRefs: vi.fn().mockResolvedValue([]),
    listPrRefs: vi.fn().mockResolvedValue([]),
    getPrStatuses: vi.fn().mockResolvedValue([]),
    onPrRefsChanged: vi.fn((cb: (data: { sessionId: string }) => void) => {
      changedCb = cb;
      return () => undefined;
    }),
  };
  const invoke = vi.fn();
  window.electronAPI = { gitContext, deviceLink: { invoke } } as never;
  return {
    gitContext,
    invoke,
    emitPrRefsChanged: (sessionId) => changedCb?.({ sessionId }),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  mockOwner = 'owner-1';
});

const wrapper = ({ children }: { children: ReactNode }) =>
  createElement(PrRefsProvider, null, children);

describe('PrRefsProvider 订阅粒度(真实 Provider)', () => {
  it('refreshes once at 90 seconds, skips hidden windows, and resumes on focus', async () => {
    vi.useFakeTimers();
    const api = installElectronApi();
    api.gitContext.listAllPrRefs.mockResolvedValue([makeRef('session-a', 7)]);
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const { result, unmount } = renderHook(() => usePrActions(), { wrapper });
    try {
      await act(async () => { await Promise.resolve(); });
      await act(async () => { result.current.registerPrConsumer('session-a'); });
      api.gitContext.getPrStatuses.mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(89_999); });
      expect(api.gitContext.getPrStatuses).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(api.gitContext.getPrStatuses).toHaveBeenCalledTimes(1);
      hidden.mockReturnValue(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
      expect(api.gitContext.getPrStatuses).toHaveBeenCalledTimes(1);
      hidden.mockReturnValue(false);
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      expect(api.gitContext.getPrStatuses).toHaveBeenCalledTimes(2);
    } finally { unmount(); focus.mockRestore(); hidden.mockRestore(); vi.useRealTimers(); }
  });

  it('refreshes every unmerged reference on polls, focus and reconnect', async () => {
    vi.useFakeTimers();
    const api = installElectronApi();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    let reconnect!: () => void;
    Object.assign(api.gitContext, { onGithubConnected: (callback: () => void) => { reconnect = callback; } });
    const statuses = ['merged', 'open', 'draft', 'closed', 'failure'];
    const refs = statuses.map((_, i) => makeRef('mixed', i + 1));
    const terminal = makeRef('terminal', 11);
    api.gitContext.listAllPrRefs.mockResolvedValue([...refs, terminal]);
    api.gitContext.getPrStatuses.mockImplementation(async queries => queries.map((query: SessionPrRef) => ({
      ...query, ok: query.prNumber !== 5, status: statuses[query.prNumber - 1] ?? 'merged',
    })));
    const { result, unmount } = renderHook(() => usePrActions(), { wrapper });
    const queried = () => api.gitContext.getPrStatuses.mock.calls.flatMap(([batch]) =>
      batch.map((ref: SessionPrRef) => ref.prNumber)).sort((a, b) => a - b);
    try {
      await act(async () => {});
      await act(async () => {
        result.current.registerPrConsumer('mixed');
        result.current.registerPrConsumer('terminal');
      });
      expect(queried()).toEqual([1, 2, 3, 4, 5, 11]);
      api.gitContext.getPrStatuses.mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
      expect(queried()).toEqual([2, 3, 4, 5]);
      for (const trigger of [() => window.dispatchEvent(new Event('focus')), reconnect]) {
        api.gitContext.getPrStatuses.mockClear();
        await act(async () => { trigger(); });
        expect(queried()).toEqual([2, 3, 4, 5]);
      }
      api.gitContext.getPrStatuses.mockClear();
      api.gitContext.listPrRefs.mockResolvedValue([terminal, makeRef('terminal', 12)]);
      await act(async () => { api.emitPrRefsChanged('terminal'); });
      expect(queried()).toEqual([12]);
    } finally { unmount(); vi.useRealTimers(); }
  });

  it('discovers remote refs each interval without re-querying an all-merged list', async () => {
    vi.useFakeTimers();
    const api = installElectronApi();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const ref = makeRef('remote', 1);
    const newRef = makeRef('remote', 2);
    let refs = [ref];
    api.invoke.mockImplementation(async (_device, channel, args) => channel === 'git-context:pr-refs:list'
      ? refs.map(row => ({ ...row, lastSeenAt: Date.now() }))
      : args[0].queries.map((query: SessionPrRef) => ({ ...query, ok: true, status: 'merged' })));
    const { result, unmount } = renderHook(() => usePrActions(), { wrapper });
    try {
      await act(async () => { result.current.registerPrConsumer('remote', 'host'); });
      expect(api.invoke.mock.calls.map(call => call[1])).toEqual(['git-context:pr-refs:list', 'git-context:pr-status']);
      api.invoke.mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
      expect(api.invoke.mock.calls.map(call => call[1])).toEqual(['git-context:pr-refs:list']);
      api.invoke.mockClear();
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      expect(api.invoke).not.toHaveBeenCalled();
      refs = [ref, newRef];
      await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
      expect(api.invoke.mock.calls.map(call => call[1])).toEqual(['git-context:pr-refs:list', 'git-context:pr-status']);
      expect(api.invoke.mock.calls[1][2][0].queries.map((query: SessionPrRef) => query.prNumber)).toEqual([2]);
    } finally { unmount(); vi.useRealTimers(); }
  });

  it('coalesces repeated focus and registration while remote PR reads are queued or running', async () => {
    const api = installElectronApi();
    let finishRefs!: (refs: SessionPrRef[]) => void;
    let finishStatuses!: (statuses: unknown[]) => void;
    api.invoke.mockImplementation((_device, channel) => new Promise((resolve) => {
      if (channel === 'git-context:pr-refs:list') finishRefs = resolve as typeof finishRefs;
      else finishStatuses = resolve as typeof finishStatuses;
    }));
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const { result, unmount } = renderHook(() => usePrActions(), { wrapper });
    try {
      act(() => { result.current.registerPrConsumer('session-r', 'device-1'); });
      for (let n = 0; n < 5; n++) act(() => {
        result.current.registerPrConsumer('session-r', 'device-1');
        window.dispatchEvent(new Event('focus'));
      });
      expect(api.invoke).toHaveBeenCalledTimes(1);
      await act(async () => { finishRefs([makeRef('session-r', 42)]); });
      expect(api.invoke).toHaveBeenCalledTimes(2);
      for (let n = 0; n < 5; n++) act(() => { window.dispatchEvent(new Event('focus')); });
      expect(api.invoke).toHaveBeenCalledTimes(2);
      await act(async () => { finishStatuses([]); });
    } finally { unmount(); focus.mockRestore(); }
  });

  it('本机补拉最多并发 8 次，成功和失败都按登记顺序放行仍有订阅的会话', async () => {
    const { gitContext } = installElectronApi();
    const success = Promise.withResolvers<SessionPrRef[]>();
    const failure = Promise.withResolvers<SessionPrRef[]>();
    const rest = Promise.withResolvers<SessionPrRef[]>();
    gitContext.listPrRefs
      .mockReturnValueOnce(success.promise)
      .mockReturnValueOnce(failure.promise)
      .mockReturnValue(rest.promise);
    const started = () => gitContext.listPrRefs.mock.calls.map(([sessionId]) => sessionId);
    const initial = Array.from({ length: 8 }, (_, i) => `local-${i}`);
    const { result } = renderHook(() => usePrActions(), { wrapper });

    await act(async () => {
      const { registerPrConsumer } = result.current;
      for (const id of initial) registerPrConsumer(id);
      const release = registerPrConsumer('released');
      const releaseFirst = registerPrConsumer('first');
      registerPrConsumer('second');
      registerPrConsumer('first');
      releaseFirst();
      release();
    });
    expect(started()).toEqual(initial);

    await act(async () => { success.resolve([]); });
    expect(started()).toEqual([...initial, 'first']);
    await act(async () => { failure.reject(new Error('read failed')); });
    expect(started()).toEqual([...initial, 'first', 'second']);
    await act(async () => { rest.resolve([]); });
    expect(started()).toEqual([...initial, 'first', 'second']);
  });

  it('某会话 refs 更新只重渲染该会话的订阅行,其它行不醒', async () => {
    const api = installElectronApi();
    api.gitContext.listPrRefs.mockImplementation(async (sessionId: string) =>
      sessionId === 'session-a' ? [makeRef('session-a', 7)] : [],
    );

    let rendersA = 0;
    let rendersB = 0;
    let latestA: SessionPrRef[] = [];
    function ProbeA() {
      rendersA += 1;
      latestA = usePrRefsForSession('session-a');
      return null;
    }
    function ProbeB() {
      rendersB += 1;
      usePrRefsForSession('session-b');
      return null;
    }
    render(createElement(PrRefsProvider, null, createElement(ProbeA), createElement(ProbeB)));
    await waitFor(() => expect(api.gitContext.listAllPrRefs).toHaveBeenCalled());
    const initialB = rendersB;

    act(() => api.emitPrRefsChanged('session-a'));
    await waitFor(() => expect(latestA).toHaveLength(1));
    expect(rendersB).toBe(initialB);

    const rendersAAfterFirst = rendersA;
    act(() => api.emitPrRefsChanged('session-a'));
    await waitFor(() => expect(api.gitContext.listPrRefs).toHaveBeenCalledTimes(2));
    expect(rendersA).toBe(rendersAAfterFirst);
    expect(rendersB).toBe(initialB);
  });
});

describe('PrRefsProvider owner 切换的在飞隔离', () => {
  it('切换账号后旧查询释放名额给同 ID 的新查询，迟到的旧结果不会覆盖新值', async () => {
    const { gitContext } = installElectronApi();
    const old = Promise.withResolvers<SessionPrRef[]>();
    const others = Promise.withResolvers<SessionPrRef[]>();
    gitContext.listPrRefs.mockReturnValueOnce(old.promise).mockReturnValue(others.promise);
    const { result, rerender } = renderHook(() => ({
      register: usePrActions().registerPrConsumer,
      refs: usePrRefsForSession('shared'),
    }), { wrapper });
    await act(async () => {
      result.current.register('shared');
      for (let i = 0; i < 7; i++) {
        const release = result.current.register(`old-${i}`);
        release();
      }
    });

    const current = makeRef('shared', 42);
    gitContext.listPrRefs.mockResolvedValue([current]);
    mockOwner = 'owner-2';
    await act(async () => { rerender(); });
    expect(gitContext.listPrRefs).toHaveBeenCalledTimes(8);

    await act(async () => { others.resolve([]); });
    expect(gitContext.listPrRefs).toHaveBeenCalledTimes(9);
    expect(gitContext.listPrRefs).toHaveBeenLastCalledWith('shared');
    expect(result.current.refs).toEqual([current]);
    await act(async () => { old.resolve([makeRef('shared', 1)]); });
    expect(result.current.refs).toEqual([current]);
  });

  it('旧 owner 的远程 refs 响应在 owner 切换后被整体丢弃', async () => {
    const api = installElectronApi();
    let resolveInvoke: ((value: SessionPrRef[]) => void) | null = null;
    api.invoke.mockImplementation(
      (_deviceId: string, channel: string) =>
        new Promise((resolve) => {
          if (channel === 'git-context:pr-refs:list') resolveInvoke = resolve as never;
        }),
    );

    mockOwner = 'owner-1';
    const { result, rerender } = renderHook(
      () => {
        const { registerPrConsumer } = usePrActions();
        const refs = usePrRefsForSession('session-r');
        return { registerPrConsumer, refs };
      },
      { wrapper },
    );
    act(() => {
      result.current.registerPrConsumer('session-r', 'device-1');
    });
    await waitFor(() =>
      expect(api.invoke).toHaveBeenCalledWith('device-1', 'git-context:pr-refs:list', [
        'session-r',
      ]),
    );

    mockOwner = 'owner-2';
    rerender();

    await act(async () => {
      resolveInvoke?.([makeRef('session-r', 42)]);
      await Promise.resolve();
    });
    expect(result.current.refs).toEqual([]);
  });

  it('旧 owner 挂起中的状态请求不挡新 owner 的首查,其迟到结果被丢弃', async () => {
    const api = installElectronApi();
    const ref = makeRef('session-s', 9);
    api.gitContext.listAllPrRefs.mockResolvedValue([ref]);
    const pending: Array<(value: unknown) => void> = [];
    api.gitContext.getPrStatuses.mockImplementation(
      () =>
        new Promise((resolve) => {
          pending.push(resolve as (value: unknown) => void);
        }),
    );

    mockOwner = 'owner-1';
    const { result, rerender } = renderHook(
      () => {
        const { registerPrConsumer } = usePrActions();
        const status = usePrStatus('session-s', 'octo/repo#9');
        return { registerPrConsumer, status };
      },
      { wrapper },
    );
    act(() => {
      result.current.registerPrConsumer('session-s');
    });
    await waitFor(() => expect(api.gitContext.getPrStatuses).toHaveBeenCalledTimes(1));

    mockOwner = 'owner-2';
    rerender();
    await waitFor(() => expect(api.gitContext.getPrStatuses).toHaveBeenCalledTimes(2));

    const newResult = { ok: true, owner: 'octo', repo: 'repo', prNumber: 9, status: 'open' };
    const staleResult = { ok: true, owner: 'octo', repo: 'repo', prNumber: 9, status: 'merged' };
    await act(async () => {
      pending[1]?.([newResult]);
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.status).toMatchObject({ status: 'open' }));
    await act(async () => {
      pending[0]?.([staleResult]);
      await Promise.resolve();
    });
    expect(result.current.status).toMatchObject({ status: 'open' });
  });

  it('本机已注册会话在全表缓存未命中时按会话补拉引用', async () => {
    const api = installElectronApi();
    const ref = makeRef('session-local', 11);
    api.gitContext.listAllPrRefs.mockResolvedValue([]);
    api.gitContext.listPrRefs.mockImplementation(async (sessionId: string) =>
      sessionId === 'session-local' ? [ref] : [],
    );

    const { result } = renderHook(
      () => {
        const { registerPrConsumer } = usePrActions();
        const refs = usePrRefsForSession('session-local');
        return { registerPrConsumer, refs };
      },
      { wrapper },
    );
    act(() => {
      result.current.registerPrConsumer('session-local');
    });

    await waitFor(() => expect(api.gitContext.listPrRefs).toHaveBeenCalledWith('session-local'));
    await waitFor(() => expect(result.current.refs).toHaveLength(1));
    await waitFor(() => expect(api.gitContext.getPrStatuses).toHaveBeenCalled());
    expect(result.current.refs).toHaveLength(1);
    expect(api.gitContext.listPrRefs).toHaveBeenCalledTimes(1);
  });

  it('全表后到时保住先返回的本机按会话引用', async () => {
    const api = installElectronApi();
    const ref = makeRef('session-local', 12);
    let resolveAll: ((value: SessionPrRef[]) => void) | null = null;
    api.gitContext.listAllPrRefs.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveAll = resolve as (value: SessionPrRef[]) => void;
        }),
    );
    api.gitContext.listPrRefs.mockImplementation(async (sessionId: string) =>
      sessionId === 'session-local' ? [ref] : [],
    );

    const { result } = renderHook(
      () => {
        const { registerPrConsumer } = usePrActions();
        const refs = usePrRefsForSession('session-local');
        return { registerPrConsumer, refs };
      },
      { wrapper },
    );
    act(() => {
      result.current.registerPrConsumer('session-local');
    });
    await waitFor(() => expect(result.current.refs).toHaveLength(1));

    await act(async () => {
      resolveAll?.([]);
      await Promise.resolve();
    });
    expect(result.current.refs).toHaveLength(1);
    expect(api.gitContext.listPrRefs).toHaveBeenCalledTimes(1);
  });
});
