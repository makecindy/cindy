/**
 * 测试价值
 * - 生产入口与可观察结果：@cindy/maker-shared/inbox-clear-celebration 的 createInboxClearTracker
 *   （Desktop 与 Mobile 共用的待处理清空礼花状态机），断言各转移路径返回 waiting / success / invalid / null 及起点坐标。
 * - Bug／规则依据：docs/product-rules/task-inbox.md「清空待处理」；修复此前在待处理非空期间的后台离开
 *   （如回复任务进入进行中）或超过 30 秒的前序已完成操作连坐阻止后续清空礼花，以及确认弹窗等待超过 30 秒导致失效的缺陷。
 * - 现有覆盖缺口：此前桌面与手机各自维护一份不同实现，缺少共享契约单测覆盖跨端一致状态机与弹窗超时边界。
 * - 最小失败输入：2 条待处理任务（[first, last]）先经后台移出或间隔超 30s 处理后再清空末项；以及 1 条任务确认弹窗等待 35s 后确认。
 * - tier：unit（纯内存，无 React/DOM/I/O）。
 */

import { describe, expect, it, vi } from 'vitest';
import {
  INBOX_DISPOSITION_TTL_MS,
  createInboxClearTracker,
  type InboxDisposition,
} from '../inboxClearCelebration.js';

