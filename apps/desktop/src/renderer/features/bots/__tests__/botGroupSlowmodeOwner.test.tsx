// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { __testing as ownerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  clearBotGroupSlowmodeCooldown,
  recordBotGroupSlowmodeLimit,
  recordBotGroupSlowmodeSent,
  useBotGroupSlowmodeCooldown,
} from '../botGroupSlowmode';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-25T12:00:00Z'));
  setDataOwnerGeneration('account-a');
});

afterEach(() => {
  cleanup();
  clearBotGroupSlowmodeCooldown();
  ownerTesting.reset();
  vi.useRealTimers();
});

function observe(groupId: string, scope: 'message' | 'topic_post') {
  return renderHook(() => useBotGroupSlowmodeCooldown({ groupId, scope, intervalSeconds: 60 }));
}

it.each(['message', 'topic_post'] as const)('keeps local %s cooldowns separate across owner changes', scope => {
  const page = observe('shared', scope);
  act(() => recordBotGroupSlowmodeSent('shared', scope));
  expect(page.result.current.remainingSeconds).toBe(60);
  act(() => setDataOwnerGeneration('account-b'));
  expect(page.result.current.active).toBe(false);
  act(() => recordBotGroupSlowmodeLimit('shared', scope, Date.now() + 15_000));
  expect(page.result.current.remainingSeconds).toBe(15);

  act(() => { vi.advanceTimersByTime(10_000); });
  act(() => setDataOwnerGeneration('account-a'));
  expect(page.result.current.remainingSeconds).toBe(50);
  act(() => setDataOwnerGeneration('account-b'));
  expect(page.result.current.remainingSeconds).toBe(5);
  act(() => { vi.advanceTimersByTime(5_000); });
  expect(page.result.current.active).toBe(false);
});

it('preserves the same owner through a generation refresh and isolates an ownerless transition', () => {
  recordBotGroupSlowmodeLimit('shared', 'message', Date.now() + 30_000);
  const page = observe('shared', 'message');
  act(() => setDataOwnerGeneration('account-a'));
  expect(page.result.current.remainingSeconds).toBe(30);
  act(() => setDataOwnerGeneration(null));
  expect(page.result.current.active).toBe(false);
  act(() => recordBotGroupSlowmodeSent('shared', 'message'));
  act(() => setDataOwnerGeneration('account-b'));
  expect(page.result.current.active).toBe(false);
  act(() => setDataOwnerGeneration('account-a'));
  expect(page.result.current.remainingSeconds).toBe(30);
});

it('clears a scope or group only for the active owner, including after remount', () => {
  recordBotGroupSlowmodeSent('shared', 'message');
  recordBotGroupSlowmodeLimit('shared', 'topic_post', Date.now() + 90_000);
  setDataOwnerGeneration('account-b');
  const message = observe('shared', 'message');
  const topic = observe('shared', 'topic_post');
  expect(message.result.current.active).toBe(false);
  expect(topic.result.current.active).toBe(false);
  act(() => {
    recordBotGroupSlowmodeSent('shared', 'message');
    recordBotGroupSlowmodeSent('shared', 'topic_post');
    clearBotGroupSlowmodeCooldown('shared', 'message');
  });
  expect(message.result.current.active).toBe(false);
  expect(topic.result.current.active).toBe(true);
  act(() => clearBotGroupSlowmodeCooldown('shared'));
  expect(topic.result.current.active).toBe(false);
  message.unmount();
  topic.unmount();
  setDataOwnerGeneration('account-a');
  expect(observe('shared', 'message').result.current.remainingSeconds).toBe(60);
  expect(observe('shared', 'topic_post').result.current.remainingSeconds).toBe(90);
});

it('does not alias owner and group IDs that contain separators', () => {
  setDataOwnerGeneration('account:a');
  recordBotGroupSlowmodeSent('shared', 'message');
  setDataOwnerGeneration('account');
  expect(observe('a:shared', 'message').result.current.active).toBe(false);
});

it('recomputes serverRetryAt when slowmode interval is shortened after a 429 limit creates the bucket', () => {
  const hook = renderHook(
    ({ intervalSeconds }: { intervalSeconds: number }) =>
      useBotGroupSlowmodeCooldown({ groupId: 'room-shorten', scope: 'message', intervalSeconds }),
    { initialProps: { intervalSeconds: 60 } },
  );
  act(() => recordBotGroupSlowmodeLimit('room-shorten', 'message', Date.now() + 60_000));
  expect(hook.result.current.remainingSeconds).toBe(60);

  act(() => { vi.advanceTimersByTime(20_000); });
  expect(hook.result.current.remainingSeconds).toBe(40);

  hook.rerender({ intervalSeconds: 10 });
  expect(hook.result.current.active).toBe(false);
  expect(hook.result.current.remainingSeconds).toBe(0);
});

