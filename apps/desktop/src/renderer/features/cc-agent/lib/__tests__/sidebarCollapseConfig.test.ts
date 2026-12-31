// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  DEFAULT_PROJECT_SESSION_COLLAPSE_LIMIT,
  setProjectSessionCollapseLimit,
  useProjectSessionCollapseLimit,
} from '../sidebarCollapseConfig';

const warn = vi.hoisted(() => vi.fn());
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn }) }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('keeps the project limit live and rate-limits safe diagnostics when storage fails', () => {
  const { result } = renderHook(useProjectSessionCollapseLimit);
  const now = vi.spyOn(performance, 'now').mockReturnValue(0);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('private storage details', 'QuotaExceededError');
  });
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
    throw new DOMException('private storage details', 'SecurityError');
  });

  act(() => setProjectSessionCollapseLimit(17));
  expect(result.current).toBe(17);
  act(() => setProjectSessionCollapseLimit(18));
  expect(result.current).toBe(18);
  expect(warn.mock.calls).toEqual([
    ['Failed to persist sidebar project session limit', { operation: 'set', reason: 'storage-quota' }],
  ]);

  now.mockReturnValue(60_000);
  act(() => setProjectSessionCollapseLimit(DEFAULT_PROJECT_SESSION_COLLAPSE_LIMIT));
  expect(result.current).toBe(DEFAULT_PROJECT_SESSION_COLLAPSE_LIMIT);
  expect(warn).toHaveBeenCalledTimes(2);
  expect(warn).toHaveBeenLastCalledWith('Failed to persist sidebar project session limit', {
    operation: 'remove',
    reason: 'storage-denied',
  });
});
