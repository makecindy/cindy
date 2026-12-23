// @vitest-environment jsdom
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { displayedHistory, useHistoryClearedDiagnostics } from './useHistoryClearedDiagnostics';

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
const current = { ready: true, stale: false, error: null, items: [] };
const loading = { ...current, ready: false };
const filled = { ...current, items: Array.from({ length: 12 }) };
const task: History = { identity: 'a', renderedCount: 12, clearedAtMs: 100, resets: 1, snapshot: current };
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
  show({ renderedCount: 5 });
  show();
  show({ renderedCount: 0, snapshot: { ...current, stale: true } });
  vi.advanceTimersByTime(2_999);
  expect(native.health).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(native.health).toHaveBeenCalledExactlyOnceWith({
    code: 'MOBILE_HISTORY_CLEARED', action: 'stale', previousItemCount: 12, durationMs: 3_000,
  });
  show({ renderedCount: 0 });
  vi.advanceTimersByTime(60_000);
  expect(native.health).toHaveBeenCalledTimes(1);
  show();
  show({ renderedCount: 0 });
  vi.advanceTimersByTime(3_000);
  expect(native.health).toHaveBeenCalledTimes(2);
});

it.each([
  ['empty', current],
  ['loading', loading],
  ['failed', { ...loading, error: new Error('timed out') }],
  ['unavailable', { ...loading, error: new Error('[UNSUPPORTED_CAPABILITY] private words') }],
])('names why the list is empty when the timer fires: %s', (action, snapshot) => {
  show();
  show({ renderedCount: 0, snapshot: { ...current, stale: true } });
  show({ renderedCount: 0, snapshot });
  vi.advanceTimersByTime(3_000);
  expect(native.health).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action }));
});

it('ignores a list that was never filled or that fills again in time', () => {
  show({ renderedCount: 0 });
  vi.advanceTimersByTime(60_000);
  show();
  show({ renderedCount: 0 });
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
  show({ ...change, renderedCount: 0 });
  vi.advanceTimersByTime(60_000);
  expect(native.health).not.toHaveBeenCalled();
});

it('recognises a clear whose timestamp arrives before or after the list empties', () => {
  show();
  show({ clearedAtMs: 200 });
  show({ clearedAtMs: 200, renderedCount: 0 });
  vi.advanceTimersByTime(3_000);
  show({ clearedAtMs: 200 });
  show({ clearedAtMs: 200, renderedCount: 0 });
  vi.advanceTimersByTime(1_000);
  show({ clearedAtMs: 300, renderedCount: 0 });
  vi.advanceTimersByTime(60_000);
  expect(native.health).not.toHaveBeenCalled();
});

it('ignores a reset whose old messages stay on screen for a moment', () => {
  show({ snapshot: filled });
  show({ resets: 2, snapshot: loading });
  show({ resets: 2, snapshot: current, renderedCount: 0 });
  vi.advanceTimersByTime(60_000);
  expect(native.health).not.toHaveBeenCalled();
});

it('keeps watching once the content after a reset has arrived', () => {
  show({ snapshot: filled });
  show({ resets: 2, snapshot: loading });
  show({ resets: 2, snapshot: filled });
  show({ resets: 2, renderedCount: 0 });
  vi.advanceTimersByTime(3_000);
  expect(native.health).toHaveBeenCalledTimes(1);
});

it('keeps watching after a reset when the messages come from outside the history window', () => {
  show();
  show({ resets: 2 });
  show({ resets: 2, renderedCount: 0 });
  vi.advanceTimersByTime(1_000);
  show({ resets: 2 });
  vi.advanceTimersByTime(60_000);
  expect(native.health).not.toHaveBeenCalled();
  show({ resets: 2, renderedCount: 0 });
  vi.advanceTimersByTime(3_000);
  expect(native.health).toHaveBeenCalledTimes(1);
});

it('counts the history window first and falls back to the messages kept on screen', () => {
  show({ renderedCount: 3, snapshot: filled });
  show({ renderedCount: 3 });
  vi.advanceTimersByTime(60_000);
  expect(native.health).not.toHaveBeenCalled();
  show({ renderedCount: 0 });
  vi.advanceTimersByTime(3_000);
  expect(native.health).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ previousItemCount: 3 }));
});

it('starts over when the task or account changes, or the app leaves the foreground', () => {
  show();
  show({ renderedCount: 0 });
  vi.advanceTimersByTime(2_000);
  show({ identity: 'b', renderedCount: 0 });
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(60_000);

  show({ identity: 'b' });
  show({ identity: 'b', renderedCount: 0 });
  vi.advanceTimersByTime(2_000);
  lifecycle('background');
  expect(vi.getTimerCount()).toBe(0);
  lifecycle('active');
  vi.advanceTimersByTime(60_000);
  expect(native.health).not.toHaveBeenCalled();
});

it('drops a pending confirmation when the page closes', () => {
  show();
  show({ renderedCount: 0 });
  act(() => root.unmount());
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(60_000);
  expect(native.health).not.toHaveBeenCalled();
});

