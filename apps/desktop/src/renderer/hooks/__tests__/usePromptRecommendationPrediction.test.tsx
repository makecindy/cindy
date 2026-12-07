// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/hooks/usePromptRecommendationPreference', () => ({
  PROMPT_RECOMMENDATION_KEY: 'prompt-recommendation-enabled',
  getPromptRecommendationPreference: () => true,
  subscribePromptRecommendationPreference: () => () => undefined,
  syncPromptRecommendationPreferenceFromStorageValue: () => true,
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    getPromptRecommendationRunStartedAt: () => 100,
    getPromptRecommendationCompletionStatus: () => ({
      turnStoppedByUser: false, hasTerminalError: false, sideTask: false,
      hasBackgroundAgentWork: false, hasAutoDrainingQueue: false,
    }),
  },
}));

import {
  __testing,
  dismissPromptRecommendation,
  usePromptRecommendation,
} from '@/lib/promptRecommendationStore';
import { isComposerReadyForPromptRecommendation } from '@/components/new-chat/composerPromptRecommendation';
import { usePromptRecommendationPrediction } from '../usePromptRecommendationPrediction';
import { predictPromptUntilDisabled } from '@/lib/predictPromptUntilDisabled';

const READY = {
  enabled: true, hydrated: true, hasMessage: false, hasAttachments: false,
  hasBrowserComments: false, hasVoiceDraftText: false, mutationLocked: false,
};

function complete(): void {
  __testing.applyRunningSnapshot(new Map([['a', { isRunning: true }]]));
  __testing.noteTurnEnded('a', 200);
  __testing.applyRunningSnapshot(new Map());
  vi.advanceTimersByTime(500);
}

function useHarness(sessionId: string, ready: typeof READY,
  predict: (revision: number, isCurrent: () => boolean) => Promise<string | null>, snapshotRevision?: number) {
  const recommendation = usePromptRecommendation(sessionId);
  usePromptRecommendationPrediction({
    sessionId, recommendation, snapshotRevision, canPredict: isComposerReadyForPromptRecommendation(ready), predict,
  });
  return recommendation;
}

beforeEach(() => {
  vi.useFakeTimers();
  __testing.reset();
});
afterEach(() => {
  cleanup();
  __testing.reset();
  vi.useRealTimers();
});

describe('composer prediction lifecycle', () => {
  // Unit: the transport-only test cannot verify the hook's current-request fence
  // or whether a recovered response actually becomes a visible-ready recommendation.
  it.each(['recover', 'dismiss'] as const)('timeout recovery stays attached to its live candidate: %s', async outcome => {
    const api = { predictNextPrompt: vi.fn()
      .mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] slow'))
      .mockResolvedValue({ prompt: 'Recovered remote recommendation' }) };
    const hook = renderHook(() => useHarness('a', READY, async (revision, isCurrent) => {
      const result = await predictPromptUntilDisabled(api, {
        sessionId: 'a', agentKind: 'codex', messages: [], turnGen: 0, completionRevision: revision,
      }, isCurrent);
      return result.prompt;
    }));
    await act(async () => { complete(); });
    expect(hook.result.current?.phase).toBe('predicting');
    if (outcome === 'dismiss') act(() => dismissPromptRecommendation('a'));
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    if (outcome === 'recover') {
      expect(hook.result.current).toMatchObject({ phase: 'ready', prompt: 'Recovered remote recommendation' });
      expect(api.predictNextPrompt).toHaveBeenCalledTimes(2);
    } else {
      expect(hook.result.current).toBeUndefined();
      expect(api.predictNextPrompt).toHaveBeenCalledTimes(1);
    }
  });

  it.each([
    { hasMessage: true }, { hasAttachments: true }, { hasBrowserComments: true },
    { hasVoiceDraftText: true }, { mutationLocked: true }, { hydrated: false },
  ])('暂态 %j 期间保留候选，恢复后只生成一次', async (blocked) => {
    const predict = vi.fn(async () => '继续测试');
    const hook = renderHook(({ ready }) => useHarness('a', ready, predict), {
      initialProps: { ready: { ...READY, ...blocked } },
    });
    act(complete);
    expect(hook.result.current?.phase).toBe('candidate');
    expect(predict).not.toHaveBeenCalled();
    await act(async () => hook.rerender({ ready: READY }));
    expect(hook.result.current?.prompt).toBe('继续测试');
    await act(async () => {
      hook.rerender({ ready: { ...READY, ...blocked } });
    });
    await act(async () => hook.rerender({ ready: READY }));
    expect(hook.result.current?.prompt).toBe('继续测试');
    expect(predict).toHaveBeenCalledTimes(1);
  });

  it('分屏共享同一笔预测，切换任务不丢掉原任务结果', async () => {
    let resolve!: (prompt: string) => void;
    const predict = vi.fn(() => new Promise<string>((r) => { resolve = r; }));
    const first = renderHook(({ id }) => useHarness(id, READY, predict), { initialProps: { id: 'a' } });
    const second = renderHook(() => useHarness('a', READY, predict));
    act(complete);
    expect(predict).toHaveBeenCalledTimes(1);
    first.rerender({ id: 'b' });
    await act(async () => resolve('原任务推荐'));
    expect(first.result.current).toBeUndefined();
    expect(second.result.current?.prompt).toBe('原任务推荐');
    first.rerender({ id: 'a' });
    expect(first.result.current?.prompt).toBe('原任务推荐');
  });

  it('候选被发送消费后，清空草稿不能重新发起预测', async () => {
    const predict = vi.fn(async () => '不应生成');
    const hook = renderHook(({ ready }) => useHarness('a', ready, predict), {
      initialProps: { ready: { ...READY, hasMessage: true } },
    });
    act(complete);
    act(() => dismissPromptRecommendation('a'));
    await act(async () => hook.rerender({ ready: READY }));
    expect(hook.result.current).toBeUndefined();
    expect(predict).not.toHaveBeenCalled();
  });
});

it('recovers an idle snapshot without a running or done event and reuses it on reopen', async () => {
  const predict = vi.fn(async () => 'Recovered');
  const hook = renderHook(({ draft }) => useHarness('a', { ...READY, hasMessage: draft }, predict, 200), {
    initialProps: { draft: true },
  });
  expect(predict).not.toHaveBeenCalled();
  await act(async () => hook.rerender({ draft: false }));
  expect(hook.result.current?.prompt).toBe('Recovered');
  hook.unmount();
  const reopened = renderHook(() => useHarness('a', READY, predict, 200));
  expect(reopened.result.current?.prompt).toBe('Recovered');
  expect(predict).toHaveBeenCalledTimes(1);
});
