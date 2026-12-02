// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const lifecycle = vi.hoisted(() => ({ state: 'active', listeners: new Set<() => void>() }));
vi.mock('react-native', () => ({ AppState: {
  get currentState() { return lifecycle.state; },
  addEventListener: (_event: string, listener: () => void) => {
    lifecycle.listeners.add(listener);
    return { remove: () => lifecycle.listeners.delete(listener) };
  },
} }));
// Factual elapsed time must still advance when animations are reduced.
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
import { AnimationVisibilityProvider } from '@/hooks/useLoopingAnimation';
import { useForegroundNow } from '@/hooks/useForegroundNow';
import { useMinuteNow } from '@/utils/useMinuteNow';

// Test value (unit): renders the production display clocks and checks visible
// timestamps. Background/retained pages previously kept timers, and the minute
// label had no foreground catch-up. Existing suites mock useMinuteNow and do not
// exercise this lifecycle. Minimal input: one clock, background, clock advance,
// foreground before the next tick. This separate jsdom file owns AppState and
// fake-clock fixtures; no network, storage, or real waits. Four cases take <200ms
// of test time locally (unit-file budget: 5s).
let root: Root;
let host: HTMLDivElement;
function Minute({ id = 'minute' }: { id?: string }) { return <span data-id={id}>{useMinuteNow()}</span>; }
function Seconds({ enabled = true }: { enabled?: boolean }) { return <span data-id="seconds">{useForegroundNow(1000, enabled)}</span>; }
function state(next: string) {
  act(() => {
    lifecycle.state = next;
    lifecycle.listeners.forEach(listener => listener());
  });
}
const value = (id = 'minute') => Number(host.querySelector(`[data-id="${id}"]`)?.textContent);
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  lifecycle.state = 'active';
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  expect(vi.getTimerCount()).toBe(0);
  expect(lifecycle.listeners.size).toBe(0);
  vi.useRealTimers();
});

it('shares one minute tick, pauses in background and refreshes immediately on return', () => {
  act(() => root.render(<><Minute /><Minute id="second-minute" /></>));
  expect(value()).toBe(100_000);
  expect(vi.getTimerCount()).toBe(1);
  state('background');
  expect(vi.getTimerCount()).toBe(0);
  act(() => vi.advanceTimersByTime(125_000));
  expect(value()).toBe(100_000);
  state('active');
  expect(value()).toBe(225_000);
  expect(value('second-minute')).toBe(225_000);
  expect(vi.getTimerCount()).toBe(1);
});

it('releases hidden surfaces and catches up when their clock is enabled again', () => {
  const render = (visible: boolean, enabled = true) => act(() => root.render(
    <AnimationVisibilityProvider visible={visible}><Seconds enabled={enabled} /></AnimationVisibilityProvider>,
  ));
  render(true);
  render(false);
  expect(vi.getTimerCount()).toBe(0);
  expect(lifecycle.listeners.size).toBe(0);
  act(() => vi.advanceTimersByTime(12_500));
  render(true, false);
  expect(vi.getTimerCount()).toBe(0);
  render(true);
  expect(value('seconds')).toBe(112_500);
  act(() => vi.advanceTimersByTime(1000));
  expect(value('seconds')).toBe(113_500);
});

it('does not tick when mounted inactive and keeps time with reduced motion after activation', () => {
  lifecycle.state = 'inactive';
  act(() => root.render(<Seconds />));
  expect(vi.getTimerCount()).toBe(0);
  vi.setSystemTime(300_000);
  state('active');
  expect(value('seconds')).toBe(300_000);
  act(() => vi.advanceTimersByTime(1000));
  expect(value('seconds')).toBe(301_000);
});

it('retains a shared timer until its last reader leaves and reseeds a later mount', () => {
  act(() => root.render(<><Minute /><Minute id="second-minute" /></>));
  act(() => root.render(<Minute />));
  expect(vi.getTimerCount()).toBe(1);
  act(() => root.render(null));
  expect(vi.getTimerCount()).toBe(0);
  expect(lifecycle.listeners.size).toBe(0);
  vi.setSystemTime(500_000);
  act(() => root.render(<Minute />));
  expect(value()).toBe(500_000);
  expect(vi.getTimerCount()).toBe(1);
});
