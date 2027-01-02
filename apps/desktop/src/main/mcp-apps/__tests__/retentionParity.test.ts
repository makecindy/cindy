import { afterEach, expect, it, vi } from 'vitest';
import { createMcpAppRetentionScheduler } from '../../../renderer/mcpAppRetentionScheduler.js';
import {
  decideMcpAppRetention,
  decideMcpAppRetainedClose,
  decideMcpAppViewSlot,
  finishMcpAppRetention,
  type McpAppRetentionEntry,
} from '../../../shared/mcpAppRetention.js';

const view = { caller: 'renderer:1', viewId: 'view', owner: 'owner', generation: 1, lastInteractionAt: 0 };
const windowState = {
  windowVisible: true, regionVisible: true, intersecting: false, wasVisible: true,
  revealed: true, localPlugin: true, eligible: true, resource: false,
};
const hostState = {
  resource: false, windowHidden: false, plugin: true, suspended: true, hiddenSuspended: false,
  resuming: false, closing: false, waitingForThisCaller: false,
};

afterEach(() => vi.useRealTimers());

it('replays a delayed Host request from the original offscreen time', () => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  const window = decideMcpAppRetention([], view, { layer: 'window', ...windowState, now: Date.now() });
  const [entry] = window.retained;
  vi.advanceTimersByTime(14_999);
  const request = () => decideMcpAppRetention([], view, { layer: 'host',
    ...hostState, now: Date.now(), offscreenSince: entry.offscreenSince,
  });
  expect(request()).toMatchObject({ reply: 'keep-waiting', retained: [{ expiresAt: 25_000 }] });
  vi.advanceTimersByTime(1);
  expect(request()).toMatchObject({ reply: 'evict', retained: [], evicted: [{ expiresAt: 25_000 }] });
});

it('keeps pages of a window attached through the Host like pages of a local window, and never those of a device', () => {
  const decide = (caller: string) => decideMcpAppRetention([], { ...view, caller }, { layer: 'host', ...hostState, now: 1_000, offscreenSince: 1_000 }).reply;
  expect([decide('renderer:1'), decide('window:1'), decide('device:1')]).toEqual(['keep-waiting', 'keep-waiting', 'resume']);
});

it('keeps the initial offscreen pause when the window is subsequently minimized', () => {
  const first = decideMcpAppRetention([], view, { layer: 'window', ...windowState, now: 1_000 });
  expect(first.suspend).toBe(false);
  const minimized = decideMcpAppRetention(first.retained, { ...view, generation: 2 }, { layer: 'window',
    ...windowState, now: 1_500, windowVisible: false, wasVisible: false,
  });
  expect(minimized).toMatchObject({
    offscreenBeforeHide: true, suspend: undefined, retained: [{ generation: 1, windowHidden: false, expiresAt: 16_000 }],
  });
});

it('filters expired and former-owner Host entries before selecting the least recent of the survivors', () => {
  const entry = (viewId: string, caller: string, lastInteractionAt: number, expiresAt: number, owner = 'owner'): McpAppRetentionEntry =>
    Object.freeze({ ...view, viewId, caller, owner, lastInteractionAt, expiresAt, offscreenSince: 1_000, windowHidden: false });
  const pool = Object.freeze([
    entry('former', 'renderer:3', 800, 16_000, 'former-owner'),
    entry('hot', 'renderer:2', 990, 16_000),
    entry('warm-1', 'renderer:5', 985, 16_000),
    entry('warm-2', 'renderer:6', 984, 16_000),
    entry('cold', 'renderer:3', 980, 16_000),
    entry('expired', 'renderer:4', 999, 1_999),
  ]);
  const result = decideMcpAppRetention(pool, { ...view, lastInteractionAt: 1_100 }, { layer: 'host',
    ...hostState, now: 2_000, offscreenSince: 1_100,
  });
  expect(result.evicted.map(item => item.viewId)).toEqual(['former', 'expired', 'cold']);
  expect(result.retained.map(item => item.viewId)).toEqual(['hot', 'warm-1', 'warm-2', 'view']);
  expect(result.retained[3].expiresAt).toBe(16_100);
  expect(pool.map(item => item.viewId)).toEqual(['former', 'hot', 'warm-1', 'warm-2', 'cold', 'expired']);
});

