// @vitest-environment jsdom
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useContentRecoveryDiagnostics } from './useContentRecoveryDiagnostics';

const native = vi.hoisted(() => ({
  focused: true,
  currentState: 'active',
  listeners: new Set<(state: string) => void>(),
  log: vi.fn(),
  health: vi.fn(),
}));
vi.mock('react-native', () => ({ AppState: {
  get currentState() { return native.currentState; },
  addEventListener: (_: string, listener: (state: string) => void) => {
    native.listeners.add(listener);
    return { remove: () => native.listeners.delete(listener) };
  },
} }));
vi.mock('expo-router', () => ({
  useFocusEffect: (callback: () => () => void) => {
    useEffect(() => native.focused ? callback() : undefined, [callback, native.focused]);
  },
}));
vi.mock('./structuredDiagnosticEvents', () => ({ recordMobileHealth: native.health }));
vi.mock('./mobileDebugLog', () => ({ mobileDebugLog: native.log }));

let now = 0;
let root: Root;
let container: HTMLDivElement;
type Stage = Parameters<typeof useContentRecoveryDiagnostics>[2];
let track: Parameters<typeof useContentRecoveryDiagnostics>[3];
function Harness({ state, identity, stage }: { state: 'syncing' | 'recovered'; identity: string; stage: Stage }) {
  useContentRecoveryDiagnostics(state, identity, stage, track);
  return null;
}
function render(state: 'syncing' | 'recovered', identity = 'a', stage: Stage = 'content') {
  act(() => root.render(<Harness state={state} identity={identity} stage={stage} />));
}
function wait(ms: number) {
  now += ms;
  vi.advanceTimersByTime(ms);
}
function lifecycle(state: string) {
  act(() => {
    native.currentState = state;
    for (const listener of native.listeners) listener(state);
  });
}
function last() { return native.log.mock.calls.at(-1)?.[3]; }
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  now = 0;
  track = undefined;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  native.focused = true;
  native.currentState = 'active';
  native.log.mockClear();
  native.health.mockClear();
  native.listeners.clear();
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  expect(native.listeners.size).toBe(0);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('excludes inactive/background time, including repeated lifecycle events', () => {
  render('syncing');
  now = 1000;
  lifecycle('inactive');
  now = 1200;
  lifecycle('background');
  now = 601000;
  lifecycle('active');
  now = 602000;
  lifecycle('active');
  now = 603000;
  render('recovered');
  expect(last()).toEqual({ state: 'recovered', elapsedMs: 3000, foregroundElapsedMs: 3000, wallElapsedMs: 603000 });
});

it('excludes time on another page and starts a fresh measurement for the next recovery', () => {
  render('syncing');
  now = 1000;
  native.focused = false;
  render('syncing');
  expect(native.listeners.size).toBe(0);
  now = 10000;
  native.focused = true;
  render('syncing');
  now = 12000;
  render('recovered');
  expect(last().elapsedMs).toBe(3000);
  render('syncing');
  now = 12500;
  render('recovered');
  expect(last().elapsedMs).toBe(500);
});

it('does not attribute another task or an initially cached page to a completed recovery', () => {
  render('recovered');
  expect(native.log).not.toHaveBeenCalled();
  render('syncing');
  now = 10000;
  render('syncing', 'b');
  now = 11000;
  render('recovered', 'b');
  expect(last().elapsedMs).toBe(1000);
  expect(JSON.stringify(native.log.mock.calls)).not.toContain('identity');
});

it('records zero visible wait when recovery begins and ends entirely in the background', () => {
  lifecycle('background');
  render('syncing');
  now = 10000;
  render('recovered');
  expect(last()).toEqual({ state: 'recovered', elapsedMs: 0, foregroundElapsedMs: 0, wallElapsedMs: 10000 });
});

it('reports once while still waiting after ten seconds on screen, excluding background time', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  render('syncing');
  now = 3000;
  lifecycle('background');
  now = 103000;
  vi.advanceTimersByTime(103000);
  expect(native.health).not.toHaveBeenCalled();
  lifecycle('active');
  now += 7000;
  vi.advanceTimersByTime(7000);
  expect(native.health).toHaveBeenCalledExactlyOnceWith({
    code: 'MOBILE_RECOVERY_SLOW', action: 'content', durationMs: 10000, connectMs: 0, subscribeMs: 0, contentMs: 10000,
  });
  render('recovered');
  expect(native.health).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('splits the same ten seconds by stage without restarting the wait', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  render('syncing', 'a', 'connect');
  wait(4000);
  render('syncing', 'a', 'subscribe');
  wait(1000);
  lifecycle('background');
  wait(60000);
  lifecycle('active');
  wait(1000);
  render('syncing', 'a', 'content');
  wait(3000);
  render('syncing', 'a', 'settle');
  wait(999);
  expect(native.health).not.toHaveBeenCalled();
  wait(1);
  expect(native.health).toHaveBeenCalledExactlyOnceWith({
    code: 'MOBILE_RECOVERY_SLOW', action: 'settle', durationMs: 10000, connectMs: 4000, subscribeMs: 2000, contentMs: 3000,
  });
  render('syncing', 'a', 'connect');
  wait(60000);
  expect(native.health).toHaveBeenCalledTimes(1);
});

it('measures the stages again for another task and stays silent when recovery finishes in time', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  render('syncing', 'a', 'connect');
  wait(9000);
  render('syncing', 'b', 'subscribe');
  wait(9999);
  render('recovered', 'b', 'settle');
  wait(60000);
  expect(native.health).not.toHaveBeenCalled();
  render('syncing', 'b', 'content');
  wait(10000);
  expect(native.health).toHaveBeenCalledExactlyOnceWith({
    code: 'MOBILE_RECOVERY_SLOW', action: 'content', durationMs: 10000, connectMs: 0, subscribeMs: 0, contentMs: 10000,
  });
});

it('reads the subscription once, when the wait turns slow, from the point where this wait started', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const read = vi.fn(() => ({ phase: 'handed_off' as const, retryCount: 2 }));
  track = vi.fn(() => read);
  render('syncing', 'a', 'connect');
  wait(4000);
  render('syncing', 'a', 'subscribe');
  wait(5999);
  expect(track).toHaveBeenCalledTimes(1);
  expect(read).not.toHaveBeenCalled();
  wait(1);
  expect(native.health).toHaveBeenCalledExactlyOnceWith({
    code: 'MOBILE_RECOVERY_SLOW', action: 'subscribe', durationMs: 10000, connectMs: 4000, subscribeMs: 6000, contentMs: 0,
    phase: 'handed_off', retryCount: 2,
  });
  wait(20000);
  expect(track).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(1);
});

it.each([
  ['the wait is past the subscription', 'content', { phase: 'handed_off', retryCount: 1 }],
  ['everything was just confirmed', 'subscribe', null],
] as const)('leaves the subscription out when %s', (_name, stage, value) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  track = () => () => value;
  render('syncing', 'a', stage);
  wait(10000);
  expect(native.health).toHaveBeenCalledTimes(1);
  expect(native.health.mock.calls[0]![0]).not.toHaveProperty('phase');
  expect(native.health.mock.calls[0]![0]).not.toHaveProperty('retryCount');
});
