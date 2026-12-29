// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import {
  acknowledgeRemoteSessionActivity,
  applyRemoteSessionActivity,
  clearRemoteSessionActivity,
  getRemoteSessionActivity,
  removeRemoteSessionActivityForDevice,
  useRemoteSessionActivity,
  useRemoteSessionActivityRevision,
} from '@/features/device-link/remoteSessionActivityStore';

afterEach(() => {
  cleanup();
  clearRemoteSessionActivity();
});

it('keeps streaming details live without rendering phase consumers until a transition', () => {
  const task = { sessionId: 'task', phase: 'running' };
  applyRemoteSessionActivity('A', task);
  let renders = 0;
  const phases = renderHook(() => {
    renders++;
    return useRemoteSessionActivityRevision('phase');
  });
  const full = renderHook(() => useRemoteSessionActivityRevision());
  const row = renderHook(() => useRemoteSessionActivity('task', 'A'));
  const before = renders;
  const revision = full.result.current;
  for (let i = 0; i < 10; i++) {
    act(() => applyRemoteSessionActivity('A', { ...task, compactDetail: String(i) }));
    expect(row.result.current?.compactDetail).toBe(String(i));
  }
  expect(full.result.current).toBe(revision + 10);
  expect(renders).toBe(before);
  const prior = phases.result.current;
  act(() => applyRemoteSessionActivity('A', { ...task, phase: 'needs-interaction', attention: true }));
  expect(phases.result.current).toBeGreaterThan(prior);
  expect(row.result.current?.phase).toBe('needs-interaction');
  const waiting = phases.result.current;
  act(() => applyRemoteSessionActivity('B', task));
  expect(phases.result.current).toBeGreaterThan(waiting);
  expect(row.result.current?.phase).toBe('needs-interaction');
  const both = phases.result.current;
  act(() => removeRemoteSessionActivityForDevice('B'));
  expect(phases.result.current).toBeGreaterThan(both);
  expect(getRemoteSessionActivity('task', 'B')).toBeUndefined();
});

it('publishes unread completion, optimistic dismissal, rollback and clear to phase consumers', () => {
  const { result } = renderHook(() => {
    useRemoteSessionActivityRevision('phase');
    return getRemoteSessionActivity('a', 'host')?.phase;
  });
  act(() => applyRemoteSessionActivity('host', { sessionId: 'a', phase: 'completed', attention: true }));
  expect(result.current).toBe('completed');
  let settle: ReturnType<typeof acknowledgeRemoteSessionActivity>;
  act(() => { settle = acknowledgeRemoteSessionActivity('a', 'host', 'explicit'); });
  expect(result.current).toBeUndefined();
  act(() => settle?.(false));
  expect(result.current).toBe('completed');
  act(() => clearRemoteSessionActivity());
  expect(result.current).toBeUndefined();
});