it('reports a list that vanished under another page only after it is visible again', () => {
  show();
  native.focused = false;
  show();
  show({ renderedCount: 0 });
  vi.advanceTimersByTime(60_000);
  expect(native.health).not.toHaveBeenCalled();
  native.focused = true;
  show({ renderedCount: 0 });
  vi.advanceTimersByTime(2_999);
  expect(native.health).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(native.health).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ previousItemCount: 12, durationMs: 3_000 }));
});

it('watches the detached section shown after jumping to an older question, not the live tail behind it', () => {
  const section = {};
  const unavailable = { ready: false, stale: false, error: new Error('[UNSUPPORTED_CAPABILITY] unavailable'), items: [] };
  const base = { identity: 'a', clearedAtMs: 100, resets: 1, tail: filled };
  const watch = (renderedCount: number, snapshot: typeof filled | typeof unavailable) => show(
    displayedHistory({ ...base, renderedCount, section: { view: section, snapshot } }),
  );
  show(displayedHistory({ ...base, renderedCount: 12, section: null }));
  watch(12, filled);
  watch(0, unavailable);
  vi.advanceTimersByTime(3_000);
  expect(native.health).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: 'unavailable', previousItemCount: 12 }));
});

it('treats opening, switching or leaving a detached section as a new list, not as a disappearance', () => {
  const [one, two] = [{}, {}];
  const base = { identity: 'a', renderedCount: 12, clearedAtMs: 100, resets: 1, tail: filled };
  const section = (view: object, snapshot = filled) => displayedHistory({ ...base, section: { view, snapshot } });
  expect(section(one).identity).toBe(section(one).identity);
  expect(section(one).identity).not.toBe(section(two).identity);
  expect(section(one).identity).not.toBe(displayedHistory({ ...base, section: null }).identity);
  expect(displayedHistory({ ...base, section: { view: one, snapshot: null } })).toMatchObject({ identity: 'a', snapshot: filled });
  show(displayedHistory({ ...base, section: null }));
  show(section(one));
  show(section(two));
  show(displayedHistory({ ...base, section: null }));
  vi.advanceTimersByTime(60_000);
  expect(native.health).not.toHaveBeenCalled();
});

it('stops excusing a disappearance with a clear that has been on screen for longer than the confirmation window', () => {
  show();
  show({ clearedAtMs: 200 });
  vi.advanceTimersByTime(2_000);
  show({ clearedAtMs: 200, renderedCount: 0 });
  vi.advanceTimersByTime(60_000);
  expect(native.health).not.toHaveBeenCalled();

  show({ clearedAtMs: 200 });
  show({ clearedAtMs: 300 });
  vi.advanceTimersByTime(10_000);
  show({ clearedAtMs: 300, renderedCount: 0 });
  vi.advanceTimersByTime(3_000);
  expect(native.health).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ previousItemCount: 12 }));

  show({ clearedAtMs: 300 });
  show({ resets: 2, clearedAtMs: 300 });
  vi.advanceTimersByTime(10_000);
  show({ resets: 3, clearedAtMs: 300, renderedCount: 0 });
  vi.advanceTimersByTime(60_000);
  expect(native.health).toHaveBeenCalledTimes(1);
});

it('keeps excusing a rewind or deletion whose replacement read is slow to come back empty', () => {
  show();
  show({ resets: 2 });
  vi.advanceTimersByTime(10_000);
  show({ resets: 2, renderedCount: 0 });
  vi.advanceTimersByTime(60_000);
  expect(native.health).not.toHaveBeenCalled();
});

it('does not count the time the page was covered by another page against a clear', () => {
  show();
  show({ clearedAtMs: 200 });
  native.focused = false;
  show({ clearedAtMs: 200, renderedCount: 12 });
  vi.advanceTimersByTime(60_000);
  native.focused = true;
  show({ clearedAtMs: 200, renderedCount: 0 });
  vi.advanceTimersByTime(60_000);
  expect(native.health).not.toHaveBeenCalled();
});

it('counts what is drawn, not the cached messages behind a ready window that shows nothing', () => {
  show({ renderedCount: 12, snapshot: filled });
  show({ renderedCount: 0, snapshot: current });
  vi.advanceTimersByTime(3_000);
  expect(native.health).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: 'empty', previousItemCount: 12 }));
});

it('does not charge a clear for the time the list sat empty before another page covered it', () => {
  show();
  show({ clearedAtMs: 200 });
  vi.advanceTimersByTime(2_000);
  show({ clearedAtMs: 200, renderedCount: 0 });
  vi.advanceTimersByTime(2_000);
  native.focused = false;
  show({ clearedAtMs: 200, renderedCount: 0 });
  vi.advanceTimersByTime(60_000);
  native.focused = true;
  show({ clearedAtMs: 200, renderedCount: 0 });
  vi.advanceTimersByTime(60_000);
  expect(native.health).not.toHaveBeenCalled();
});

it('still counts the time a clear stayed on screen while the list was visible, across a covered page', () => {
  show();
  show({ clearedAtMs: 200 });
  vi.advanceTimersByTime(2_000);
  native.focused = false;
  show({ clearedAtMs: 200 });
  vi.advanceTimersByTime(60_000);
  native.focused = true;
  show({ clearedAtMs: 200 });
  vi.advanceTimersByTime(2_000);
  show({ clearedAtMs: 200, renderedCount: 0 });
  vi.advanceTimersByTime(3_000);
  expect(native.health).toHaveBeenCalledTimes(1);
});
