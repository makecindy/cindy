// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyRemoteSessionActivity, clearRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import type { WorkerInfo, WorkersSnapshot } from '../hooks/workerProjectionStore';
import { __resetWorkerAttentionStoreForTest, markWorkerAttention } from '../lib/workerAttentionStore';
import { resolveTeamMemberLiveStatus, useTeamMemberLiveStatus } from '../teamMemberLiveStatus';

const store = vi.hoisted(() => ({
  snapshot: { workers: [], softLimit: 2, hardLimit: 3, workerStatus: 'applied', requestId: 0, updatedAt: 0 } as WorkersSnapshot,
  listeners: new Set<() => void>(),
  queued: new Set<string>(),
  chatListeners: new Set<() => void>(),
}));

vi.mock('../hooks/workerProjectionStore', () => ({
  getWorkerProjectionSnapshot: () => store.snapshot,
  subscribeWorkerProjection: (_lead: string | undefined, listener: () => void) => {
    store.listeners.add(listener);
    return () => store.listeners.delete(listener);
  },
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    hasQueuedInput: (id: string) => store.queued.has(id),
    getRunningSnapshot: () => new Map(),
    subscribeAll: (listener: () => void) => {
      store.chatListeners.add(listener);
      return () => store.chatListeners.delete(listener);
    },
  },
}));

const worker = {
  workerId: 'worker', sessionId: 'worker-session', role: 'developer', agent: 'codex', effort: null, label: null,
  status: 'idle', focused: false, idleSince: null,
} satisfies WorkerInfo;

function publish(workers: WorkerInfo[]) {
  store.snapshot = { ...store.snapshot, workers };
  for (const listener of store.listeners) listener();
}

const resolve = (overrides: Partial<Parameters<typeof resolveTeamMemberLiveStatus>[0]> = {}) => resolveTeamMemberLiveStatus({
  worker, leadSessionId: 'lead', unread: false, queued: false, autoContinue: false, ...overrides,
});

describe('team member live status', () => {
  beforeEach(() => {
    store.snapshot = { ...store.snapshot, workers: [] };
    store.queued.clear();
    clearRemoteSessionActivity();
    __resetWorkerAttentionStoreForTest();
  });
  afterEach(() => {
    cleanup();
    clearRemoteSessionActivity();
  });

  it.each([
    ['idle', {}, { kind: null, running: false }],
    ['running', { worker: { ...worker, status: 'running' as const } }, { kind: 'running', running: true }],
    ['running with an async confirmation', { worker: { ...worker, status: 'running' as const }, taskAttention: 'awaiting' as const }, { kind: 'awaiting', running: true }],
    ['paused on a confirmation', { taskAttention: 'awaiting' as const }, { kind: 'awaiting', running: false }],
    ['queued', { queued: true }, { kind: 'queued', running: false }],
    ['waiting to continue automatically', { autoContinue: true, queued: true }, { kind: 'auto-continue', running: false }],
    ['failed', { worker: { ...worker, status: 'running' as const }, taskAttention: 'error' as const }, { kind: 'error', running: false }],
    ['finished and unread', { worker: { ...worker, status: 'done' as const }, unread: true }, { kind: 'done', running: false }],
  ])('shows %s like the session list', (_case, input, expected) => {
    expect(resolve(input)).toMatchObject(expected);
  });

  it('hides the unread result of the member the Lead is focused on, like the worker tabs', () => {
    expect(resolve({ worker: { ...worker, status: 'done', focused: true }, unread: true })).toMatchObject({ kind: null });
    expect(resolve({ worker: { ...worker, status: 'done', focused: true }, unread: true, taskAttention: 'awaiting' })).toMatchObject({ kind: 'awaiting' });
  });

  it('keeps running ahead of an unread result and stills an unreachable remote member', () => {
    expect(resolve({ worker: { ...worker, status: 'running' }, unread: true })).toMatchObject({ kind: 'running', running: true });
    const remote = { ...worker, status: 'running' as const,
      executionDevice: { deviceId: 'studio', remoteSessionId: 'remote', deviceName: null, reachable: false, workingDir: null } };
    expect(resolve({ worker: remote, queued: true })).toEqual({ status: 'running', running: false, kind: null });
    expect(resolve({ worker: { ...remote, status: 'error' } })).toMatchObject({ kind: 'error' });
  });

  it('reads remote members from their live phase and ignores local-only queues', () => {
    const remote = { ...worker, executionDevice: { deviceId: 'studio', remoteSessionId: 'remote', deviceName: null, reachable: true, workingDir: null } };
    expect(resolve({ worker: remote, remotePhase: 'running', queued: true })).toEqual({ status: 'running', running: true, kind: 'running' });
    expect(resolve({ worker: remote, remotePhase: 'needs-interaction' })).toMatchObject({ kind: 'awaiting', running: false });
    expect(resolve({ worker: remote, queued: true, autoContinue: true })).toMatchObject({ kind: null });
  });

  it('keeps remote awaiting ahead of a stale unread done mark and aligns running with error recovery', () => {
    const remote = { ...worker, status: 'done' as const,
      executionDevice: { deviceId: 'studio', remoteSessionId: 'remote', deviceName: null, reachable: true, workingDir: null } };
    const { result } = renderHook(() => useTeamMemberLiveStatus('lead', 'worker'));
    act(() => {
      publish([remote]);
      markWorkerAttention('worker');
    });
    expect(result.current).toEqual({ status: 'done', running: false, kind: 'done' });
    act(() => applyRemoteSessionActivity('studio', { sessionId: 'remote', phase: 'needs-interaction', attention: true }));
    expect(result.current).toEqual({ status: 'done', running: false, kind: 'awaiting' });
    act(() => publish([{ ...remote, status: 'running' }]));
    expect(result.current).toEqual({ status: 'running', running: true, kind: 'awaiting' });
    act(() => {
      publish([{ ...remote, status: 'error' }]);
      applyRemoteSessionActivity('studio', { sessionId: 'remote', phase: 'running', attention: false });
    });
    expect(result.current).toEqual({ status: 'running', running: true, kind: 'running' });
    act(() => publish([{ ...remote, status: 'error',
      executionDevice: { ...remote.executionDevice, reachable: false } }]));
    expect(result.current).toEqual({ status: 'error', running: false, kind: 'error' });
    act(() => publish([{ ...remote, status: 'idle',
      executionDevice: { ...remote.executionDevice, reachable: false } }]));
    expect(result.current).toEqual({ status: 'idle', running: false, kind: 'done' });
  });

  it('follows the projection, unread marks and queued input as they change', () => {
    const { result } = renderHook(() => useTeamMemberLiveStatus('lead', 'worker'));
    expect(result.current).toBeNull();
    act(() => publish([worker]));
    expect(result.current).toEqual({ status: 'idle', running: false, kind: null });
    act(() => {
      store.queued.add('worker-session');
      for (const listener of store.chatListeners) listener();
    });
    expect(result.current?.kind).toBe('queued');
    act(() => publish([{ ...worker, status: 'running' }]));
    expect(result.current).toEqual({ status: 'running', running: true, kind: 'running' });
    act(() => {
      publish([{ ...worker, status: 'done' }]);
      markWorkerAttention('worker');
    });
    expect(result.current).toEqual({ status: 'done', running: false, kind: 'done' });
    act(() => publish([]));
    expect(result.current).toBeNull();
  });
});
