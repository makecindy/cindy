// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

import {
  _resetPendingAlertAttentionForTests,
  noteSessionTurnStartedForAlerts,
  refreshPendingAlerts,
  useInterruptedAskClientId,
  usePendingAlertAttention,
} from '@/hooks/usePendingAlertAttention';
import type { InterruptedAwaitingAnswer } from '../../../shared/interruptedTurn';
import {
  addSessionAttention,
  applyMainSessionAttentionCleared,
  clearSessionAttention,
  getSessionAttentionKind,
} from '@/lib/sessionAttentionStore';

vi.mock('@/lib/sessionAttentionStore', () => ({
  addSessionAttention: vi.fn(),
  applyMainSessionAttentionCleared: vi.fn(),
  clearSessionAttention: vi.fn(() => true),
  getSessionAttentionKind: vi.fn(() => 'error'),
}));

const addMock = vi.mocked(addSessionAttention);
const clearMock = vi.mocked(clearSessionAttention);
const kindMock = vi.mocked(getSessionAttentionKind);
const errorTailPendingMock = vi.fn<() => Promise<string[]>>();
const interruptedPendingMock = vi.fn<() => Promise<string[]>>();
const interruptedAwaitingAnswerMock = vi.fn<() => Promise<InterruptedAwaitingAnswer[]>>();
const createdListeners: Array<
  (payload: { sessionId: string; message: { role?: string; agentMeta?: unknown } }, ownerStamp?: unknown) => void
> = [];
const patchedListeners: Array<(payload: { sessionId: string; patch: Record<string, unknown> }) => void> = [];

async function reconcile(ids: string[]): Promise<void> {
  errorTailPendingMock.mockResolvedValue(ids);
  await refreshPendingAlerts();
}

