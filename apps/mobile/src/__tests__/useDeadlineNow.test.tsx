// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useDeadlineNow } from '@/hooks/useDeadlineNow';

const app = vi.hoisted(() => ({ listeners: new Set<(state: string) => void>() }));
vi.mock('@/platform/appForegroundState', () => ({
  getEffectiveAppState: () => 'active',
  subscribeAppForegroundState: (listener: (state: string) => void) => {
    app.listeners.add(listener);
    return { remove: () => app.listeners.delete(listener) };
  },
}));

let root: Root;
let now: number;
function Probe({ until, step }: { until?: number; step?: number }) {
  now = useDeadlineNow(until, step);
  return null;
}
function advance(ms: number) {
  act(() => { vi.advanceTimersByTime(ms); });
}
function move(state: string) {
  act(() => { app.listeners.forEach(listener => listener(state)); });
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  vi.setSystemTime(1000);
  root = createRoot(document.createElement('div'));
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  expect(app.listeners.size).toBe(0);
});

it.each([250, 1000])('aligns %i ms ticks with expiry and leaves no recurring work after zero', step => {
  act(() => root.render(<Probe until={3101} step={step} />));
  advance(100);
  expect(now).toBe(1000);
  advance(1);
  expect(now).toBe(1101);
  advance(step);
  expect(now).toBe(1101 + step);
  advance(2000 - step);
  expect(now).toBe(3101);
  expect(vi.getTimerCount()).toBe(0);
  expect(app.listeners.size).toBe(0);
  advance(60_000);
  expect(now).toBe(3101);
  act(() => root.render(<Probe until={100000} step={step} />));
  expect(vi.getTimerCount()).toBe(1);
  act(() => root.render(<Probe />));
  expect(vi.getTimerCount()).toBe(0);
});

it('suspends in background and catches up without replaying missed ticks', () => {
  act(() => root.render(<Probe until={4000} />));
  move('background');
  expect(vi.getTimerCount()).toBe(0);
  advance(2000);
  move('active');
  expect(now).toBe(3000);
  move('inactive');
  advance(2000);
  move('active');
  expect(now).toBe(5000);
  expect(vi.getTimerCount()).toBe(0);
});