it('preserves a 429 cooldown when the slowmode interval increases and returns to its original value', () => {
  const hook = renderHook(
    ({ intervalSeconds }: { intervalSeconds: number }) =>
      useBotGroupSlowmodeCooldown({ groupId: 'room-oscillate', scope: 'message', intervalSeconds }),
    { initialProps: { intervalSeconds: 60 } },
  );
  act(() => recordBotGroupSlowmodeLimit('room-oscillate', 'message', Date.now() + 60_000));
  expect(hook.result.current.remainingSeconds).toBe(60);

  hook.rerender({ intervalSeconds: 120 });
  act(() => { vi.advanceTimersByTime(10_000); });
  expect(hook.result.current.remainingSeconds).toBe(50);

  hook.rerender({ intervalSeconds: 60 });
  expect(hook.result.current.active).toBe(true);
  expect(hook.result.current.remainingSeconds).toBe(50);

  hook.rerender({ intervalSeconds: 30 });
  expect(hook.result.current.active).toBe(true);
  expect(hook.result.current.remainingSeconds).toBe(20);
});

it('accepts a fresh 429 deadline after shortening the slowmode interval', () => {
  const hook = renderHook(
    ({ intervalSeconds }: { intervalSeconds: number }) =>
      useBotGroupSlowmodeCooldown({ groupId: 'room-fresh-429', scope: 'message', intervalSeconds }),
    { initialProps: { intervalSeconds: 60 } },
  );
  act(() => recordBotGroupSlowmodeLimit('room-fresh-429', 'message', Date.now() + 60_000));
  expect(hook.result.current.remainingSeconds).toBe(60);

  act(() => { vi.advanceTimersByTime(20_000); });
  hook.rerender({ intervalSeconds: 10 });
  expect(hook.result.current.active).toBe(false);

  act(() => { vi.advanceTimersByTime(15_000); });
  act(() => recordBotGroupSlowmodeLimit('room-fresh-429', 'message', Date.now() + 10_000));
  expect(hook.result.current.active).toBe(true);
  expect(hook.result.current.remainingSeconds).toBe(10);

  act(() => { vi.advanceTimersByTime(10_000); });
  expect(hook.result.current.active).toBe(false);
});

it('counts down monotonically without stalling when a shortened cap clamps an oversized server deadline', () => {
  const hook = renderHook(
    ({ intervalSeconds }: { intervalSeconds: number }) =>
      useBotGroupSlowmodeCooldown({ groupId: 'room-cap-decay', scope: 'message', intervalSeconds }),
    { initialProps: { intervalSeconds: 60 } },
  );
  act(() => recordBotGroupSlowmodeLimit('room-cap-decay', 'message', Date.now() + 90_000));
  expect(hook.result.current.remainingSeconds).toBe(90);

  hook.rerender({ intervalSeconds: 10 });
  expect(hook.result.current.remainingSeconds).toBe(10);

  act(() => { vi.advanceTimersByTime(5_000); });
  expect(hook.result.current.remainingSeconds).toBe(5);

  act(() => { vi.advanceTimersByTime(5_000); });
  expect(hook.result.current.active).toBe(false);
});

it('never extends an existing shortened cooldown when the interval is shortened again before it lifts', () => {
  const hook = renderHook(
    ({ intervalSeconds }: { intervalSeconds: number }) =>
      useBotGroupSlowmodeCooldown({ groupId: 'room-consecutive-shorten', scope: 'message', intervalSeconds }),
    { initialProps: { intervalSeconds: 60 } },
  );
  act(() => recordBotGroupSlowmodeLimit('room-consecutive-shorten', 'message', Date.now() + 90_000));
  expect(hook.result.current.remainingSeconds).toBe(90);

  hook.rerender({ intervalSeconds: 30 });
  expect(hook.result.current.remainingSeconds).toBe(30);

  act(() => { vi.advanceTimersByTime(25_000); });
  expect(hook.result.current.remainingSeconds).toBe(5);

  hook.rerender({ intervalSeconds: 10 });
  expect(hook.result.current.remainingSeconds).toBe(5);

  act(() => { vi.advanceTimersByTime(5_000); });
  expect(hook.result.current.active).toBe(false);
});
