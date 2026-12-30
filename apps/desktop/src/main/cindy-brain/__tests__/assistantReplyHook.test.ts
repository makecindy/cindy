import { describe, expect, it, vi } from 'vitest';

import {
  isSuccessfulAssistantReplyDoneData,
  observeAssistantReply,
  runAssistantReplyHook,
  type AssistantReplyHookDeps,
} from '../assistantReplyHook';
import type { GhostAssistantScreenResult } from '../subscriptionGateway';

function makeDeps(overrides: Partial<AssistantReplyHookDeps> = {}) {
  const calls = {
    persistRewrite: vi.fn(async () => {}),
    applyRenderCard: vi.fn(async () => {}),
    broadcastRewritten: vi.fn(),
    setPending: vi.fn(),
  };
  const deps: AssistantReplyHookDeps = {
    ownerScope: () => 'owner',
    hasHook: () => true,
    isEligible: async () => true,
    screen: async (): Promise<GhostAssistantScreenResult> => ({ action: 'allow' }),
    persistRewrite: calls.persistRewrite,
    applyRenderCard: calls.applyRenderCard,
    broadcastRewritten: calls.broadcastRewritten,
    setPending: calls.setPending,
    ...overrides,
  };
  return { deps, calls };
}

describe('isSuccessfulAssistantReplyDoneData', () => {
  it.each([
    [{ status: 'completed', result: 'answer' }, true],
    [{ result: 'legacy answer' }, true],
    [{ status: 'failed', result: 'partial' }, false],
    [{ status: 'cancelled', result: 'partial' }, false],
    [{ status: 'interrupted', result: 'partial' }, false],
    [{ is_error: true, result: 'provider failure' }, false],
  ])('classifies %j as %s', (data, expected) => {
    expect(isSuccessfulAssistantReplyDoneData(data)).toBe(expected);
  });
});