describe('usePendingAlertAttention (派生收敛)', () => {
  beforeEach(() => {
    setDataOwnerGeneration('owner-a');
    _resetPendingAlertAttentionForTests();
    createdListeners.length = 0;
    patchedListeners.length = 0;
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      localDb: {
        sessions: {
          errorTailPending: errorTailPendingMock,
          interruptedPending: interruptedPendingMock,
          interruptedAwaitingAnswer: interruptedAwaitingAnswerMock,
        },
        sessionsPush: {
          onPatched: (cb: typeof patchedListeners[number]) => {
            patchedListeners.push(cb);
            return () => {};
          },
        },
        messages: {
          onErrorPersisted: () => () => {},
          onCreated: (
            cb: (payload: { sessionId: string; message: { role?: string; agentMeta?: unknown } }, ownerStamp?: unknown) => void,
          ) => {
            createdListeners.push(cb);
            return () => {};
          },
        },
      },
    };
    kindMock.mockReturnValue('error');
    errorTailPendingMock.mockResolvedValue([]);
    interruptedPendingMock.mockResolvedValue([]);
    interruptedAwaitingAnswerMock.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('告警仍在时每轮都重新打点,且绝不清点', async () => {
    await reconcile(['s1', 's2']);
    expect(addMock).toHaveBeenCalledWith('s1', 'error');
    expect(addMock).toHaveBeenCalledWith('s2', 'error');

    addMock.mockClear();
    await reconcile(['s1', 's2']);
    expect(addMock).toHaveBeenCalledWith('s1', 'error');
    expect(addMock).toHaveBeenCalledWith('s2', 'error');
    expect(clearMock).not.toHaveBeenCalled();
  });

  it('外部 explicit 清点后,告警仍在则下一轮重算把红点恢复', async () => {
    await reconcile(['s1']);
    addMock.mockClear();

    kindMock.mockReturnValue(undefined);

    await reconcile(['s1']);
    expect(addMock).toHaveBeenCalledWith('s1', 'error');
  });

  it('告警消失(横幅被处置)才清点,且用 explicit 意图', async () => {
    await reconcile(['s1', 's2']);
    clearMock.mockClear();

    await reconcile(['s2']);
    expect(clearMock).toHaveBeenCalledTimes(1);
    expect(clearMock).toHaveBeenCalledWith('s1', { intent: 'explicit' });
  });

  it('不清已升级成其它语义的点(不误伤 awaiting / done)', async () => {
    await reconcile(['s1']);
    clearMock.mockClear();

    kindMock.mockReturnValue('awaiting');
    await reconcile([]);
    expect(clearMock).not.toHaveBeenCalled();
  });

  it('只清自己打过的点:从未打点的会话消失时不发清除', async () => {
    await reconcile([]);
    expect(clearMock).not.toHaveBeenCalled();
  });

  it('重算失败不炸、不误清点(IPC reject 时保留现状)', async () => {
    await reconcile(['s1']);
    clearMock.mockClear();

    errorTailPendingMock.mockRejectedValue(new Error('db not ready'));
    await refreshPendingAlerts();
    expect(clearMock).not.toHaveBeenCalled();
  });

  it('并发重算合流,不打爆 IPC', async () => {
    await reconcile([]);
    errorTailPendingMock.mockClear();
    let resolveFirst: ((v: string[]) => void) | undefined;
    errorTailPendingMock.mockReturnValueOnce(
      new Promise<string[]>((res) => {
        resolveFirst = res;
      }),
    );
    errorTailPendingMock.mockResolvedValue([]);

    const settled = refreshPendingAlerts();
    void refreshPendingAlerts();
    void refreshPendingAlerts();
    expect(errorTailPendingMock).toHaveBeenCalledTimes(1);

    resolveFirst?.([]);
    await settled;
    expect(errorTailPendingMock).toHaveBeenCalledTimes(2);
  });

  it('首拉与重算并发:过期的错误尾行结果丢弃,中断腿结果保留', async () => {
    let resolveInitial: (() => void) | undefined;
    interruptedPendingMock.mockResolvedValue(['s-interrupted']);
    errorTailPendingMock.mockReturnValueOnce(
      new Promise<string[]>((res) => {
        resolveInitial = () => res(['s-stale-tail']);
      }),
    );

    renderHook(() => usePendingAlertAttention());

    errorTailPendingMock.mockResolvedValue([]);
    await refreshPendingAlerts();
    addMock.mockClear();

    resolveInitial?.();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(addMock).not.toHaveBeenCalledWith('s-stale-tail', 'error');
    expect(addMock).toHaveBeenCalledWith('s-interrupted', 'error', undefined, { expires: false });
  });

  it('更新的查询失败时不作废先前成功的结果', async () => {
    let resolveInitial: (() => void) | undefined;
    interruptedPendingMock.mockResolvedValue([]);
    errorTailPendingMock.mockReturnValueOnce(
      new Promise<string[]>((res) => {
        resolveInitial = () => res(['s-boot-tail']);
      }),
    );

    renderHook(() => usePendingAlertAttention());

    errorTailPendingMock.mockRejectedValueOnce(new Error('transient'));
    await refreshPendingAlerts();
    addMock.mockClear();

    resolveInitial?.();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(addMock).toHaveBeenCalledWith('s-boot-tail', 'error');
  });

  it('启动查询重试期间收到新消息会复查，即使普通刷新已经成功', async () => {
    vi.useFakeTimers();
    try {
      errorTailPendingMock.mockRejectedValueOnce(new Error('db not ready'));
      renderHook(() => usePendingAlertAttention());
      await vi.advanceTimersByTimeAsync(0);
      await reconcile([]);
      let finishRetry!: (ids: string[]) => void;
      errorTailPendingMock.mockReturnValueOnce(new Promise((resolve) => { finishRetry = resolve; }));
      await vi.advanceTimersByTimeAsync(2000);
      createdListeners[0]!({ sessionId: 'recovered', message: { role: 'user' } });
      await vi.advanceTimersByTimeAsync(0);
      finishRetry(['recovered']);
      await vi.advanceTimersByTimeAsync(0);
      expect(addMock.mock.calls.map(([id, kind]) => [id, kind])).not.toContainEqual(['recovered', 'error']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('认领了错误尾行时,该会话的 user 行触发重算;告警已消失则 explicit 清点', async () => {
    await reconcile(['s1']);
    interruptedPendingMock.mockResolvedValue([]);
    renderHook(() => usePendingAlertAttention());
    expect(createdListeners.length).toBeGreaterThan(0);

    addMock.mockClear();
    clearMock.mockClear();
    errorTailPendingMock.mockClear();
    errorTailPendingMock.mockResolvedValue([]);

    createdListeners[0]!({ sessionId: 's1', message: { role: 'user' } });
    await refreshPendingAlerts();
    expect(clearMock).toHaveBeenCalledWith('s1', { intent: 'explicit' });
  });

  it.each([undefined, { inputNotice: 'oversized-input-skipped' }])('未认领错误尾行时,user 行不打 IPC (%j)', async (agentMeta) => {
    interruptedPendingMock.mockResolvedValue([]);
    errorTailPendingMock.mockResolvedValue([]);
    renderHook(() => usePendingAlertAttention());
    expect(createdListeners.length).toBeGreaterThan(0);

    await refreshPendingAlerts();
    errorTailPendingMock.mockClear();
    createdListeners[0]!({ sessionId: 's1', message: { role: 'user', agentMeta } });
    await Promise.resolve();
    await Promise.resolve();
    expect(errorTailPendingMock).not.toHaveBeenCalled();
    expect(addMock).not.toHaveBeenCalled();
  });

  it('assistant 行不触发错误尾行重算', async () => {
    await reconcile(['s1']);
    interruptedPendingMock.mockResolvedValue([]);
    renderHook(() => usePendingAlertAttention());
    errorTailPendingMock.mockClear();

    createdListeners[0]!({ sessionId: 's1', message: { role: 'assistant' } });
    await Promise.resolve();
    await Promise.resolve();
    expect(errorTailPendingMock).not.toHaveBeenCalled();
  });

  it.each(['user', 'start', 'stop'] as const)('尚未认领的查询进行中，%s 会合并一次复查，只清除已过期的红点', async (event) => {
    renderHook(() => usePendingAlertAttention());
    await reconcile([]);
    let finishOld!: (ids: string[]) => void;
    errorTailPendingMock.mockClear().mockReturnValueOnce(new Promise((resolve) => { finishOld = resolve; }));
    errorTailPendingMock.mockResolvedValue(['still-failed']);

    const settled = refreshPendingAlerts();
    for (const sessionId of ['recovered', 'still-failed', 'other']) {
      if (event === 'user') createdListeners[0]!({ sessionId, message: { role: 'user' } });
      if (event === 'start') noteSessionTurnStartedForAlerts(sessionId);
      if (event === 'stop') patchedListeners[0]!({ sessionId, patch: { lastTurnEndedAt: 2000 } });
    }
    finishOld(['recovered', 'still-failed']);
    await settled;

    expect(errorTailPendingMock).toHaveBeenCalledTimes(2);
    expect(clearMock.mock.calls).toEqual([['recovered', { intent: 'explicit' }]]);
    expect(addMock).toHaveBeenCalledWith('still-failed', 'error');
  });

  it('Make 失败和重试的元数据更新会重算红点，同时保留未处理的中断', async () => {
    interruptedPendingMock.mockResolvedValue(['interrupted']);
    renderHook(() => usePendingAlertAttention());
    await vi.waitFor(() => expect(addMock).toHaveBeenCalledWith('interrupted', 'error', undefined, { expires: false }));
    errorTailPendingMock.mockClear();
    errorTailPendingMock.mockResolvedValue(['make']);

    const push = (status: string) => createdListeners[0]!({
      sessionId: 'make',
      message: {
        role: 'assistant',
        agentMeta: { cindyMakeCompletion: {
          reportedAt: 100, lastAction: 'build', personal: { status },
        } },
      },
    });
    push('failed');
    await vi.waitFor(() => expect(addMock).toHaveBeenCalledWith('make', 'error'));
    expect(errorTailPendingMock).toHaveBeenCalled();

    clearMock.mockClear();
    addMock.mockClear();
    errorTailPendingMock.mockResolvedValue([]);
    push('waiting');
    await vi.waitFor(() => expect(clearMock).toHaveBeenCalledWith('make', { intent: 'explicit' }));
    expect(addMock).toHaveBeenCalledWith('interrupted', 'error', undefined, { expires: false });
    expect(clearMock).not.toHaveBeenCalledWith('interrupted', expect.anything());
  });

  it('普通 Make 进度更新不反复查询告警', async () => {
    renderHook(() => usePendingAlertAttention());
    await refreshPendingAlerts();
    errorTailPendingMock.mockClear();
    for (let i = 0; i < 10; i++) {
      createdListeners[0]!({ sessionId: 'make', message: {
        role: 'assistant', agentMeta: { cindyMakeCompletion: {
          reportedAt: 100, lastAction: 'build', personal: { status: 'checking' },
        } },
      } });
    }
    await Promise.resolve();
    expect(errorTailPendingMock).not.toHaveBeenCalled();
  });

  it('新一轮启动时重算仍认领的错误尾行,告警消失则 explicit 清点', async () => {
    await reconcile(['s1']);
    clearMock.mockClear();
    errorTailPendingMock.mockClear();
    errorTailPendingMock.mockResolvedValue([]);

    noteSessionTurnStartedForAlerts('s1');
    await refreshPendingAlerts();
    expect(clearMock).toHaveBeenCalledWith('s1', { intent: 'explicit' });
  });

  it('新一轮启动时未认领该会话则不打 IPC', async () => {
    await reconcile(['s1']);
    errorTailPendingMock.mockClear();
    noteSessionTurnStartedForAlerts('other');
    await Promise.resolve();
    expect(errorTailPendingMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('批量续跑确认后复核旧错误尾行，新错误保留=%s', async (newError) => {
    interruptedPendingMock.mockResolvedValue(['resumed', 'waiting']);
    errorTailPendingMock.mockResolvedValue(['resumed']);
    renderHook(() => usePendingAlertAttention());
    await vi.waitFor(() => expect(addMock).toHaveBeenCalledWith('waiting', 'error', undefined, { expires: false }));
    clearMock.mockClear();
    errorTailPendingMock.mockClear();
    errorTailPendingMock.mockResolvedValue(newError ? ['resumed'] : []);

    patchedListeners[0]!({ sessionId: 'resumed', patch: { lastTurnEndedAt: Date.now() } });
    await vi.waitFor(() => expect(errorTailPendingMock).toHaveBeenCalled());
    await refreshPendingAlerts();

    if (newError) expect(clearMock).not.toHaveBeenCalledWith('resumed', expect.anything());
    else expect(clearMock).toHaveBeenCalledWith('resumed', { intent: 'explicit' });
    expect(clearMock).not.toHaveBeenCalledWith('waiting', expect.anything());
  });

  it('中断时在等回答的任务打蓝点，不被重算改红，确认后清掉', async () => {
    interruptedPendingMock.mockResolvedValue(['asking', 'working']);
    interruptedAwaitingAnswerMock.mockResolvedValue([{ sessionId: 'asking', askClientId: 'blocking-card' }]);
    renderHook(() => usePendingAlertAttention());
    await vi.waitFor(() => expect(addMock).toHaveBeenCalledWith('working', 'error', undefined, { expires: false }));
    expect(addMock).toHaveBeenCalledWith('asking', 'awaiting');
    expect(addMock.mock.calls.map(([id, kind]) => [id, kind])).not.toContainEqual(['asking', 'error']);

    addMock.mockClear();
    await reconcile([]);
    expect(addMock.mock.calls.map(([id, kind]) => [id, kind])).not.toContainEqual(['asking', 'error']);

    kindMock.mockReturnValue('awaiting');
    patchedListeners[0]!({ sessionId: 'asking', patch: { lastTurnEndedAt: Date.now() } });
    expect(clearMock).toHaveBeenCalledWith('asking');
  });

  it('启动决定期间被藏起的等回答任务也打蓝点，之后的中断补丁不改红', async () => {
    interruptedPendingMock.mockResolvedValue([]);
    interruptedAwaitingAnswerMock.mockResolvedValue([{ sessionId: 'asking', askClientId: 'blocking-card' }]);
    const { result, rerender } = renderHook(({ id }: { id: string }) => {
      usePendingAlertAttention();
      return useInterruptedAskClientId(id);
    }, { initialProps: { id: 'asking' } });
    await act(async () => {
      await vi.waitFor(() => expect(addMock).toHaveBeenCalledWith('asking', 'awaiting'));
    });
    expect(result.current).toBe('blocking-card');
    rerender({ id: 'dismissed-and-continued' });
    expect(result.current).toBeNull();
    rerender({ id: 'asking' });

    addMock.mockClear();
    patchedListeners[0]!({ sessionId: 'asking', patch: { interruptedTurnStartedAt: Date.now() - 1000 } });
    expect(addMock).toHaveBeenCalledWith('asking', 'awaiting');
    expect(addMock.mock.calls.map(([id, kind]) => [id, kind])).not.toContainEqual(['asking', 'error']);
    await reconcile([]);
    expect(addMock.mock.calls.map(([id, kind]) => [id, kind])).not.toContainEqual(['asking', 'error']);
    act(() => {
      patchedListeners[0]!({ sessionId: 'asking', patch: { lastTurnEndedAt: Date.now() } });
    });
    expect(result.current).toBeNull();
  });

  it.each([
    new Error('No handler registered'),
    new Error('[CHANNEL_NOT_ALLOWED] Channel unavailable'),
    new Error("Error invoking remote method 'local-db:sessions:interrupted-awaiting-answer': Error: [UNSUPPORTED_CAPABILITY] Capability is not supported in host client mode"),
    Object.assign(new Error('Capability is not supported by this Host'), { code: 'UNSUPPORTED_CAPABILITY' }),
  ])('旧宿主没有等回答查询时保留中断和错误红点（%s）', async (error) => {
    interruptedPendingMock.mockResolvedValue(['asking']);
    errorTailPendingMock.mockResolvedValue(['failed']);
    interruptedAwaitingAnswerMock.mockRejectedValue(error);
    renderHook(() => usePendingAlertAttention());
    await vi.waitFor(() => {
      expect(addMock).toHaveBeenCalledWith('asking', 'error', undefined, { expires: false });
      expect(addMock).toHaveBeenCalledWith('failed', 'error');
    });
    expect(addMock).not.toHaveBeenCalledWith('asking', 'awaiting');
    expect(interruptedAwaitingAnswerMock).toHaveBeenCalledTimes(1);
  });

  it.each(['owner-a', 'owner-b'])('账号代次变更后重新读取原问题卡（%s）', async (nextOwner) => {
    kindMock.mockImplementation(id => id === 'previous-error' ? 'error' : 'awaiting');
    errorTailPendingMock.mockResolvedValueOnce(['previous-error']);
    interruptedAwaitingAnswerMock.mockResolvedValue([{ sessionId: 'asking', askClientId: 'previous-card' }]);
    const { result } = renderHook(() => {
      usePendingAlertAttention();
      return useInterruptedAskClientId('asking');
    });
    await act(async () => {});
    expect(result.current).toBe('previous-card');

    interruptedAwaitingAnswerMock.mockResolvedValue([{ sessionId: 'asking', askClientId: 'current-card' }]);
    await act(async () => { setDataOwnerGeneration(nextOwner); });
    expect(interruptedAwaitingAnswerMock).toHaveBeenCalledTimes(2);
    expect(applyMainSessionAttentionCleared).toHaveBeenCalledWith('asking', 'passive');
    expect(applyMainSessionAttentionCleared).toHaveBeenCalledWith('previous-error', 'explicit');
    expect(result.current).toBe('current-card');
  });

  it('退出及重新登录后，旧账号延迟返回的提问和告警都不应用', async () => {
    let finishOldQuestions!: (rows: InterruptedAwaitingAnswer[]) => void;
    let finishOldErrors!: (ids: string[]) => void;
    interruptedAwaitingAnswerMock.mockReturnValueOnce(new Promise(resolve => { finishOldQuestions = resolve; }));
    errorTailPendingMock.mockReturnValueOnce(new Promise(resolve => { finishOldErrors = resolve; }));
    const { result } = renderHook(() => {
      usePendingAlertAttention();
      return useInterruptedAskClientId('asking');
    });

    await act(async () => { setDataOwnerGeneration(null); });
    expect(interruptedAwaitingAnswerMock).toHaveBeenCalledTimes(1);
    interruptedAwaitingAnswerMock.mockResolvedValue([{ sessionId: 'asking', askClientId: 'current-card' }]);
    await act(async () => { setDataOwnerGeneration('owner-a'); });

    await act(async () => {
      finishOldQuestions([{ sessionId: 'asking', askClientId: 'stale-card' }]);
      finishOldErrors(['stale-error']);
    });
    expect(result.current).toBe('current-card');
    expect(addMock).not.toHaveBeenCalledWith('stale-error', 'error');
  });

  it('新账号的提问查询尚未就绪时重试', async () => {
    vi.useFakeTimers();
    try {
      const { result } = renderHook(() => {
        usePendingAlertAttention();
        return useInterruptedAskClientId('asking');
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      interruptedAwaitingAnswerMock.mockRejectedValueOnce(new Error('PRECONDITION_FAILED: database not ready'));
      interruptedAwaitingAnswerMock.mockResolvedValue([{ sessionId: 'asking', askClientId: 'ready-card' }]);
      await act(async () => { setDataOwnerGeneration('owner-b'); });
      expect(result.current).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(result.current).toBe('ready-card');
    } finally {
      vi.useRealTimers();
    }
  });

  it('自动继续放弃时按中断补丁补上红点，之后的续跑确认照常清点', async () => {
    interruptedPendingMock.mockResolvedValue([]);
    renderHook(() => usePendingAlertAttention());
    await vi.waitFor(() => expect(interruptedPendingMock).toHaveBeenCalled());
    await refreshPendingAlerts();
    expect(addMock.mock.calls.map(([id, kind]) => [id, kind])).not.toContainEqual(['resuming', 'error']);

    patchedListeners[0]!({
      sessionId: 'resuming',
      patch: { interruptedTurnStartedAt: 1000, autoContinuePending: false },
    });
    expect(addMock).toHaveBeenCalledWith('resuming', 'error', undefined, { expires: false });

    clearMock.mockClear();
    patchedListeners[0]!({
      sessionId: 'resuming',
      patch: { interruptedTurnStartedAt: null, autoContinuePending: true },
    });
    expect(clearMock).toHaveBeenCalledWith('resuming', { intent: 'explicit' });

    patchedListeners[0]!({
      sessionId: 'resuming',
      patch: { interruptedTurnStartedAt: 1000, autoContinuePending: false },
    });
    clearMock.mockClear();
    patchedListeners[0]!({ sessionId: 'resuming', patch: { lastTurnEndedAt: Date.now() } });
    expect(clearMock).toHaveBeenCalledWith('resuming', { intent: 'explicit' });
  });

  it('隐藏或归档时取消中断红点，旧首拉结果不会重新标记', async () => {
    let finishInitial!: (ids: string[]) => void;
    interruptedPendingMock.mockReturnValueOnce(new Promise<string[]>((resolve) => { finishInitial = resolve; }));
    renderHook(() => usePendingAlertAttention());
    patchedListeners[0]!({ sessionId: 'archived', patch: { interruptedTurnStartedAt: 1000, autoContinuePending: false } });
    expect(addMock).toHaveBeenCalledWith('archived', 'error', undefined, { expires: false });
    patchedListeners[0]!({ sessionId: 'archived', patch: { status: 'archived' } });
    patchedListeners[0]!({ sessionId: 'hidden', patch: { hiddenAt: new Date(1200).toISOString() } });
    expect(clearMock).toHaveBeenCalledWith('archived', { intent: 'explicit' });
    addMock.mockClear();
    finishInitial(['archived', 'hidden', 'visible']);
    await vi.waitFor(() => expect(addMock).toHaveBeenCalledWith('visible', 'error', undefined, { expires: false }));
    expect(addMock.mock.calls.map(([id, kind]) => [id, kind])).not.toContainEqual(['archived', 'error']);
    expect(addMock.mock.calls.map(([id, kind]) => [id, kind])).not.toContainEqual(['hidden', 'error']);
  });

  it('首拉尚未返回时收到续跑确认，也会复核并丢弃过期错误尾行', async () => {
    let finishInitial!: (ids: string[]) => void;
    interruptedPendingMock.mockResolvedValue(['resumed', 'waiting']);
    errorTailPendingMock.mockReturnValueOnce(new Promise<string[]>((resolve) => {
      finishInitial = resolve;
    }));
    renderHook(() => usePendingAlertAttention());
    errorTailPendingMock.mockResolvedValue([]);

    patchedListeners[0]!({ sessionId: 'resumed', patch: { lastTurnEndedAt: Date.now() } });
    await vi.waitFor(() => expect(errorTailPendingMock).toHaveBeenCalledTimes(2));
    await refreshPendingAlerts();
    finishInitial(['resumed']);
    await vi.waitFor(() => expect(addMock).toHaveBeenCalledWith('waiting', 'error', undefined, { expires: false }));
    expect(addMock.mock.calls.map(([id, kind]) => [id, kind])).not.toContainEqual(['resumed', 'error']);
  });

  it('页面保持打开期间按周期复核并在错误超期后自动消红点，清空后停止轮询', async () => {
    vi.useFakeTimers();
    try {
      errorTailPendingMock.mockResolvedValueOnce(['s-old-error']);
      renderHook(() => usePendingAlertAttention());
      await vi.waitFor(() => expect(addMock).toHaveBeenCalledWith('s-old-error', 'error'));

      errorTailPendingMock.mockClear();
      clearMock.mockClear();
      errorTailPendingMock.mockResolvedValueOnce([]);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(errorTailPendingMock).toHaveBeenCalledTimes(1);
      expect(clearMock).toHaveBeenCalledWith('s-old-error', { intent: 'explicit' });

      errorTailPendingMock.mockClear();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180_000);
      });
      expect(errorTailPendingMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('窗口重新聚焦时立刻复核已过期的错误尾行并消红点', async () => {
    errorTailPendingMock.mockResolvedValueOnce(['s-wake-error']);
    renderHook(() => usePendingAlertAttention());
    await vi.waitFor(() => expect(addMock).toHaveBeenCalledWith('s-wake-error', 'error'));

    errorTailPendingMock.mockClear();
    clearMock.mockClear();
    errorTailPendingMock.mockResolvedValueOnce([]);

    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(clearMock).toHaveBeenCalledWith('s-wake-error', { intent: 'explicit' }));
  });

  it('窗口隐藏或卸载时停止周期复核，重新显示时立即查询', async () => {
    vi.useFakeTimers();
    let setWindowHidden!: (hidden: boolean) => void;
    const unsubscribeHidden = vi.fn();
    Object.assign(window.electronAPI, {
      onWindowHiddenChange: (listener: typeof setWindowHidden) => {
        setWindowHidden = listener;
        return unsubscribeHidden;
      },
    });
    try {
      errorTailPendingMock.mockResolvedValue(['s-hidden-error']);
      const { unmount } = renderHook(() => usePendingAlertAttention());
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      setWindowHidden(true);
      errorTailPendingMock.mockClear();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(errorTailPendingMock).not.toHaveBeenCalled();

      setWindowHidden(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(errorTailPendingMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(errorTailPendingMock).toHaveBeenCalledTimes(2);

      unmount();
      expect(unsubscribeHidden).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(errorTailPendingMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