it('queues a foreground request for its own window and does not spend the slot until disposal', () => {
  const pool = decideMcpAppRetention([], view, { layer: 'host', ...hostState, now: 1_000, offscreenSince: 1_000 }).retained;
  const slot = { owner: 'owner', caller: view.caller, mountedForCaller: 16 };
  expect(decideMcpAppViewSlot(pool, { ...slot, waiting: false })).toEqual({ admission: 'reject' });
  expect(decideMcpAppViewSlot(pool, { ...slot, waiting: true })).toEqual({ admission: 'queue', evict: pool[0] });
  expect(decideMcpAppViewSlot(pool, { ...slot, caller: 'renderer:other', waiting: true }).evict).toBeUndefined();
  expect(decideMcpAppViewSlot([], { ...slot, waiting: false })).toEqual({ admission: 'reject' });
  expect(decideMcpAppViewSlot([], { ...slot, mountedForCaller: 15, waiting: false })).toEqual({ admission: 'open' });
});

it.each([
  ['timer', 'host-eviction', 'hidden-activity'],
  ['hidden-activity', 'host-eviction', 'timer'],
  ['host-eviction', 'timer', 'hidden-activity'],
] as const)('closes the current generation once when completion arrives as %s, %s, %s', (...events) => {
  const pool = decideMcpAppRetention([], { ...view, generation: 2 }, { layer: 'window',
    ...windowState, now: 10_000, windowVisible: false, intersecting: true,
  }).retained;
  const stale = finishMcpAppRetention(pool, { ...view, now: 40_000, event: 'timer' });
  expect(stale.close).toBeUndefined();
  expect(finishMcpAppRetention(pool, { ...view, generation: 2, owner: 'other', now: 40_000, event: 'timer' }).close).toBeUndefined();
  let retained = stale.retained;
  const closes = events.flatMap(event => {
    const result = finishMcpAppRetention(retained, { ...view, generation: 2, now: 40_000, event });
    retained = result.retained;
    return result.close ? [result.close] : [];
  });
  expect(closes).toEqual([{ entry: pool[0], retainedHandshake: events[0] !== 'hidden-activity' }]);
  expect(retained).toEqual([]);
});

it('waits for disposal after stale saves and does not release twice after timeout', () => {
  const initial = Object.freeze({ generation: 2, owner: 'owner', deadline: 1_000, teardownId: 'close', saved: false, released: false });
  let close = initial as typeof initial | ReturnType<typeof decideMcpAppRetainedClose>['close'];
  let saves = 0;
  let releases = 0;
  for (const signal of [
    { event: 'save', generation: 1, owner: 'owner', now: 10 },
    { event: 'save', generation: 2, owner: 'next', now: 20 },
    { event: 'reply', generation: 2, owner: 'owner', now: 50, replyId: 'other' },
    { event: 'timeout', generation: 2, owner: 'next', now: 999 },
    { event: 'timeout', generation: 2, owner: 'next', now: 1_000 },
    { event: 'dispose', generation: 2, owner: 'next', now: 1_035 },
    { event: 'save', generation: 2, owner: 'owner', now: 1_100 },
  ] as const) {
    const decision = decideMcpAppRetainedClose(close, signal);
    close = decision.close;
    saves += Number(decision.save);
    releases += Number(decision.release);
  }
  expect(saves).toBe(0);
  expect(releases).toBe(1);
  expect(initial.released).toBe(false);
});

