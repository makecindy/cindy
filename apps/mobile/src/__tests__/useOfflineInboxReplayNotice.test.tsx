// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createOfflineCompleteIntent } from '@cindy/maker-shared/offline-inbox-intent';
import { useOfflineInboxReplayNotice } from '@/session/useOfflineInboxReplayNotice';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { title?: string; count?: number }) =>
      [key.split('.').at(-1), options?.title ?? options?.count].join(' '),
  }),
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('merges reconnect notices across devices, deduplicates a task and expires after the last change', () => {
  vi.useFakeTimers();
  const { result } = renderHook(useOfflineInboxReplayNotice);
  const task = createOfflineCompleteIntent('one', 'same', { title: 'Review' });
  const { report } = result.current;
  act(() => report(task, 'new-activity'));
  expect(result.current.message).toBe('offlineCompleteRejectedNewActivity Review');
  act(() => vi.advanceTimersByTime(4000));
  act(() => report({ ...task, deviceId: 'two' }, 'new-activity'));
  expect(result.current.message).toBe('offlineNewActivityCount 2');
  act(() => vi.advanceTimersByTime(3000));
  act(() => report(task, 'new-activity'));
  expect(result.current.message).toBe('offlineNewActivityCount 2');
  act(() => vi.advanceTimersByTime(3000));
  expect(result.current.message).toBeNull();
});

it('keeps a single actionable reason and does not label mixed conflicts as new activity', () => {
  vi.useFakeTimers();
  const { result } = renderHook(useOfflineInboxReplayNotice);
  const task = createOfflineCompleteIntent('one', 'first', { title: 'Changes' });
  act(() => result.current.report(task, 'dirty-worktree'));
  expect(result.current.message).toBe('offlineCompleteRejectedDirty Changes');
  act(() => result.current.report({ ...task, sessionId: 'second' }, 'snooze-failed'));
  expect(result.current.message).toBe('offlineChangesSkipped 2');
});

it('waits to dismiss reconnect notices until the surface is visible', () => {
  vi.useFakeTimers();
  const { result, rerender } = renderHook(
    ({ visible }) => useOfflineInboxReplayNotice(visible),
    { initialProps: { visible: false } },
  );
  const task = createOfflineCompleteIntent('one', 'hidden', { title: 'Review' });
  act(() => result.current.report(task, 'dirty-worktree'));
  act(() => vi.advanceTimersByTime(10000));
  expect(result.current.message).toBe('offlineCompleteRejectedDirty Review');
  rerender({ visible: true });
  act(() => vi.advanceTimersByTime(5999));
  expect(result.current.message).toBe('offlineCompleteRejectedDirty Review');
  act(() => vi.advanceTimersByTime(1));
  expect(result.current.message).toBeNull();
});