describe('createInboxClearTracker', () => {
  it.each(['background', 'failed', 'confirmed', 'returned'] as const)(
    'does not let an earlier %s departure while Pending stays non-empty block clearing the last task',
    (outcome) => {
      const tracker = createInboxClearTracker();
      const departures = new Map<string, InboxDisposition | null>();
      const first = 'inbox:d:first';
      const last = 'inbox:d:last';

      const attempt = outcome === 'background' ? null : tracker.mark(first, { x: 1, y: 2 }, 1_000);
      expect(tracker.observe(departures, [first, last], [last], 1_000)).toBeNull();
      if (attempt) tracker.settle(first, attempt, outcome === 'confirmed', { now: 1_005 });
      expect(tracker.observe(departures, [last], [last], 1_010)).toBeNull();

      // Advance well beyond the 30s post-settle TTL before handling the remaining task.
      const lastAt = 1_000 + INBOX_DISPOSITION_TTL_MS + 5_000;
      if (outcome === 'returned') {
        expect(tracker.observe(departures, [last], [first, last], lastAt)).toBeNull();
        const rehandled = tracker.mark(first, null, lastAt);
        tracker.settle(first, rehandled, true, { now: lastAt });
      }
      const origin = { x: 32, y: 64 };
      const lastAttempt = tracker.mark(last, origin, lastAt);
      tracker.settle(last, lastAttempt, true, { now: lastAt });
      const beforeClear = outcome === 'returned' ? [first, last] : [last];

      expect(tracker.observe(departures, beforeClear, [], lastAt)).toEqual({
        status: 'success',
        origin,
      });
    },
  );

  it('rejects simultaneous background departure alongside an explicit completion in the clearing tick', () => {
    const tracker = createInboxClearTracker();
    const departures = new Map<string, InboxDisposition | null>();
    const attempt = tracker.mark('b', { x: 10, y: 20 }, 1_000);
    tracker.settle('b', attempt, true, { now: 1_000 });

    expect(tracker.observe(departures, ['a', 'b'], [], 1_050)).toEqual({ status: 'invalid' });
  });

  it('waits for rapid-fire in-flight writes across the last rows and picks the later action origin', () => {
    const tracker = createInboxClearTracker();
    const departures = new Map<string, InboxDisposition | null>();
    const listener = vi.fn();
    const unsub = tracker.subscribe(listener);

    const a = tracker.mark('a', { x: 10, y: 10 }, 1_000);
    expect(tracker.observe(departures, ['a', 'b'], ['b'], 1_000)).toBeNull();

    const b = tracker.mark('b', { x: 80, y: 90 }, 1_100);
    expect(tracker.observe(departures, ['b'], [], 1_100)).toEqual({ status: 'waiting' });

    // Even when the later swipe settles before the earlier slow RPC, keep the later action's origin.
    tracker.settle('b', b, true, { now: 1_150 });
    expect(tracker.observe(departures, [], [], 1_150)).toEqual({ status: 'waiting' });

    tracker.settle('a', a, true, { now: 1_300 });
    expect(tracker.observe(departures, [], [], 1_300)).toEqual({
      status: 'success',
      origin: { x: 80, y: 90 },
    });
    expect(listener).toHaveBeenCalledTimes(2);
    // Consumed once: subsequent empty observation is a no-op.
    expect(tracker.observe(departures, [], [], 1_310)).toBeNull();
    unsub();
  });

  it('stays quiet if an in-flight rapid-fire write fails or a background row empties Pending during it', () => {
    const tracker = createInboxClearTracker();
    const departures = new Map<string, InboxDisposition | null>();

    const a = tracker.mark('a', { x: 10, y: 10 }, 1_000);
    expect(tracker.observe(departures, ['a', 'b'], ['b'], 1_000)).toBeNull();
    // Background move empties Pending while `a` is still in flight.
    expect(tracker.observe(departures, ['b'], [], 1_050)).toEqual({ status: 'invalid' });
    tracker.settle('a', a, true, { now: 1_100 });
    expect(tracker.observe(departures, [], [], 1_100)).toBeNull();

    // Concurrent rapid-fire where one write fails must not celebrate.
    const c = tracker.mark('c', { x: 10, y: 10 }, 2_000);
    expect(tracker.observe(departures, ['c', 'd'], ['d'], 2_000)).toBeNull();
    const d = tracker.mark('d', { x: 20, y: 20 }, 2_050);
    expect(tracker.observe(departures, ['d'], [], 2_050)).toEqual({ status: 'waiting' });
    tracker.settle('c', c, false, { now: 2_100 });
    expect(tracker.observe(departures, [], [], 2_100)).toEqual({ status: 'invalid' });
    tracker.settle('d', d, true, { now: 2_150 });
    expect(tracker.observe(departures, [], [], 2_150)).toBeNull();
  });

  it('starts the 30s post-settle TTL on confirmation so long confirmation dialogs still celebrate', () => {
    const tracker = createInboxClearTracker();
    const departures = new Map<string, InboxDisposition | null>();

    const attempt = tracker.mark('a', { x: 120, y: 340 }, 1_000);
    const confirmedAt = 1_000 + INBOX_DISPOSITION_TTL_MS + 10_000;
    tracker.settle('a', attempt, true, { origin: { x: 500, y: 400 }, now: confirmedAt });

    // Within 30s after confirmation: succeeds with the confirmation click origin.
    expect(tracker.observe(departures, ['a'], [], confirmedAt + 500)).toEqual({
      status: 'success',
      origin: { x: 500, y: 400 },
    });

    // Past 30s after settlement: expires.
    const late = tracker.mark('b', { x: 1, y: 2 }, confirmedAt + 1_000);
    tracker.settle('b', late, true, { now: confirmedAt + 1_000 });
    expect(
      tracker.observe(departures, ['b'], [], confirmedAt + 1_000 + INBOX_DISPOSITION_TTL_MS + 1),
    ).toEqual({ status: 'invalid' });
  });

  it('forgets prior success when a task returns to Pending', () => {
    const tracker = createInboxClearTracker();
    const departures = new Map<string, InboxDisposition | null>();
    const attempt = tracker.mark('a', { x: 10, y: 20 }, 1_000);
    tracker.settle('a', attempt, true, { now: 1_000 });

    expect(tracker.observe(departures, [], ['a'], 1_050)).toBeNull();
    expect(tracker.observe(departures, ['a'], [], 1_100)).toEqual({ status: 'invalid' });
  });

  it('celebrates explicit prompt responses regardless of settle/departure order and stays quiet on unmarked message sends or failure', () => {
    const tracker = createInboxClearTracker();
    const departures = new Map<string, InboxDisposition | null>();
    const promptOrigin = { x: 840, y: 760 };

    // Order A: explicit prompt response settles before running signal empties Pending.
    const first = tracker.mark('a', promptOrigin, 1_000);
    tracker.settle('a', first, true, { now: 1_050 });
    expect(tracker.observe(departures, ['a'], ['a'], 1_050)).toBeNull();
    expect(tracker.observe(departures, ['a'], [], 1_200)).toEqual({
      status: 'success',
      origin: promptOrigin,
    });

    // Order B: optimistic running empties Pending while prompt response is still in flight.
    const second = tracker.mark('b', promptOrigin, 2_000);
    expect(tracker.observe(departures, ['b'], [], 2_010)).toEqual({ status: 'waiting' });
    tracker.settle('b', second, true, { now: 2_120 });
    expect(tracker.observe(departures, [], [], 2_120)).toEqual({
      status: 'success',
      origin: promptOrigin,
    });

    // Order C: failed response must never celebrate.
    const failed = tracker.mark('c', promptOrigin, 3_000);
    expect(tracker.observe(departures, ['c'], [], 3_010)).toEqual({ status: 'waiting' });
    tracker.settle('c', failed, false, { now: 3_080 });
    expect(tracker.observe(departures, [], [], 3_080)).toEqual({ status: 'invalid' });

    // Order D: sending a chat message clears Pending without a disposition and must stay quiet.
    expect(tracker.observe(departures, ['d'], [], 4_000)).toEqual({ status: 'invalid' });
  });
});