it.each([
  { hidden: false, resource: false, keepMs: 15_000 },
  { hidden: true, resource: false, keepMs: 30_000 },
  { hidden: true, resource: true, keepMs: 60_000 },
])('replays the window departure and closes once at $keepMs ms', ({ hidden, resource, keepMs }) => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  const onClose = vi.fn();
  const scheduler = createMcpAppRetentionScheduler(onClose);
  const tag = { ...view, mount: {} };
  const departure = { ...windowState, windowVisible: !hidden, resource };
  const planned = decideMcpAppRetention([], tag, { ...departure, layer: 'window', now: Date.now() });
  expect(scheduler.observe(tag, departure, 0)).toEqual({
    visible: false, entry: planned.retained[0], suspend: hidden,
  });
  expect(planned.retained[0].expiresAt).toBe(1_000 + keepMs);
  vi.advanceTimersByTime(500);
  if (!hidden) {
    const minimized = { ...departure, windowVisible: false, wasVisible: false };
    expect(scheduler.observe(tag, minimized, 800)).toEqual({
      visible: false, entry: planned.retained[0], suspend: undefined,
    });
  }
  vi.advanceTimersByTime(keepMs - 501);
  expect(onClose).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  const closeKind = hidden ? 'retained' : 'ordinary';
  expect(onClose).toHaveBeenCalledExactlyOnceWith(tag, closeKind);

  scheduler.finishRetention(tag, 'host-eviction');
  vi.advanceTimersByTime(60_000);
  expect(onClose).toHaveBeenCalledExactlyOnceWith(tag, closeKind);
});

it('shares four window positions with custom MCP and closes in interaction and timer order', () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  const onClose = vi.fn();
  const scheduler = createMcpAppRetentionScheduler(onClose);
  const custom = { ...view, viewId: 'custom', mount: {} };
  const cold = { ...view, viewId: 'cold', mount: {} };
  const mid1 = { ...view, viewId: 'mid1', mount: {} };
  const mid2 = { ...view, viewId: 'mid2', mount: {} };
  const late = { ...view, viewId: 'late', mount: {} };
  scheduler.observe(custom, { ...windowState, localPlugin: false }, 900);
  vi.advanceTimersByTime(100);
  scheduler.observe(cold, windowState, 700);
  vi.advanceTimersByTime(100);
  scheduler.observe(mid1, windowState, 950);
  vi.advanceTimersByTime(100);
  scheduler.observe(mid2, windowState, 960);
  vi.advanceTimersByTime(100);
  scheduler.observe(late, windowState, 1_100);
  expect(onClose).toHaveBeenCalledExactlyOnceWith(cold, 'ordinary');
  vi.advanceTimersByTime(15_000);
  expect(onClose.mock.calls).toEqual([
    [cold, 'ordinary'],
    [custom, 'ordinary'],
    [mid1, 'ordinary'],
    [mid2, 'ordinary'],
    [late, 'ordinary'],
  ]);
});

it.each([
  ['timer', 'host-eviction', 'hidden-activity'],
  ['hidden-activity', 'host-eviction', 'timer'],
  ['host-eviction', 'timer', 'hidden-activity'],
  ['host-unavailable', 'timer', 'host-eviction'],
] as const)('ignores stale reports and closes once in outcome order %s, %s, %s', (...events) => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  const onClose = vi.fn();
  const scheduler = createMcpAppRetentionScheduler(onClose);
  const hidden = { ...windowState, windowVisible: false };
  const first = { ...view, mount: {} };
  const current = { ...first, generation: first.generation + 1 };
  scheduler.observe(first, hidden, 0);
  scheduler.cancelRetention(first);
  vi.advanceTimersByTime(1_000);
  scheduler.observe(current, hidden, 0);
  scheduler.cancelRetention(first);
  scheduler.finishRetention(first, 'host-eviction');
  scheduler.finishRetention({ ...current, owner: 'other' }, 'host-eviction');
  scheduler.finishRetention({ ...current, caller: 'renderer:other' }, 'host-eviction');
  scheduler.finishRetention({ ...current, mount: {} }, 'host-eviction');
  vi.advanceTimersByTime(29_000);
  expect(onClose).not.toHaveBeenCalled();
  const [firstEvent, ...lateEvents] = events;
  const deliver = (event: typeof events[number]) => {
    if (event === 'timer') vi.advanceTimersByTime(1_000);
    else scheduler.finishRetention(current, event);
  };
  const closeKind = firstEvent === 'hidden-activity' || firstEvent === 'host-unavailable' ? 'ordinary' : 'retained';
  deliver(firstEvent);
  expect(onClose).toHaveBeenCalledExactlyOnceWith(current, closeKind);

  lateEvents.forEach(deliver);
  expect(onClose).toHaveBeenCalledExactlyOnceWith(current, closeKind);
  expect(scheduler.observe(current, hidden, 0).entry).toBeUndefined();
});
