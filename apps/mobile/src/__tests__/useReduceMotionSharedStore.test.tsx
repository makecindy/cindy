// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { getCachedReduceMotionEnabled, useReduceMotionEnabled } from '@/hooks/useReduceMotion';

type Answer = { resolve: (enabled: boolean) => void };
type ChangeHandler = (enabled: boolean) => void;

const native = vi.hoisted(() => {
  const answers: Answer[] = [];
  const handlers: ChangeHandler[] = [];
  return {
    answers,
    handlers,
    isReduceMotionEnabled: vi.fn(() => new Promise<boolean>((resolve) => {
      answers.push({ resolve });
    })),
    addEventListener: vi.fn((_event: string, handler: ChangeHandler) => {
      handlers.push(handler);
      return { remove: vi.fn() };
    }),
  };
});

vi.mock('react-native', () => ({
  AccessibilityInfo: {
    isReduceMotionEnabled: native.isReduceMotionEnabled,
    addEventListener: native.addEventListener,
  },
}));

async function answer(enabled: boolean) {
  await act(async () => {
    for (const item of native.answers) item.resolve(enabled);
  });
}

async function change(enabled: boolean) {
  await act(async () => {
    native.handlers[0](enabled);
  });
}

function mountThreeTogether() {
  return renderHook(() => [useReduceMotionEnabled(), useReduceMotionEnabled(), useReduceMotionEnabled()]);
}

function mountThree() {
  return [renderHook(() => useReduceMotionEnabled()), renderHook(() => useReduceMotionEnabled()), renderHook(() => useReduceMotionEnabled())];
}

afterEach(async () => {
  cleanup();
  await answer(false);
});

it('stays null until the platform answers and then hands every instance the same value', async () => {
  const renders: Array<Array<boolean | null>> = [];
  const { result } = renderHook(() => {
    const values = [useReduceMotionEnabled(), useReduceMotionEnabled(), useReduceMotionEnabled()];
    renders.push([...values]);
    return values;
  });
  expect(result.current).toEqual([null, null, null]);
  expect(getCachedReduceMotionEnabled()).toBeNull();
  await answer(false);
  expect(result.current).toEqual([false, false, false]);
  expect(getCachedReduceMotionEnabled()).toBe(false);
  expect(renders.every((values) => values.every((value) => value === values[0]))).toBe(true);
});

it('queries the native module once for the whole process instead of once per mounted instance', () => {
  const before = native.isReduceMotionEnabled.mock.calls.length;
  mountThree();
  expect(native.isReduceMotionEnabled).toHaveBeenCalledTimes(1);
  expect(native.isReduceMotionEnabled.mock.calls.length - before).toBe(0);
});

it('keeps a single reduceMotionChanged listener for the whole process instead of one per mounted instance', () => {
  const before = native.addEventListener.mock.calls.length;
  mountThree();
  expect(native.addEventListener).toHaveBeenCalledTimes(1);
  expect(native.addEventListener.mock.calls.length - before).toBe(0);
  expect(native.addEventListener.mock.calls[0][0]).toBe('reduceMotionChanged');
  expect(native.addEventListener.mock.results[0].value.remove).not.toHaveBeenCalled();
});

it('applies the change event from that single listener to every mounted instance in the same render', async () => {
  const known = getCachedReduceMotionEnabled();
  const { result } = mountThreeTogether();
  expect(result.current).toEqual([known, known, known]);
  await change(!known);
  expect(result.current).toEqual([!known, !known, !known]);
  expect(getCachedReduceMotionEnabled()).toBe(!known);
});

it('keeps following change events while nothing is mounted and serves the latest value on the next first render', async () => {
  const first = renderHook(() => useReduceMotionEnabled());
  const known = getCachedReduceMotionEnabled();
  expect(first.result.current).toBe(known);
  first.unmount();
  await change(!known);
  expect(getCachedReduceMotionEnabled()).toBe(!known);
  expect(renderHook(() => useReduceMotionEnabled()).result.current).toBe(!known);
});

it('does not query or re-register when an instance re-renders', () => {
  const known = getCachedReduceMotionEnabled();
  const { result, rerender } = renderHook(({ tick }) => ({ tick, reduced: useReduceMotionEnabled() }), { initialProps: { tick: 0 } });
  const queries = native.isReduceMotionEnabled.mock.calls.length;
  const registrations = native.addEventListener.mock.calls.length;
  rerender({ tick: 1 });
  rerender({ tick: 2 });
  expect(result.current).toEqual({ tick: 2, reduced: known });
  expect(native.isReduceMotionEnabled.mock.calls.length - queries).toBe(0);
  expect(native.addEventListener.mock.calls.length - registrations).toBe(0);
});
