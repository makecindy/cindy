import { describe, it, expect } from 'vitest';

import { isNetworkishErrorMessage } from '@/utils/networkError';
import {
  isOverloadErrorMessage,
  parseOverloadError,
  parseOverloadRetryProgress,
  GOAL_OVERLOAD_LAST_REASON,
  UPSTREAM_OVERLOAD_REASON,
  isGoalCapacityBackoff,
} from '@/utils/overloadError';

describe('isOverloadErrorMessage', () => {
  it.each([
    'Selected model is at capacity. Please try a different model.',
    'Automatic approval review failed: Selected model is at capacity. Please try a different model.',
    'Selected model is at capacity. (auto-retry 2/4)',
    'SDK API request failed: overloaded_error (HTTP 529)',
    'rate limit exceeded: The engine is currently overloaded, please try again later',
  ])('matches overload message: %s', (msg) => {
    expect(isOverloadErrorMessage(msg)).toBe(true);
  });

  it('529 由 errorStatus 判定时不依赖文本措辞', () => {
    expect(isOverloadErrorMessage('upstream busy', 529)).toBe(true);
    expect(parseOverloadError('upstream busy', 529)).toEqual({ kind: 'overloaded' });
  });

  it('上游自己写的 currently overloaded 归 capacity,与 maker-core 一致', () => {
    expect(
      parseOverloadError('rate limit exceeded: The engine is currently overloaded, please try again later'),
    ).toEqual({ kind: 'capacity' });
  });

  it.each([
    'buffer capacity dropping → replayLossy',
    'increase the cache capacity to 256',
    'the operator is overloaded for this type',
    'Invalid API key',
    'context window exceeded',
    'rate limit exceeded',
    'order id 15294 rejected',
  ])('does not match non-overload message: %s', (msg) => {
    expect(isOverloadErrorMessage(msg)).toBe(false);
  });

  it('过载与网络类判定互不串台', () => {
    const capacity = 'Selected model is at capacity. Please try a different model.';
    expect(isNetworkishErrorMessage(capacity)).toBe(false);
    expect(isOverloadErrorMessage(capacity)).toBe(true);

    const network = 'unexpected status 502 Bad Gateway: upstream unreachable';
    expect(isNetworkishErrorMessage(network)).toBe(true);
    expect(isOverloadErrorMessage(network)).toBe(false);
  });

  it('reason key 命中时不依赖文案措辞', () => {
    expect(
      isOverloadErrorMessage('The upstream declined this request.', undefined, UPSTREAM_OVERLOAD_REASON),
    ).toBe(true);
    expect(
      parseOverloadError('The upstream declined this request.', undefined, UPSTREAM_OVERLOAD_REASON),
    ).toEqual({ kind: 'capacity' });
    expect(
      parseOverloadError('The upstream declined this request.', undefined, 'acp-overloaded'),
    ).toEqual({ kind: 'capacity' });
    expect(isOverloadErrorMessage('', undefined, UPSTREAM_OVERLOAD_REASON)).toBe(true);
  });

  it('reason key 优先于 529(决定用户看到哪条文案)', () => {
    expect(parseOverloadError('overloaded_error', 529, UPSTREAM_OVERLOAD_REASON)).toEqual({
      kind: 'capacity',
    });
  });

  it('其它 reason key 不误判成过载', () => {
    for (const reason of ['silent-stop-exhausted', 'turn-failed', 'empty-response', 'app-exit-interrupted']) {
      expect(isOverloadErrorMessage('tool failed: file not found', undefined, reason)).toBe(false);
    }
  });

  it('reason 缺席时退回文案兜底(历史持久化错误行只有文案可用)', () => {
    expect(
      isOverloadErrorMessage('Selected model is at capacity.', undefined, undefined),
    ).toBe(true);
    expect(isOverloadErrorMessage('Selected model is at capacity.', undefined, null)).toBe(true);
  });
});

describe('parseOverloadRetryProgress', () => {
  it('提取重投进度', () => {
    expect(
      parseOverloadRetryProgress('Selected model is at capacity. (auto-retry 3/4)'),
    ).toEqual({ attempt: 3, maxAttempts: 4 });
  });

  it.each([
    'Selected model is at capacity. Please try a different model.',
    'auto-retry 2/4 was attempted earlier',
    'foo (auto-retry 0/4)',
    'foo (auto-retry 5/4)',
  ])('无有效进度后缀时返回 null: %s', (msg) => {
    expect(parseOverloadRetryProgress(msg)).toBeNull();
  });
});

describe('isGoalCapacityBackoff', () => {
  it('过载退避与账号限流分得开(两者共用 usageLimited 状态)', () => {
    expect(isGoalCapacityBackoff('usageLimited', GOAL_OVERLOAD_LAST_REASON)).toBe(true);
    expect(isGoalCapacityBackoff('usageLimited', 'usage limit reached')).toBe(false);
    expect(isGoalCapacityBackoff('usageLimited', null)).toBe(false);
    expect(isGoalCapacityBackoff('usageLimited', undefined)).toBe(false);
  });

  it('其它状态一律 false, 不受 reason 影响', () => {
    expect(isGoalCapacityBackoff('active', GOAL_OVERLOAD_LAST_REASON)).toBe(false);
    expect(isGoalCapacityBackoff('blocked', GOAL_OVERLOAD_LAST_REASON)).toBe(false);
    expect(isGoalCapacityBackoff(null, GOAL_OVERLOAD_LAST_REASON)).toBe(false);
  });
});
