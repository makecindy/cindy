// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  clearBotGroupSlowmodeCooldown,
  recordBotGroupSlowmodeLimit,
  useBotGroupSlowmodeCooldown,
} from '../botGroupSlowmode';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-25T12:00:00Z'));
});

afterEach(() => {
  cleanup();
  clearBotGroupSlowmodeCooldown();
  vi.useRealTimers();
});

it.each(['message', 'topic_post'] as const)('shortens the first %s limit without restarting elapsed time', scope => {
  const page = renderHook((intervalSeconds: number) => useBotGroupSlowmodeCooldown({
    groupId: 'g', scope, intervalSeconds,
  }), { initialProps: 3600 });
  expect(page.result.current.active).toBe(false);
  act(() => recordBotGroupSlowmodeLimit('g', scope, Date.now() + 3_600_000));
  expect(page.result.current.remainingSeconds).toBe(3600);

  act(() => { vi.advanceTimersByTime(4_000); });
  page.rerender(10);
  expect(page.result.current.remainingSeconds).toBe(6);
  act(() => { vi.advanceTimersByTime(6_000); });
  expect(page.result.current.active).toBe(false);
});

it('honors a fresh server deadline and clears it when slowmode is disabled', () => {
  const page = renderHook((intervalSeconds: number) => useBotGroupSlowmodeCooldown({
    groupId: 'g', scope: 'message', intervalSeconds,
  }), { initialProps: 3600 });
  act(() => recordBotGroupSlowmodeLimit('g', 'message', Date.now() + 3_600_000));
  page.rerender(10);
  expect(page.result.current.remainingSeconds).toBe(10);
  act(() => recordBotGroupSlowmodeLimit('g', 'message', Date.now() + 15_000));
  expect(page.result.current.remainingSeconds).toBe(15);
  page.rerender(0);
  expect(page.result.current.active).toBe(false);
  page.rerender(10);
  expect(page.result.current.active).toBe(false);
});

it('caps a simultaneous rejection and settings change without inferring a send time', () => {
  const page = renderHook((intervalSeconds: number) => useBotGroupSlowmodeCooldown({
    groupId: 'g', scope: 'message', intervalSeconds,
  }), { initialProps: 60 });
  act(() => {
    recordBotGroupSlowmodeLimit('g', 'message', Date.now() + 40_000);
    page.rerender(10);
  });
  expect(page.result.current.remainingSeconds).toBe(10);
  act(() => { vi.advanceTimersByTime(10_000); });
  expect(page.result.current.active).toBe(false);
});

it('keeps a fresh deadline with an inactive composer and a stale foreground interval', () => {
  const useCooldown = (intervalSeconds: number) => useBotGroupSlowmodeCooldown({
    groupId: 'g', scope: 'message', intervalSeconds,
  });
  const hidden = renderHook(useCooldown, { initialProps: 0 });
  const page = renderHook(useCooldown, { initialProps: 60 });
  act(() => recordBotGroupSlowmodeLimit('g', 'message', Date.now() + 9_000));
  expect(hidden.result.current.active).toBe(false);
  expect(page.result.current.remainingSeconds).toBe(9);
  page.rerender(10);
  expect(page.result.current.remainingSeconds).toBe(9);
  act(() => { vi.advanceTimersByTime(9_000); });
  expect(page.result.current.active).toBe(false);
});

it.each([
  { interval: 0, background: false, limit: 'before' },
  { interval: 10, background: false, limit: 'before' },
  { interval: 10, background: true, limit: 'before' },
  { interval: 0, background: false, limit: 'both' },
  { interval: 0, background: false, limit: 'after' },
  { interval: 10, background: false, limit: 'after' },
])('reconciles a cached deadline on remount %o', ({ interval, background, limit }) => {
  const useCooldown = (intervalSeconds: number) => useBotGroupSlowmodeCooldown({
    groupId: 'g', scope: 'message', intervalSeconds,
  });
  if (background) renderHook(useCooldown, { initialProps: 3600 });
  const page = renderHook(useCooldown, { initialProps: 3600 });
  const retryAt = Date.now() + 3_600_000;
  if (limit !== 'after') act(() => recordBotGroupSlowmodeLimit('g', 'message', retryAt));
  page.unmount();
  if (limit !== 'before') act(() => recordBotGroupSlowmodeLimit('g', 'message', retryAt));
  act(() => { vi.advanceTimersByTime(4_000); });
  const restored = renderHook(useCooldown, { initialProps: interval });
  restored.rerender(10);
  expect(restored.result.current.remainingSeconds).toBe(interval === 0 ? 0 : 6);
});

it('keeps the active countdown when another composer remounts with stale zero settings', () => {
  const useCooldown = (intervalSeconds: number) => useBotGroupSlowmodeCooldown({
    groupId: 'g', scope: 'message', intervalSeconds,
  });
  const page = renderHook(useCooldown, { initialProps: 60 });
  const other = renderHook(useCooldown, { initialProps: 60 });
  act(() => recordBotGroupSlowmodeLimit('g', 'message', Date.now() + 9_000));
  other.unmount();
  renderHook(useCooldown, { initialProps: 0 });
  expect(page.result.current.remainingSeconds).toBe(9);
});

it('keeps a later shorter rejection when settings arrive after the rejection', () => {
  const page = renderHook((intervalSeconds: number) => useBotGroupSlowmodeCooldown({
    groupId: 'g', scope: 'message', intervalSeconds,
  }), { initialProps: 3600 });
  act(() => recordBotGroupSlowmodeLimit('g', 'message', Date.now() + 3_600_000));
  act(() => { vi.advanceTimersByTime(12_000); });
  act(() => recordBotGroupSlowmodeLimit('g', 'message', Date.now() + 9_000));
  expect(page.result.current.remainingSeconds).toBe(3588);
  act(() => { vi.advanceTimersByTime(1_000); });
  page.rerender(10);
  expect(page.result.current.remainingSeconds).toBe(8);
  act(() => { vi.advanceTimersByTime(8_000); });
  expect(page.result.current.active).toBe(false);
});
