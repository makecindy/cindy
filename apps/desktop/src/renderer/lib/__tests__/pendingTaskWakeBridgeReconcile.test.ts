import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { makerChatStore } from '@/lib/makerChatStore';

const OVER_MIN_AGE_MS = 11_000;
const UNDER_MIN_AGE_MS = 2_000;

const T0 = new Date('2026-01-01T00:00:00.000Z').getTime();

function pushStatus(
  sessionId: string,
  partial: Partial<CCAgentStatusUpdate> & Pick<CCAgentStatusUpdate, 'isRunning' | 'status'>,
): void {
  makerChatStore.__applyStatusUpdateForTest(sessionId, {
    sessionId,
    tokenUsage: 0,
    contextTokens: 0,
    contextWindow: 0,
    ...partial,
  } as CCAgentStatusUpdate);
}

function pushLateWakeTerminal(sessionId: string, taskId: string): void {
  makerChatStore.__applyStreamEventForTest(sessionId, {
    sessionId,
    type: 'agent_task_update',
    source: 'claude-code',
    data: {
      provider: 'claude-code',
      taskId,
      taskType: 'local_agent',
      status: 'completed',
    },
  } as CCAgentStreamEvent);
}

function isRunningInSnapshot(sessionId: string): boolean {
  return makerChatStore.getRunningSnapshot().get(sessionId)?.isRunning ?? false;
}

function runMainTurn(sessionId: string): void {
  pushStatus(sessionId, { isRunning: true, status: 'Working' });
  pushStatus(sessionId, { isRunning: false, status: 'Done' });
}

