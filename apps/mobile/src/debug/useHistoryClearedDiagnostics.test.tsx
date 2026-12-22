// @vitest-environment jsdom
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useHistoryClearedDiagnostics } from './useHistoryClearedDiagnostics';

const native = vi.hoisted(() => ({
  focused: true,
  currentState: 'active',
  listeners: new Set<(state: string) => void>(),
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

type History = Parameters<typeof useHistoryClearedDiagnostics>[0];
const current = { ready: true, stale: false, error: null };
const task: History = { identity: 'a', itemCount: 12, clearedAtMs: 100, resets: 1, snapshot: current };
let root: Root;

function Harness({ history }: { history: History }) {
  useHistoryClearedDiagnostics(history);
  return null;
}
function show(history: Partial<History> = {}) {
  act(() => root.render(<Harness history={{ ...task, ...history }} />));
}
function lifecycle(state: string) {
  act(() => {
    native.currentState = state;
    for (const listener of native.listeners) listener(state);
  });
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  native.focused = true;
  native.currentState = 'active';
  native.health.mockClear();
  root = createRoot(document.createElement('div'));
});
afterEach(() => {
  act(() => root.unmount());
  expect(native.listeners.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

it('reports a visible list once after it has stayed empty for three seconds', () => {
  show({ itemCount: 5 });
  show();
  show({ itemCount: 0, snapshot: { ...current, stale: true } });
  vi.advanceTimersByTime(2_999);
  expect(native.health).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(native.health).toHaveBeenCalledExactlyOnceWith({
    code: 'MOBILE_HISTORY_CLEARED', action: 'stale', previousItemCount: 12, durationMs: 3_000,
  });
  show({ itemCount: 0 });
  vi.advanceTimersByTime(60_000);
  expect(native.health).toHaveBeenCalledTimes(1);
  show();
  show({ itemCount: 0 });
  vi.advanceTimersByTime(3_000);
  expect(native.health).toHaveBeenCalledTimes(2);
});

it.each([
  ['empty', current],
  ['loading', { ready: false, error: null }],
  ['failed', { ready: false, error: new Error('timed out') }],
  ['unavailable', { ready: false, error: new Error('[UNSUPPORTED_CAPABILITY] private words') }],
])('names why the list is empty when the timer fires: %s', (action, snapshot) => {
  show();
  show({ itemCount: 0, snapshot: { ready: true, stale: true, error: null } });
  show({ itemCount: 0, snapshot });
  vi.advanceTimersByTime(3_000);
  expect(native.health).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action }));
});

it('ignores a list that was never filled or that fills again in time', () => {
  show({ itemCount: 0 });
  vi.advanceTimersByTime(60_000);
  show();
  show({ itemCount: 0 });
  vi.advanceTimersByTime(2_999);
  show();
  vi.advanceTimersByTime(60_000);
  expect(native.health).not.toHaveBeenCalled();
});

it.each([
  ['cleared the task', { clearedAtMs: 200 }],
  ['deleted or rewound messages', { resets: 2 }],
])('ignores a list the user emptied: %s', (_label, change) => {
  show();
  show({ ...change, itemCount: 0 });
  vi.advanceTimersByTime(60_000);
  expect(native.health).not.toHaveBeenCalled();
});

it('recognises a clear whose timestamp arrives before or after the list empties', () => {
  show();
  show({ clearedAtMs: 200 });
  show({ clearedAtMs: 200, itemCount: 0 });
  vi.advanceTimersByTime(3_000);
  show({ clearedAtMs: 200 });
  show({ clearedAtMs: 200, itemCount: 0 });
  vi.advanceTimersByTime(1_000);
  show({ clearedAtMs: 300, itemCount: 0 });
  vi.advanceTimersByTime(60_000);
  expect(native.health).not.toHaveBeenCalled();
});

it('keeps watching after a reset that left messages on screen', () => {
  show();
  show({ resets: 2 });
  show({ resets: 2, itemCount: 0 });
  vi.advanceTimersByTime(3_000);
  expect(native.health).toHaveBeenCalledTimes(1);
});

it('starts over when the task or account changes, or the app leaves the foreground', () => {
  show();
  show({ itemCount: 0 });
  vi.advanceTimersByTime(2_000);
  show({ identity: 'b', itemCount: 0 });
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(60_000);

  show({ identity: 'b' });
  show({ identity: 'b', itemCount: 0 });
  vi.advanceTimersByTime(2_000);
  lifecycle('background');
  expect(vi.getTimerCount()).toBe(0);
  lifecycle('active');
  vi.advanceTimersByTime(60_000);
  expect(native.health).not.toHaveBeenCalled();
});

it('drops a pending confirmation when the page closes', () => {
  show();
  show({ itemCount: 0 });
  act(() => root.unmount());
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(60_000);
  expect(native.health).not.toHaveBeenCalled();
});

it('reports a list that vanished under another page only after it is visible again', () => {
  show();
  native.focused = false;
  show();
  show({ itemCount: 0 });
  vi.advanceTimersByTime(60_000);
  expect(native.health).not.toHaveBeenCalled();
  native.focused = true;
  show({ itemCount: 0 });
  vi.advanceTimersByTime(2_999);
  expect(native.health).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(native.health).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ previousItemCount: 12, durationMs: 3_000 }));
});
