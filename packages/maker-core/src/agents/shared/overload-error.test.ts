import { describe, it, expect } from 'vitest';

import {
  OVERLOAD_RETRY_MAX_ATTEMPTS,
  formatOverloadRetryMessage,
  isOverloadErrorMessage,
  overloadRetryDelayMs,
  parseOverloadError,
  parseOverloadRetryProgress,
} from './overload-error.js';

describe('parseOverloadError', () => {
  it('识别 Codex 的模型容量拒绝', () => {
    expect(parseOverloadError('Selected model is at capacity. Please try a different model.')).toEqual({
      kind: 'capacity',
    });
  });

  it('识别包在 Guardian 审批失败里的容量拒绝', () => {
    expect(
      parseOverloadError(
        'Automatic approval review failed: Selected model is at capacity. Please try a different model.',
      ),
    ).toEqual({ kind: 'capacity' });
  });

  it.each([529, undefined])('529 状态码优先判定为 overloaded（errorStatus=%s 时走文本）', (status) => {
    const message = status === 529 ? 'upstream busy' : 'overloaded_error: Overloaded';
    expect(parseOverloadError(message, status)).toEqual({ kind: 'overloaded' });
  });

  it('529 状态码的判定不依赖文本措辞', () => {
    expect(parseOverloadError('', 529)).toEqual({ kind: 'overloaded' });
  });

  it.each([
    'buffer capacity dropping → replayLossy',
    'dictionary capacity exceeded',
    'increase the cache capacity to 256',
    'the operator is overloaded for this type',
    'Invalid API key',
    'context window exceeded',
    'rate limit exceeded',
    'Request timed out.',
    'order id 15294 rejected',
  ])('不误伤非过载消息: %s', (msg) => {
    expect(parseOverloadError(msg)).toBeNull();
  });

  it('把上游「engine is currently overloaded」认成 capacity', () => {
    expect(parseOverloadError('rate limit exceeded: The engine is currently overloaded')).toEqual({
      kind: 'capacity',
    });
  });

  it('isOverloadErrorMessage 与 parseOverloadError 判定一致', () => {
    expect(isOverloadErrorMessage('Selected model is at capacity.')).toBe(true);
    expect(isOverloadErrorMessage('buffer capacity dropping')).toBe(false);
    expect(isOverloadErrorMessage('upstream busy', 529)).toBe(true);
  });

  it('结构化 tag 命中时不需要文案配合（真正解开对 codex 文案的依赖）', () => {
    expect(parseOverloadError('upstream refused the request', undefined, 'serverOverloaded')).toEqual({
      kind: 'capacity',
    });
    expect(parseOverloadError('', undefined, 'serverOverloaded')).toEqual({ kind: 'capacity' });
  });

  it('结构化 tag 优先于文案与状态码', () => {
    expect(parseOverloadError('overloaded_error', 529, 'serverOverloaded')).toEqual({
      kind: 'capacity',
    });
  });

  it('非过载的结构化 tag 不触发过载判定', () => {
    for (const tag of ['usageLimitExceeded', 'contextWindowExceeded', 'unauthorized', 'other']) {
      expect(parseOverloadError('some failure', undefined, tag)).toBeNull();
    }
  });

  it('tag 缺席或不认识时退回文案兜底（老 daemon 不发该字段）', () => {
    expect(parseOverloadError('Selected model is at capacity.', undefined, undefined)).toEqual({
      kind: 'capacity',
    });
    expect(parseOverloadError('Selected model is at capacity.', undefined, 'someFutureVariant')).toEqual(
      { kind: 'capacity' },
    );
  });

  it('isOverloadErrorMessage 同样吃结构化 tag', () => {
    expect(isOverloadErrorMessage('nothing quotable', undefined, 'serverOverloaded')).toBe(true);
    expect(isOverloadErrorMessage('nothing quotable', undefined, 'other')).toBe(false);
  });
});

describe('overloadRetryDelayMs', () => {
  it('无 jitter 时按 2s 起指数退避', () => {
    const mid = () => 0.5;
    expect(overloadRetryDelayMs(1, mid)).toBe(2_000);
    expect(overloadRetryDelayMs(2, mid)).toBe(4_000);
    expect(overloadRetryDelayMs(3, mid)).toBe(8_000);
    expect(overloadRetryDelayMs(4, mid)).toBe(16_000);
  });

  it('单次退避封顶 30s，不随 attempt 无限增长', () => {
    const mid = () => 0.5;
    expect(overloadRetryDelayMs(5, mid)).toBe(30_000);
    expect(overloadRetryDelayMs(50, mid)).toBe(30_000);
  });

  it('jitter 之后也不越过 30s 上限', () => {
    expect(overloadRetryDelayMs(5, () => 0.999999)).toBe(30_000);
    expect(overloadRetryDelayMs(50, () => 0.999999)).toBe(30_000);
    expect(overloadRetryDelayMs(5, () => 0)).toBe(22_500);
  });

  it('jitter 幅度为 ±25%', () => {
    expect(overloadRetryDelayMs(1, () => 0)).toBe(1_500);
    expect(overloadRetryDelayMs(1, () => 0.999999)).toBe(2_500);
  });

  it('attempt 小于 1 时退化为基数，不产生负指数', () => {
    const mid = () => 0.5;
    expect(overloadRetryDelayMs(0, mid)).toBe(2_000);
  });

  it('重试上限保持在小数值，避免容量故障期烧额度', () => {
    expect(OVERLOAD_RETRY_MAX_ATTEMPTS).toBe(4);
  });
});

describe('重投进度编码', () => {
  it('保留原始错误原文并追加进度后缀', () => {
    const raw = 'Selected model is at capacity. Please try a different model.';
    const formatted = formatOverloadRetryMessage(raw, 2, 4);
    expect(formatted).toBe(`${raw} (auto-retry 2/4)`);
    expect(isOverloadErrorMessage(formatted)).toBe(true);
  });

  it('format 与 parse 互为逆运算', () => {
    const formatted = formatOverloadRetryMessage('upstream at capacity', 3, 4);
    expect(parseOverloadRetryProgress(formatted)).toEqual({ attempt: 3, maxAttempts: 4 });
  });

  it.each([
    'Selected model is at capacity. Please try a different model.',
    'auto-retry 2/4 was attempted earlier',
    'foo (auto-retry 0/4)',
    'foo (auto-retry 5/4)',
    'foo (auto-retry 2)',
  ])('无有效进度后缀时返回 null: %s', (msg) => {
    expect(parseOverloadRetryProgress(msg)).toBeNull();
  });
});
