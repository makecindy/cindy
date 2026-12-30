import { describe, expect, it } from 'vitest';

import { resolveSessionInterruptCandidate } from '../sessionInterruptBannerModel';

const interrupted = {
  status: 'active',
  activeTurnStartedAt: 3_000,
  interruptedTurnStartedAt: 3_000,
  lastTurnEndedAt: 1_000,
};

const baseInput = {
  acked: false,
  remoteTurnActive: false,
  mainTurnActive: false as boolean | null,
  session: interrupted,
};

it('suppresses generic resume only for a host-confirmed question on this interrupted turn', () => {
  const candidate = (interruptedAwaitingAnswerAt: number) => resolveSessionInterruptCandidate({
    ...baseInput, session: { ...interrupted, interruptedAwaitingAnswerAt },
  });
  expect(candidate(3_000)).toBe(false);
  expect(candidate(2_000)).toBe(true);
});

it('远端已空闲但本地仍是未收尾的快照，未确认本轮中断时不提示继续', () => {
  for (const marker of [null, undefined, 2_000]) {
    const session = { ...interrupted, interruptedTurnStartedAt: marker };
    expect(resolveSessionInterruptCandidate({ ...baseInput, session })).toBe(false);
  }
});

describe('resolveSessionInterruptCandidate — 运行态反驳信号优先', () => {
  it('acked(本窗口已观察到运行态/用户已操作)时恒不显示', () => {
    expect(resolveSessionInterruptCandidate({ ...baseInput, acked: true })).toBe(false);
  });

  it('remoteTurnActive(device-link 活动镜像)时恒不显示', () => {
    expect(resolveSessionInterruptCandidate({ ...baseInput, remoteTurnActive: true })).toBe(false);
  });
});

describe('resolveSessionInterruptCandidate — main 真值回填(#4513)', () => {
  it('mainTurnActive=true(main 侧 turn 在飞)时不显示:双时间戳对在飞 turn 天然成立', () => {
    expect(resolveSessionInterruptCandidate({ ...baseInput, mainTurnActive: true })).toBe(false);
  });

  it('mainTurnActive=null(查询在途/失败/不适用)时不显示:未确认不当中断证据', () => {
    expect(resolveSessionInterruptCandidate({ ...baseInput, mainTurnActive: null })).toBe(false);
  });

  it('执行端确认本轮中断且当前空闲时显示', () => {
    expect(resolveSessionInterruptCandidate({ ...baseInput })).toBe(true);
  });

  it('切会话时旧会话的真值不得带到新会话:调用方按 sessionId 过滤(P1)', () => {
    const staleForB = (truth: { sessionId: string; inTurn: boolean } | null, sessionId: string) =>
      truth?.sessionId === sessionId ? truth.inTurn : null;
    expect(staleForB({ sessionId: 'sess-a', inTurn: true }, 'sess-b')).toBe(null);
    expect(
      resolveSessionInterruptCandidate({ ...baseInput, mainTurnActive: staleForB({ sessionId: 'sess-a', inTurn: true }, 'sess-b') }),
    ).toBe(false);
    expect(staleForB({ sessionId: 'sess-b', inTurn: true }, 'sess-b')).toBe(true);
    expect(staleForB({ sessionId: 'sess-b', inTurn: false }, 'sess-b')).toBe(false);
  });
});

describe('resolveSessionInterruptCandidate — 双时间戳语义保持不变', () => {
  it('started <= ended(turn 已正常收尾)不显示', () => {
    expect(
      resolveSessionInterruptCandidate({ ...baseInput, session: { ...interrupted, lastTurnEndedAt: 3_000 } }),
    ).toBe(false);
    expect(
      resolveSessionInterruptCandidate({ ...baseInput, session: { ...interrupted, lastTurnEndedAt: 5_000 } }),
    ).toBe(false);
  });

  it('started 被 /clear 越过(cleared)不显示', () => {
    expect(
      resolveSessionInterruptCandidate({ ...baseInput, session: { ...interrupted, clearedAt: new Date(4_000).toISOString() } }),
    ).toBe(false);
  });

  it('cleared 在 started 之前不影响判定', () => {
    expect(
      resolveSessionInterruptCandidate({ ...baseInput, session: { ...interrupted, clearedAt: new Date(500).toISOString() } }),
    ).toBe(true);
  });

  it('没有 active turn(started 为空)不显示', () => {
    expect(
      resolveSessionInterruptCandidate({ ...baseInput, session: { ...interrupted, activeTurnStartedAt: null } }),
    ).toBe(false);
  });

  it('ended 缺失(从未收尾)且 main 确认空闲时显示', () => {
    expect(
      resolveSessionInterruptCandidate({ ...baseInput, session: { ...interrupted, lastTurnEndedAt: null } }),
    ).toBe(true);
  });
});
