/**
 * 测试价值
 * - 生产入口：session turn observer 的「我的浏览器」任务标签收尾判定。
 * - 最小失败输入：inTurn、goalOwned、pendingInteractions、queuedInput 的边界组合。
 * - tier: unit；纯函数，无外部依赖。
 */
import { describe, expect, it } from 'vitest';

import { shouldCloseTaskTabsAfterTurn } from '../browser-task-tab-cleanup';

describe('shouldCloseTaskTabsAfterTurn', () => {
  it.each([
    [{ inTurn: false, goalOwned: false, pendingInteractions: 0, queuedInput: false }, true, 'idle task with no follow-up'],
    [{ inTurn: true, goalOwned: false, pendingInteractions: 0, queuedInput: false }, false, 'turn still running'],
    [{ inTurn: false, goalOwned: true, pendingInteractions: 0, queuedInput: false }, false, 'active Goal continues'],
    [{ inTurn: false, goalOwned: false, pendingInteractions: 1, queuedInput: false }, false, 'waiting for user input'],
    [{ inTurn: false, goalOwned: false, pendingInteractions: 0, queuedInput: true }, false, 'follow-up input is queued'],
  ])('returns %s for %s', (input, expected) => {
    expect(shouldCloseTaskTabsAfterTurn(input)).toBe(expected);
  });
});
