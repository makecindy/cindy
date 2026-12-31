// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { getCachedReduceMotionEnabled, useReduceMotionEnabled } from '@/hooks/useReduceMotion';

type Answer = { reject: (reason: unknown) => void };
type ChangeHandler = (enabled: boolean) => void;

const native = vi.hoisted(() => {
  const answers: Answer[] = [];
  const handlers: ChangeHandler[] = [];
  return {
    answers,
    handlers,
    isReduceMotionEnabled: vi.fn(() => new Promise<boolean>((_resolve, reject) => {
      answers.push({ reject });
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

afterEach(cleanup);

it('falls back to false in every mounted instance and the cached getter when the native query rejects', async () => {
  const { result } = renderHook(() => [useReduceMotionEnabled(), useReduceMotionEnabled(), useReduceMotionEnabled()]);
  expect(result.current).toEqual([null, null, null]);
  await act(async () => {
    for (const item of native.answers) item.reject(new Error('accessibility bridge unavailable'));
  });
  expect(result.current).toEqual([false, false, false]);
  expect(getCachedReduceMotionEnabled()).toBe(false);
  await act(async () => {
    for (const handler of native.handlers) handler(true);
  });
  expect(result.current).toEqual([true, true, true]);
});