function reconcileWithSnapshot(
  sessionId: string,
  tasks: Array<{ taskId: string; taskType?: string }>,
  pendingContinuations: number | null = 0,
): void {
  const captured = makerChatStore.capturePendingWakeBridge(sessionId);
  makerChatStore.seedBackgroundTaskSnapshots(sessionId, tasks, {
    reconcileWakeBridge: captured,
    authorityPendingContinuations: pendingContinuations,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('pendingTaskWake 桥接泄漏对账(reconcileWakeBridge)', () => {
  it('主轮 Done 后迟到的 wake 终态撑住 running 快照;六条件齐 → 收口熄灭', () => {
    const S = 'wake-bridge-leak-reconcile';
    runMainTurn(S);
    expect(isRunningInSnapshot(S)).toBe(false);

    pushLateWakeTerminal(S, 't-late');
    expect(isRunningInSnapshot(S)).toBe(true);

    vi.setSystemTime(T0 + OVER_MIN_AGE_MS);
    reconcileWithSnapshot(S, [], 0);
    expect(isRunningInSnapshot(S)).toBe(false);
  });

  it('main 权威 continuation 计数 > 0 时不收口(空任务表 ≠ 无待启动的 wake)', () => {
    const S = 'wake-bridge-pending-continuation';
    runMainTurn(S);
    pushLateWakeTerminal(S, 't-cont');
    expect(isRunningInSnapshot(S)).toBe(true);

    vi.setSystemTime(T0 + OVER_MIN_AGE_MS);
    reconcileWithSnapshot(S, [], 1);
    expect(isRunningInSnapshot(S)).toBe(true);

    vi.setSystemTime(T0 + OVER_MIN_AGE_MS * 2);
    reconcileWithSnapshot(S, [], 0);
    expect(isRunningInSnapshot(S)).toBe(false);
  });

  it('continuation 信号缺失(旧 main,null)时不收口 —— 不退化回空表判据', () => {
    const S = 'wake-bridge-missing-signal';
    runMainTurn(S);
    pushLateWakeTerminal(S, 't-null-signal');
    vi.setSystemTime(T0 + OVER_MIN_AGE_MS);
    reconcileWithSnapshot(S, [], null);
    expect(isRunningInSnapshot(S)).toBe(true);
  });

  it('距最近置位不足最小年龄时不收口(合法 wake 启动慢于对账延迟不被误熄)', () => {
    const S = 'wake-bridge-min-age-gate';
    runMainTurn(S);
    pushLateWakeTerminal(S, 't-late-age');
    expect(isRunningInSnapshot(S)).toBe(true);

    vi.setSystemTime(T0 + UNDER_MIN_AGE_MS);
    reconcileWithSnapshot(S, [], 0);
    expect(isRunningInSnapshot(S)).toBe(true);

    vi.setSystemTime(T0 + OVER_MIN_AGE_MS);
    reconcileWithSnapshot(S, [], 0);
    expect(isRunningInSnapshot(S)).toBe(false);
  });

  it('请求在飞窗口内新置位的桥接不被旧快照清除(计数代际)', () => {
    const S = 'wake-bridge-inflight-generation';
    runMainTurn(S);
    pushLateWakeTerminal(S, 't-late-old');
    const capturedBeforeFlight = makerChatStore.capturePendingWakeBridge(S);
    expect(capturedBeforeFlight.count).toBe(1);

    vi.setSystemTime(T0 + OVER_MIN_AGE_MS);
    pushLateWakeTerminal(S, 't-late-new');

    makerChatStore.seedBackgroundTaskSnapshots(S, [], {
      reconcileWakeBridge: capturedBeforeFlight,
      authorityPendingContinuations: 0,
    });
    expect(isRunningInSnapshot(S)).toBe(true);

    vi.setSystemTime(T0 + OVER_MIN_AGE_MS * 2);
    reconcileWithSnapshot(S, [], 0);
    expect(isRunningInSnapshot(S)).toBe(false);
  });

  it('ABA 碰撞:在飞窗口内消费后又置位、计数回到捕获值 —— 代次不同,不收口', () => {
    const S = 'wake-bridge-aba-generation';
    runMainTurn(S);
    pushLateWakeTerminal(S, 't-aba-1');
    const capturedBeforeFlight = makerChatStore.capturePendingWakeBridge(S);
    expect(capturedBeforeFlight.count).toBe(1);

    pushStatus(S, { isRunning: true, status: 'Working' });
    pushStatus(S, { isRunning: false, status: 'Done' });
    pushLateWakeTerminal(S, 't-aba-2');
    expect(makerChatStore.capturePendingWakeBridge(S).count).toBe(1);
    expect(makerChatStore.capturePendingWakeBridge(S).gen).not.toBe(capturedBeforeFlight.gen);

    vi.setSystemTime(T0 + OVER_MIN_AGE_MS * 3);
    makerChatStore.seedBackgroundTaskSnapshots(S, [], {
      reconcileWakeBridge: capturedBeforeFlight,
      authorityPendingContinuations: 0,
    });
    expect(isRunningInSnapshot(S)).toBe(true);

    reconcileWithSnapshot(S, [], 0);
    expect(isRunningInSnapshot(S)).toBe(false);
  });

  it('多 wake 依次消费:对账不一次清空尚待消费的合法计数', () => {
    const S = 'wake-bridge-multi-wake';
    runMainTurn(S);
    pushLateWakeTerminal(S, 't-multi-1');
    pushLateWakeTerminal(S, 't-multi-2');
    expect(makerChatStore.capturePendingWakeBridge(S).count).toBe(2);

    vi.setSystemTime(T0 + OVER_MIN_AGE_MS);
    const capturedBeforeFlight = makerChatStore.capturePendingWakeBridge(S);
    pushStatus(S, { isRunning: true, status: 'Working' });
    expect(makerChatStore.capturePendingWakeBridge(S).count).toBe(1);

    makerChatStore.seedBackgroundTaskSnapshots(S, [], {
      reconcileWakeBridge: capturedBeforeFlight,
      authorityPendingContinuations: 0,
    });
    expect(makerChatStore.capturePendingWakeBridge(S).count).toBe(1);

    pushStatus(S, { isRunning: false, status: 'Done' });
    expect(isRunningInSnapshot(S)).toBe(true);

    pushStatus(S, { isRunning: true, status: 'Working' });
    pushStatus(S, { isRunning: false, status: 'Done' });
    expect(isRunningInSnapshot(S)).toBe(false);
  });

  it('权威表仍有 wake 任务在跑时不收口(不误杀真实空窗)', () => {
    const S = 'wake-bridge-leak-alive-task';
    runMainTurn(S);
    pushLateWakeTerminal(S, 't-late-2');
    expect(isRunningInSnapshot(S)).toBe(true);

    vi.setSystemTime(T0 + OVER_MIN_AGE_MS);
    reconcileWithSnapshot(S, [{ taskId: 't-alive', taskType: 'local_agent' }], 0);
    expect(isRunningInSnapshot(S)).toBe(true);
  });

  it('未传 reconcileWakeBridge 的既有路径行为不变(挂载水合不收口)', () => {
    const S = 'wake-bridge-leak-legacy-path';
    runMainTurn(S);
    pushLateWakeTerminal(S, 't-late-3');
    expect(isRunningInSnapshot(S)).toBe(true);

    vi.setSystemTime(T0 + OVER_MIN_AGE_MS);
    makerChatStore.seedBackgroundTaskSnapshots(S, []);
    expect(isRunningInSnapshot(S)).toBe(true);
  });

  it('wake turn 正常启动仍按原语义消费桥接(修复不破坏正常链路)', () => {
    const S = 'wake-bridge-normal-consume';
    runMainTurn(S);
    pushLateWakeTerminal(S, 't-late-4');
    expect(isRunningInSnapshot(S)).toBe(true);

    pushStatus(S, { isRunning: true, status: 'Working' });
    pushStatus(S, { isRunning: false, status: 'Done' });
    expect(isRunningInSnapshot(S)).toBe(false);
  });
});