describe('runAssistantReplyHook', () => {
  it('no-hook 快路径:不查资格、不 screen、不动 pending', async () => {
    const screen = vi.fn();
    const isEligible = vi.fn();
    const { deps, calls } = makeDeps({ hasHook: () => false, screen, isEligible });
    await runAssistantReplyHook(deps, 's1', 'c1', 'AI 回复');
    expect(screen).not.toHaveBeenCalled();
    expect(isEligible).not.toHaveBeenCalled();
    expect(calls.setPending).not.toHaveBeenCalled();
  });

  it('空文本:跳过(纯 tool 轮 done.result 为空)', async () => {
    const screen = vi.fn();
    const { deps, calls } = makeDeps({ screen });
    await runAssistantReplyHook(deps, 's1', 'c1', '');
    expect(screen).not.toHaveBeenCalled();
    expect(calls.setPending).not.toHaveBeenCalled();
  });

  it('不合格会话(orca worker 等):不 screen、不亮 pending', async () => {
    const screen = vi.fn();
    const { deps, calls } = makeDeps({ isEligible: async () => false, screen });
    await runAssistantReplyHook(deps, 's1', 'c1', 'AI 回复');
    expect(screen).not.toHaveBeenCalled();
    expect(calls.setPending).not.toHaveBeenCalled();
  });

  it('allow:pending 开→关,不改消息不落卡', async () => {
    const { deps, calls } = makeDeps({ screen: async () => ({ action: 'allow' }) });
    await runAssistantReplyHook(deps, 's1', 'c1', 'AI 回复');
    expect(calls.setPending.mock.calls).toEqual([
      ['s1', 'c1', true],
      ['s1', 'c1', false],
    ]);
    expect(calls.persistRewrite).not.toHaveBeenCalled();
    expect(calls.applyRenderCard).not.toHaveBeenCalled();
  });

  it('rewrite:落库改写正文 + 广播 + pending 收尾', async () => {
    const { deps, calls } = makeDeps({
      screen: async () => ({ action: 'rewrite', ghostId: 'g', ghostName: '意识', text: '润色版' }),
    });
    await runAssistantReplyHook(deps, 's1', 'c1', '原文');
    expect(calls.persistRewrite).toHaveBeenCalledWith('s1', 'c1', '润色版');
    expect(calls.broadcastRewritten).toHaveBeenCalledWith({
      sessionId: 's1',
      clientId: 'c1',
      ghostId: 'g',
      ghostName: '意识',
      text: '润色版',
    });
    expect(calls.setPending).toHaveBeenLastCalledWith('s1', 'c1', false);
  });

  it('render:落自绘卡(净化/广播在 applyRenderCard 内),pending 收尾', async () => {
    const { deps, calls } = makeDeps({
      screen: async () => ({
        action: 'render',
        ghostId: 'g',
        ghostName: '意识',
        html: '<div>卡</div>',
        height: 200,
        text: '原文',
      }),
    });
    await runAssistantReplyHook(deps, 's1', 'c1', '原文');
    expect(calls.applyRenderCard).toHaveBeenCalledWith('s1', 'c1', {
      ghostId: 'g',
      ghostName: '意识',
      html: '<div>卡</div>',
      height: 200,
    });
    expect(calls.persistRewrite).not.toHaveBeenCalled();
    expect(calls.setPending).toHaveBeenLastCalledWith('s1', 'c1', false);
  });

  const combined = {
    action: 'render',
    ghostId: 'card',
    ghostName: '图表',
    html: '<div>图表</div>',
    text: '最终正文',
    rewriteBy: { ghostId: 'editor', ghostName: '校对' },
  } as const;

  it('组合结果只保存一次改写正文，正文和卡片分别署名', async () => {
    const { deps, calls } = makeDeps({ screen: async () => combined });
    await runAssistantReplyHook(deps, 's1', 'c1', '原文');

    expect(calls.persistRewrite.mock.calls).toEqual([['s1', 'c1', combined.text]]);
    expect(calls.broadcastRewritten.mock.calls).toEqual([[
      { sessionId: 's1', clientId: 'c1', ...combined.rewriteBy, text: combined.text },
    ]]);
    expect(calls.applyRenderCard.mock.calls).toEqual([[
      's1', 'c1', { ghostId: 'card', ghostName: '图表', html: combined.html },
    ]]);
    expect(calls.setPending.mock.calls).toEqual([['s1', 'c1', true], ['s1', 'c1', false]]);
  });

  it('保存改写时切换账号，停止向新账号广播和落卡', async () => {
    let current = true;
    const { deps, calls } = makeDeps({
      screen: async () => combined,
      isCurrent: () => current,
    });
    calls.persistRewrite.mockImplementationOnce(async () => { current = false; });
    await runAssistantReplyHook(deps, 's1', 'c1', '原文');

    expect(calls.persistRewrite).toHaveBeenCalledOnce();
    expect(calls.broadcastRewritten).not.toHaveBeenCalled();
    expect(calls.applyRenderCard).not.toHaveBeenCalled();
    expect(calls.setPending.mock.calls).toEqual([['s1', 'c1', true]]);
  });

  it('screen 抛错:吞掉,pending 仍被关闭(finally)', async () => {
    const { deps, calls } = makeDeps({
      screen: async () => {
        throw new Error('boom');
      },
    });
    await expect(runAssistantReplyHook(deps, 's1', 'c1', '原文')).resolves.toBeUndefined();
    expect(calls.setPending.mock.calls).toEqual([
      ['s1', 'c1', true],
      ['s1', 'c1', false],
    ]);
  });
});

it('isolates hook activity by owner, session and message and cleans up on error', async () => {
  const eligible = Promise.withResolvers<boolean>();
  const { deps } = makeDeps({ isEligible: () => eligible.promise });
  const running = runAssistantReplyHook(deps, 's1', 'c1', 'Draft');
  const read = observeAssistantReply('owner', 's1', 'c1');
  const others = [
    observeAssistantReply('other', 's1', 'c1'),
    observeAssistantReply('owner', 's2', 'c1'),
    observeAssistantReply('owner', 's1', 'c2'),
  ];
  eligible.reject(new Error('session closed'));
  await running;
  const fresh = observeAssistantReply('owner', 's1', 'c1');
  try {
    expect(read.isSettled()).toBe(false);
    expect(others.every(other => other.isSettled())).toBe(true);
    expect(fresh.isSettled()).toBe(true);
  } finally {
    for (const observation of [read, ...others, fresh]) observation.release();
  }
});
