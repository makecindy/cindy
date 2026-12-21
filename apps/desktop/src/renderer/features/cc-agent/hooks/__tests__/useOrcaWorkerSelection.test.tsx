// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { ToastOptions } from '@/lib/toast';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ORCA_WORKER_PROJECT_REJECTION_MESSAGES } from '../../../../../shared/orca-worker-project';

import type { WorkerInfo } from '../useWorkers';
import {
  __resetWorkerAttentionStoreForTest,
  hasWorkerAttention,
  markWorkerAttention,
} from '../../lib/workerAttentionStore';

const mocks = vi.hoisted(() => ({
  workers: [] as WorkerInfo[],
  device: 'X',
  writes: vi.fn(),
  listeners: new Set<() => void>(),
  refresh: vi.fn(),
  createWorker: vi.fn<(input: Record<string, unknown>) => Promise<void>>(async () => undefined),
  switchFocus: vi.fn<() => Promise<void>>(async () => undefined),
  idleWorker: vi.fn(async () => ({ ok: true as const, workerId: 'worker-b' })),
  toastError: vi.fn<(message: string, options?: ToastOptions) => string>(),
  toastDismiss: vi.fn(),
  getCapabilities: vi.fn(),
}));

vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: () => mocks.device,
  remoteProjectsStore: { subscribe(fn: () => void) { mocks.listeners.add(fn); return () => mocks.listeners.delete(fn); } },
}));

vi.mock('../useWorkers', () => ({
  useWorkers: () => ({
    workers: mocks.workers,
    focusedWorker: mocks.workers.find((worker) => worker.focused) ?? mocks.workers[0] ?? null,
    activeWorkerCount: mocks.workers.length,
    softLimit: 5,
    hardLimit: 8,
    refresh: mocks.refresh,
  }),
}));

vi.mock('@/lib/makerTransport', () => ({
  agentCapabilitiesForDevice: (...args: unknown[]) => mocks.getCapabilities(...args),
  orcaWorkflowsForDevice: () => ({ createWorker: mocks.createWorker }),
  orcaWorkflowsFor: () => ({
    updateWorker: mocks.writes.bind(null, mocks.device),
    createWorker: mocks.createWorker,
    switchFocus: mocks.switchFocus,
    idleWorker: mocks.idleWorker,
    archiveWorker: vi.fn(async () => undefined),
  }),
}));

vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/lib/toast', () => ({
  toast: {
    error: mocks.toastError,
    dismiss: mocks.toastDismiss,
  },
}));

import { useOrcaWorkerSelection as useOrcaWorkerSelectionImpl } from '../useOrcaWorkerSelection';

type TestSelectionOptions = Parameters<typeof useOrcaWorkerSelectionImpl>[0];

function useOrcaWorkerSelection(
  options: Omit<TestSelectionOptions, 'viewVisible'> & { viewVisible?: boolean },
) {
  return useOrcaWorkerSelectionImpl({
    ...options,
    viewVisible: options.viewVisible ?? true,
  });
}

function makeWorker(
  workerId: string,
  sessionId: string,
  focused = false,
  status: WorkerInfo['status'] = 'idle',
): WorkerInfo {
  return {
    workerId,
    sessionId,
    role: workerId,
    agent: 'codex',
    model: 'gpt-5.4',
    effort: null,
    label: null,
    status,
    focused,
    idleSince: null,
  };
}

function wrapper({ children }: { children: ReactNode }) {
  return <MemoryRouter initialEntries={['/cc-agent/lead-1']}>{children}</MemoryRouter>;
}

describe('useOrcaWorkerSelection', () => {
  beforeEach(() => {
    mocks.workers = [
      makeWorker('worker-a', 'session-a', true),
      makeWorker('worker-b', 'session-b'),
    ];
    mocks.refresh.mockClear();
    mocks.refresh.mockResolvedValue({
      leadSessionId: 'lead-1',
      requestId: 1,
      status: 'applied',
      workers: mocks.workers,
    });
    mocks.switchFocus.mockClear();
    mocks.idleWorker.mockClear();
    mocks.idleWorker.mockResolvedValue({ ok: true, workerId: 'worker-b' });
    mocks.toastError.mockReset().mockReturnValue('focus-error');
    mocks.toastDismiss.mockClear();
    mocks.getCapabilities.mockReset().mockResolvedValue({ supportsOrcaWorkerProject: true, supportsOrcaWorkerModelGroup: true });
    __resetWorkerAttentionStoreForTest();
    mocks.createWorker.mockReset().mockResolvedValue(undefined);
  });

  it('selects immediately and ignores repeated clicks until the focus request settles', async () => {
    const rpc = Promise.withResolvers<void>();
    mocks.switchFocus.mockReturnValueOnce(rpc.promise);
    const { result, rerender } = renderHook(() => useOrcaWorkerSelection({ leadSessionId: 'lead-1' }), { wrapper });
    expect(result.current.selectedWorkerId).toBe('worker-a');
    act(() => result.current.handleSwitchFocus('worker-a'));
    expect(mocks.switchFocus).not.toHaveBeenCalled();
    act(() => result.current.handleSwitchFocus('worker-b'));
    expect(result.current.workerSessionId).toBe('session-b');
    expect(result.current.focusSync?.status).toBe('pending');
    act(() => result.current.handleSwitchFocus('worker-b'));
    expect(mocks.switchFocus).toHaveBeenCalledTimes(1);
    await act(async () => {
      mocks.workers = [makeWorker('worker-a', 'session-a'), makeWorker('worker-b', 'session-b', true)];
      rerender();
      rpc.resolve();
    });
    expect(result.current.selectedWorkerId).toBe('worker-b');
    expect(result.current.focusSync).toBeNull();
  });

  it('keeps a failed selection across an old projection and retries from the toast or capsule', async () => {
    mocks.switchFocus.mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] internal details'));
    mocks.switchFocus.mockRejectedValueOnce(new Error('still unavailable'));
    mocks.toastError.mockReturnValueOnce('first-focus-error').mockReturnValueOnce('second-focus-error');
    const { result, rerender } = renderHook(() => useOrcaWorkerSelection({ leadSessionId: 'lead-1' }), { wrapper });
    await act(async () => result.current.handleSwitchFocus('worker-b'));
    expect(result.current.focusSync).toMatchObject({ workerId: 'worker-b', status: 'failed' });
    expect(result.current.selectedWorkerId).toBe('worker-b');
    expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith('orca.rolePill.focusSyncFailed', {
      action: { label: 'commonUi.retry', onClick: expect.any(Function) },
      onClose: expect.any(Function),
    });
    mocks.workers = mocks.workers.map(worker => ({ ...worker }));
    rerender();
    expect(result.current.selectedWorkerId).toBe('worker-b');
    expect(mocks.toastError).toHaveBeenCalledTimes(1);
    const { onClose, action } = mocks.toastError.mock.calls[0]![1]!;
    const retry = action!.onClick;
    await act(async () => { retry(); retry(); });
    expect(mocks.switchFocus).toHaveBeenCalledTimes(2);
    expect(mocks.toastError).toHaveBeenCalledTimes(2);
    expect(mocks.toastDismiss).toHaveBeenCalledExactlyOnceWith('first-focus-error');
    expect(mocks.toastDismiss.mock.invocationCallOrder[0]).toBeLessThan(mocks.toastError.mock.invocationCallOrder[1]);
    onClose!();
    await act(async () => {
      result.current.handleSwitchFocus('worker-b');
      mocks.workers = [makeWorker('worker-a', 'session-a'), makeWorker('worker-b', 'session-b', true)];
      rerender();
    });
    expect(result.current.focusSync).toBeNull();
    expect(result.current.selectedWorkerId).toBe('worker-b');
    expect(mocks.switchFocus).toHaveBeenCalledTimes(3);
    expect(mocks.toastDismiss.mock.calls).toEqual([['first-focus-error'], ['second-focus-error']]);
    act(() => retry());
    expect(mocks.switchFocus).toHaveBeenCalledTimes(3);
  });

  it('replaces the previous error when switching to another Worker and dismisses it on unmount', async () => {
    mocks.workers.push(makeWorker('worker-c', 'session-c'));
    mocks.switchFocus.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('still offline'));
    mocks.toastError.mockReturnValueOnce('worker-b-error').mockReturnValueOnce('worker-c-error');
    const { result, unmount } = renderHook(() => useOrcaWorkerSelection({ leadSessionId: 'lead-1' }), { wrapper });
    await act(async () => result.current.handleSwitchFocus('worker-b'));
    await act(async () => result.current.handleSwitchFocus('worker-c'));
    expect(result.current.focusSync).toEqual({ workerId: 'worker-c', status: 'failed' });
    expect(mocks.toastDismiss).toHaveBeenCalledExactlyOnceWith('worker-b-error');
    expect(mocks.toastDismiss.mock.invocationCallOrder[0]).toBeLessThan(mocks.toastError.mock.invocationCallOrder[1]);
    unmount();
    expect(mocks.toastDismiss.mock.calls).toEqual([['worker-b-error'], ['worker-c-error']]);
  });

  it('uses the latest view visibility when retrying from an existing toast', async () => {
    mocks.workers = [makeWorker('worker-a', 'session-a', true), makeWorker('worker-b', 'session-b', false, 'done')];
    mocks.switchFocus.mockRejectedValueOnce(new Error('offline'));
    const { result, rerender } = renderHook(
      ({ viewVisible }) => useOrcaWorkerSelection({ leadSessionId: 'lead-1', viewVisible }),
      { wrapper, initialProps: { viewVisible: true } },
    );
    await act(async () => result.current.handleSwitchFocus('worker-b'));
    expect(result.current.focusSync?.status).toBe('failed');
    rerender({ viewVisible: false });
    await act(async () => mocks.toastError.mock.calls[0]![1]!.action!.onClick());
    expect(mocks.switchFocus).toHaveBeenCalledTimes(2);
    expect(mocks.refresh).toHaveBeenCalledOnce();
    expect(mocks.idleWorker).not.toHaveBeenCalled();
  });

  it('requests focus when clicking a Worker selected by a focus hint', async () => {
    const rpc = Promise.withResolvers<void>();
    mocks.switchFocus.mockReturnValueOnce(rpc.promise);
    const initialProps: { focusWorkerSessionId: string | null } = { focusWorkerSessionId: 'session-b' };
    const { result, rerender } = renderHook(
      ({ focusWorkerSessionId }) => useOrcaWorkerSelection({
        leadSessionId: 'lead-1', focusWorkerSessionId, focusWorkerHintRevision: 1,
      }),
      { wrapper, initialProps },
    );
    expect(result.current.selectedWorkerId).toBe('worker-b');
    rerender({ focusWorkerSessionId: null });
    act(() => result.current.handleSwitchFocus('worker-b'));
    expect(mocks.switchFocus).toHaveBeenCalledExactlyOnceWith({ leadSessionId: 'lead-1', workerIdOrLabel: 'worker-b' });
    expect(result.current.selectedWorkerId).toBe('worker-b');
    expect(result.current.focusSync?.status).toBe('pending');
    await act(async () => {
      mocks.workers = [makeWorker('worker-a', 'session-a'), makeWorker('worker-b', 'session-b', true)];
      rerender({ focusWorkerSessionId: null });
      rpc.resolve();
    });
    expect(result.current.focusSync).toBeNull();
  });

  it('keeps the selected Worker if focus succeeds but projection refresh fails', async () => {
    mocks.refresh.mockResolvedValueOnce({ status: 'failed', workers: mocks.workers });
    const { result, rerender } = renderHook(() => useOrcaWorkerSelection({ leadSessionId: 'lead-1' }), { wrapper });
    await act(async () => result.current.handleSwitchFocus('worker-b'));
    expect(mocks.switchFocus).toHaveBeenCalledOnce();
    expect(result.current.selectedWorkerId).toBe('worker-b');
    expect(result.current.focusSync).toEqual({ workerId: 'worker-b', status: 'failed' });
    expect(mocks.toastError).toHaveBeenCalledOnce();
    mocks.workers = [makeWorker('worker-a', 'session-a'), makeWorker('worker-b', 'session-b', true)];
    rerender();
    expect(result.current.selectedWorkerId).toBe('worker-b');
    expect(result.current.focusSync).toBeNull();
    expect(mocks.toastDismiss).toHaveBeenCalledExactlyOnceWith('focus-error');
  });

  it('ignores a pending failure and its attention side effects after the account changes', async () => {
    const rpc = Promise.withResolvers<void>();
    mocks.switchFocus.mockReturnValueOnce(rpc.promise);
    mocks.workers = [makeWorker('worker-a', 'session-a', true), makeWorker('worker-b', 'session-b', false, 'done')];
    markWorkerAttention('worker-b');
    const { result } = renderHook(() => useOrcaWorkerSelection({ leadSessionId: 'lead-1' }), { wrapper });
    act(() => result.current.handleSwitchFocus('worker-b'));
    expect(result.current.focusSync?.status).toBe('pending');
    expect(mocks.idleWorker).not.toHaveBeenCalled();
    act(() => setDataOwnerGeneration('next-account'));
    expect(result.current.focusSync).toBeNull();
    expect(result.current.selectedWorkerId).toBe('worker-a');
    await act(async () => rpc.reject(new Error('old account')));
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.idleWorker).not.toHaveBeenCalled();
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(hasWorkerAttention('worker-b')).toBe(true);
  });

  it.each(['remote focus', 'archive', 'Lead', 'device', 'account'])('clears failed optimistic selection after %s changes', async (change) => {
    mocks.switchFocus.mockRejectedValueOnce(new Error('offline'));
    const { result, rerender } = renderHook(
      ({ leadSessionId, deviceId }) => useOrcaWorkerSelection({ leadSessionId, deviceId }),
      { wrapper, initialProps: { leadSessionId: 'lead-1', deviceId: 'device-a' } },
    );
    await act(async () => result.current.handleSwitchFocus('worker-b'));
    expect(result.current.focusSync?.status).toBe('failed');
    if (change === 'remote focus') {
      mocks.workers = [makeWorker('worker-a', 'session-a'), makeWorker('worker-b', 'session-b'), makeWorker('worker-c', 'session-c', true)];
    }
    if (change === 'archive') mocks.workers = mocks.workers.slice(0, 1);
    if (change === 'account') act(() => setDataOwnerGeneration('another-account'));
    rerender({
      leadSessionId: change === 'Lead' ? 'lead-2' : 'lead-1',
      deviceId: change === 'device' ? 'device-b' : 'device-a',
    });
    expect(result.current.focusSync).toBeNull();
    expect(result.current.selectedWorkerId).toBe(change === 'remote focus' ? 'worker-c' : 'worker-a');
    expect(mocks.toastError).toHaveBeenCalledTimes(1);
    expect(mocks.toastDismiss).toHaveBeenCalledExactlyOnceWith('focus-error');
  });

  it.each(['route', 'roundtrip', 'account'])('pins the edited member across a %s change', async mode => {
    mocks.device = 'X';
    mocks.writes.mockClear();
    setDataOwnerGeneration('A', 1);
    const { result, unmount } = renderHook(() => useOrcaWorkerSelection({ leadSessionId: 'lead-1' }), { wrapper });
    act(() => result.current.handleOpenEditWorker('worker-a'));
    const move = (device: string) => { mocks.device = device; for (const f of mocks.listeners) f(); };
    act(() => {
      if (mode === 'account') {
        setDataOwnerGeneration('B', 2);
        setDataOwnerGeneration('A', 3);
      } else {
        move('Y');
        if (mode === 'roundtrip') move('X');
      }
    });
    for (let i = 0; i < 2; i++) await act(async () => {
      expect(await result.current.handleUpdateWorker({ label: 'edited' })).toBe(false);
    });
    expect(mocks.writes).not.toHaveBeenCalled();
    act(() => result.current.handleOpenEditWorker('worker-a'));
    await act(async () => {
      expect(await result.current.handleUpdateWorker({ label: 'edited' })).toBe(true);
    });
    expect(mocks.writes.mock.calls).toEqual([[mocks.device, { leadSessionId: 'lead-1', workerId: 'worker-a', label: 'edited' }]]);
    unmount();
    expect(mocks.listeners.size).toBe(0);
  });

  it('acknowledges a done worker after switching focus and clears attention after success', async () => {
    mocks.workers = [
      makeWorker('worker-a', 'session-a', true),
      makeWorker('worker-b', 'session-b', false, 'done'),
    ];
    markWorkerAttention('worker-b');
    const { result } = renderHook(
      () => useOrcaWorkerSelection({ leadSessionId: 'lead-1' }),
      { wrapper },
    );

    act(() => result.current.handleSwitchFocus('worker-b'));

    await waitFor(() => {
      expect(mocks.idleWorker).toHaveBeenCalledWith('lead-1', 'worker-b', 'done');
    });
    expect(hasWorkerAttention('worker-b')).toBe(false);
    expect(mocks.refresh).toHaveBeenCalled();
  });

  it('does not acknowledge or clear a done worker selected while its conversation is not visible', async () => {
    mocks.workers = [
      makeWorker('worker-a', 'session-a', true),
      makeWorker('worker-b', 'session-b', false, 'done'),
    ];
    markWorkerAttention('worker-b');
    const { result } = renderHook(
      () => useOrcaWorkerSelection({ leadSessionId: 'lead-1', viewVisible: false }),
      { wrapper },
    );

    act(() => result.current.handleSwitchFocus('worker-b'));

    await waitFor(() => expect(mocks.refresh).toHaveBeenCalled());
    expect(mocks.switchFocus).toHaveBeenCalledWith({
      leadSessionId: 'lead-1',
      workerIdOrLabel: 'worker-b',
    });
    expect(mocks.idleWorker).not.toHaveBeenCalled();
    expect(hasWorkerAttention('worker-b')).toBe(true);
  });

  it('silently keeps done attention and refreshes when acknowledgement loses a state race', async () => {
    mocks.workers = [
      makeWorker('worker-a', 'session-a', true),
      makeWorker('worker-b', 'session-b', false, 'done'),
    ];
    mocks.idleWorker.mockRejectedValueOnce(
      new Error('[WORKER_STATE_CHANGED] worker worker-b has a dispatch in progress'),
    );
    markWorkerAttention('worker-b');
    const { result } = renderHook(
      () => useOrcaWorkerSelection({ leadSessionId: 'lead-1' }),
      { wrapper },
    );

    act(() => result.current.handleSwitchFocus('worker-b'));

    await waitFor(() => {
      expect(mocks.idleWorker).toHaveBeenCalledWith('lead-1', 'worker-b', 'done');
    });
    expect(hasWorkerAttention('worker-b')).toBe(true);
    expect(mocks.refresh).toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('silently keeps done attention when the remote target lacks automatic-ack support', async () => {
    mocks.workers = [
      makeWorker('worker-a', 'session-a', true),
      makeWorker('worker-b', 'session-b', false, 'done'),
    ];
    mocks.idleWorker.mockRejectedValueOnce(
      new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] automatic done acknowledgement is unsupported'),
    );
    markWorkerAttention('worker-b');
    const { result } = renderHook(
      () => useOrcaWorkerSelection({ leadSessionId: 'lead-1' }),
      { wrapper },
    );

    act(() => result.current.handleSwitchFocus('worker-b'));

    await waitFor(() => {
      expect(mocks.idleWorker).toHaveBeenCalledWith('lead-1', 'worker-b', 'done');
    });
    expect(hasWorkerAttention('worker-b')).toBe(true);
    expect(mocks.refresh).toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('refreshes after switch focus even when done acknowledgement fails unexpectedly', async () => {
    mocks.workers = [
      makeWorker('worker-a', 'session-a', true),
      makeWorker('worker-b', 'session-b', false, 'done'),
    ];
    mocks.idleWorker.mockRejectedValueOnce(new Error('idle store unavailable'));
    markWorkerAttention('worker-b');
    const { result } = renderHook(
      () => useOrcaWorkerSelection({ leadSessionId: 'lead-1' }),
      { wrapper },
    );

    act(() => result.current.handleSwitchFocus('worker-b'));

    await waitFor(() => expect(mocks.refresh).toHaveBeenCalled());
    expect(hasWorkerAttention('worker-b')).toBe(true);
    expect(mocks.toastError).toHaveBeenCalledWith('idle store unavailable');
  });

  it('does not idle a running worker when switching focus', async () => {
    mocks.workers = [
      makeWorker('worker-a', 'session-a', true),
      makeWorker('worker-b', 'session-b', false, 'running'),
    ];
    const { result } = renderHook(
      () => useOrcaWorkerSelection({ leadSessionId: 'lead-1' }),
      { wrapper },
    );

    act(() => result.current.handleSwitchFocus('worker-b'));

    await waitFor(() => expect(mocks.refresh).toHaveBeenCalled());
    expect(mocks.idleWorker).not.toHaveBeenCalled();
  });

  it('does not issue duplicate done acknowledgements while the first one is pending', async () => {
    mocks.workers = [
      makeWorker('worker-a', 'session-a', true),
      makeWorker('worker-b', 'session-b', false, 'done'),
    ];
    let resolveIdle!: (value: { ok: true; workerId: string }) => void;
    mocks.idleWorker.mockReturnValueOnce(
      new Promise<{ ok: true; workerId: string }>((resolve) => {
        resolveIdle = resolve;
      }),
    );
    const { result } = renderHook(
      () => useOrcaWorkerSelection({ leadSessionId: 'lead-1' }),
      { wrapper },
    );

    act(() => {
      result.current.handleSwitchFocus('worker-b');
      result.current.handleSwitchFocus('worker-b');
    });

    await waitFor(() => expect(mocks.idleWorker).toHaveBeenCalledTimes(1));
    await act(async () => resolveIdle({ ok: true, workerId: 'worker-b' }));
  });

  it('acknowledges a done worker revealed by a focus hint', async () => {
    mocks.workers = [
      makeWorker('worker-a', 'session-a', true),
      makeWorker('worker-b', 'session-b', false, 'done'),
    ];
    markWorkerAttention('worker-b');

    renderHook(
      () =>
        useOrcaWorkerSelection({
          leadSessionId: 'lead-1',
          focusWorkerSessionId: 'session-b',
          focusWorkerHintRevision: 1,
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(mocks.idleWorker).toHaveBeenCalledWith('lead-1', 'worker-b', 'done');
    });
    expect(hasWorkerAttention('worker-b')).toBe(false);
    expect(mocks.switchFocus).not.toHaveBeenCalled();
  });

  it('waits to acknowledge the selected done worker until the worker view is visible', async () => {
    mocks.workers = [makeWorker('worker-a', 'session-a', true, 'done')];
    markWorkerAttention('worker-a');

    const { rerender } = renderHook(
      ({ viewVisible }) =>
        useOrcaWorkerSelection({
          leadSessionId: 'lead-1',
          viewVisible,
        }),
      { initialProps: { viewVisible: false }, wrapper },
    );

    expect(mocks.idleWorker).not.toHaveBeenCalled();
    expect(hasWorkerAttention('worker-a')).toBe(true);

    rerender({ viewVisible: true });

    await waitFor(() => {
      expect(mocks.idleWorker).toHaveBeenCalledWith('lead-1', 'worker-a', 'done');
    });
    expect(hasWorkerAttention('worker-a')).toBe(false);
  });

  it('acknowledges a visible selected done worker without a reveal hint', async () => {
    mocks.workers = [makeWorker('worker-a', 'session-a', true, 'done')];
    markWorkerAttention('worker-a');

    renderHook(
      () => useOrcaWorkerSelection({ leadSessionId: 'lead-1', viewVisible: true }),
      { wrapper },
    );

    await waitFor(() => {
      expect(mocks.idleWorker).toHaveBeenCalledWith('lead-1', 'worker-a', 'done');
    });
    expect(hasWorkerAttention('worker-a')).toBe(false);
  });

  it('pins an explicit focusWorkerSessionId ahead of the current focused worker until the user switches', async () => {
    const consumed = vi.fn();
    const { result, rerender } = renderHook(
      ({ focusWorkerSessionId, focusWorkerHintRevision }) =>
        useOrcaWorkerSelection({
          leadSessionId: 'lead-1',
          focusWorkerSessionId,
          focusWorkerHintRevision,
          onFocusWorkerSessionIdConsumed: consumed,
        }),
      {
        initialProps: {
          focusWorkerSessionId: 'session-b' as string | null,
          focusWorkerHintRevision: 1,
        },
        wrapper,
      },
    );

    expect(result.current.workerSessionId).toBe('session-b');

    await waitFor(() => {
      expect(consumed).toHaveBeenCalledTimes(1);
    });

    rerender({ focusWorkerSessionId: null, focusWorkerHintRevision: 1 });

    expect(result.current.workerSessionId).toBe('session-b');

    act(() => {
      result.current.handleSwitchFocus('worker-a');
    });

    expect(result.current.workerSessionId).toBe('session-a');
    expect(mocks.switchFocus).not.toHaveBeenCalled();
  });

  it('finishes a successful remote create without waiting for the Worker list refresh', async () => {
    let rejectRefresh!: (reason: Error) => void;
    mocks.refresh.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectRefresh = reject; }));
    const { result } = renderHook(() => useOrcaWorkerSelection({ leadSessionId: 'lead-1', deviceId: 'host-b' }), { wrapper });
    act(() => result.current.setCreateOpen(true));
    let completed = false;
    await act(async () => {
      void result.current.handleCreateWorker({
        role: 'tester', agent: 'codex', model: 'gpt-5.4', providerId: null, initialTask: '',
        executionDeviceId: 'host-c', workingDir: '/remote/project',
      }).then(() => { completed = true; });
    });
    expect(mocks.createWorker).toHaveBeenCalledOnce();
    expect(mocks.refresh).toHaveBeenCalledOnce();
    expect(result.current.createOpen).toBe(false);
    expect(completed).toBe(true);
    await act(async () => rejectRefresh(new Error('refresh timed out')));
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(result.current.createOpen).toBe(false);
  });

  it('advances to the next label when an archived worker owns the generated label', async () => {
    mocks.workers = [];
    mocks.createWorker
      .mockRejectedValueOnce(new Error('[DUPLICATE_LABEL] label already used'))
      .mockResolvedValueOnce(undefined);
    const { result } = renderHook(
      () => useOrcaWorkerSelection({ leadSessionId: 'lead-1' }),
      { wrapper },
    );

    await act(async () => {
      await result.current.handleCreateWorker({
        role: 'tester',
        agent: 'codex',
        model: 'gpt-5.4',
        providerId: null,
        initialTask: '',
      });
    });

    expect(mocks.createWorker.mock.calls.map(([input]) => input.label)).toEqual([
      'tester',
      'tester-2',
    ]);
  });

  it.each([
    { fields: {}, expectedReads: 0 },
    { fields: { executionDeviceId: 'other', workingDir: '/other' }, expectedReads: 0 },
    { fields: { workingDir: '/project', projectPath: '/project', worktree: { sourceBranch: 'feature' }, modelGroup: 'group' }, expectedReads: 1 },
    { fields: { worktree: { sourceBranch: 'main' } }, expectedReads: 1 },
  ])('preflights only explicit remote project fields and combines the model group check: $expectedReads', async ({ fields, expectedReads }) => {
    const { result } = renderHook(() => useOrcaWorkerSelection({ leadSessionId: 'lead-1', deviceId: 'host-b' }), { wrapper });
    await act(async () => {
      await result.current.handleCreateWorker({ role: 'tester', agent: 'codex', model: 'gpt-5.4', providerId: null, initialTask: '', ...fields });
    });
    expect(mocks.getCapabilities).toHaveBeenCalledTimes(expectedReads);
    if (expectedReads) expect(mocks.getCapabilities).toHaveBeenCalledWith('host-b', 'claude-code');
    expect(mocks.createWorker).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(fields));
  });
  it.each([undefined, false, 'true', 'failure', true])('preflights the new dialogue capability before remote Worker creation: %s', async capability => {
    if (capability === 'failure') mocks.getCapabilities.mockRejectedValue(new Error('offline'));
    else mocks.getCapabilities.mockResolvedValue({ supportsOrcaWorkerProject: true, supportsOrcaWorkerDialogue: capability });
    const { result } = renderHook(() => useOrcaWorkerSelection({ leadSessionId: 'lead-1', deviceId: 'host-b' }), { wrapper });
    await act(async () => {
      await result.current.handleCreateWorker({ role: 'tester', agent: 'codex', model: 'gpt-5.4', providerId: null, initialTask: '', workerDialogue: true });
    });
    expect(mocks.getCapabilities).toHaveBeenCalledExactlyOnceWith('host-b', 'claude-code');
    if (capability === true) {
      expect(mocks.createWorker).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workerDialogue: true }));
      expect(mocks.createWorker.mock.calls[0]![0]).not.toHaveProperty('workingDir');
      expect(mocks.createWorker.mock.calls[0]![0]).not.toHaveProperty('worktree');
    } else {
      expect(mocks.createWorker).not.toHaveBeenCalled();
      expect(mocks.toastError).toHaveBeenCalledWith('orca.workerProject.remoteUnsupported');
    }
  });

  it.each([undefined, false, 'true', 'failure'])('refuses a selected remote project if current capability is unavailable: %s', async capability => {
    if (capability === 'failure') mocks.getCapabilities.mockRejectedValue(new Error('offline'));
    else mocks.getCapabilities.mockResolvedValue({ supportsOrcaWorkerProject: capability });
    const { result } = renderHook(() => useOrcaWorkerSelection({ leadSessionId: 'lead-1', deviceId: 'host-b' }), { wrapper });
    await act(async () => {
      await result.current.handleCreateWorker({ role: 'tester', agent: 'codex', model: 'gpt-5.4', providerId: null, initialTask: '', workingDir: '/project' });
    });
    expect(mocks.getCapabilities).toHaveBeenCalledExactlyOnceWith('host-b', 'claude-code');
    expect(mocks.createWorker).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith('orca.workerProject.remoteUnsupported');
  });

  it.each([
    { message: ORCA_WORKER_PROJECT_REJECTION_MESSAGES.workingDirUnavailable, fields: { workingDir: '/project' } },
    { message: ORCA_WORKER_PROJECT_REJECTION_MESSAGES.sourceBranchMissing, fields: { worktree: { sourceBranch: 'main' } } },
  ])('passes the original project rejection to the open picker: $message', async ({ message, fields }) => {
    const error = new Error(`[INVALID_PARAMS] ${message}`);
    mocks.createWorker.mockRejectedValueOnce(error);
    const { result } = renderHook(() => useOrcaWorkerSelection({ leadSessionId: 'lead-1', deviceId: 'host-b' }), { wrapper });
    await act(async () => {
      await expect(result.current.handleCreateWorker({ role: 'tester', agent: 'codex', model: 'gpt-5.4', providerId: null, initialTask: '', ...fields })).rejects.toBe(error);
    });
    expect(mocks.createWorker).toHaveBeenCalledOnce();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });
  it.each([{}, { workingDir: '/project' }])('retains the original model error for INVALID_PARAMS with project fields %j', async fields => {
    mocks.createWorker.mockRejectedValueOnce(new Error('[INVALID_PARAMS] model "gpt-5.4" not available for codex. valid: gpt-5.5'));
    const { result } = renderHook(() => useOrcaWorkerSelection({ leadSessionId: 'lead-1', deviceId: 'host-b' }), { wrapper });
    await act(async () => {
      await result.current.handleCreateWorker({ role: 'tester', agent: 'codex', model: 'gpt-5.4', providerId: null, initialTask: '', ...fields });
    });
    expect(mocks.createWorker).toHaveBeenCalledOnce();
    expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith('newChat.collaboration.errors.INVALID_PARAMS_REMOTE');
  });
  it('does not create a suffixed worker while the same label is still being created', async () => {
    mocks.workers = [];
    mocks.createWorker.mockRejectedValueOnce(
      new Error('[WORKER_CREATION_IN_PROGRESS] label is currently being created'),
    );
    const { result } = renderHook(
      () => useOrcaWorkerSelection({ leadSessionId: 'lead-1' }),
      { wrapper },
    );

    await act(async () => {
      await result.current.handleCreateWorker({
        role: 'tester',
        agent: 'codex',
        model: 'gpt-5.4',
        providerId: null,
        initialTask: 'run once',
      });
    });

    expect(mocks.createWorker).toHaveBeenCalledTimes(1);
    expect(mocks.createWorker).toHaveBeenCalledWith(expect.objectContaining({ label: 'tester' }));
  });

  it('keeps a missing focusWorkerSessionId pending until the worker list refreshes', async () => {
    mocks.workers = [makeWorker('worker-a', 'session-a', true)];
    let resolveRefresh!: (value: unknown) => void;
    mocks.refresh.mockReset().mockReturnValue(
      new Promise((resolve) => {
        resolveRefresh = resolve;
      }),
    );
    const consumed = vi.fn();
    const { result, rerender } = renderHook(
      ({ focusWorkerSessionId, focusWorkerHintRevision }) =>
        useOrcaWorkerSelection({
          leadSessionId: 'lead-1',
          focusWorkerSessionId,
          focusWorkerHintRevision,
          onFocusWorkerSessionIdConsumed: consumed,
        }),
      {
        initialProps: {
          focusWorkerSessionId: 'session-b' as string | null,
          focusWorkerHintRevision: 1,
        },
        wrapper,
      },
    );

    expect(result.current.workerSessionId).toBeNull();

    await waitFor(() => {
      expect(consumed).toHaveBeenCalledTimes(1);
    });
    expect(mocks.refresh).toHaveBeenCalledTimes(1);

    rerender({ focusWorkerSessionId: null, focusWorkerHintRevision: 1 });
    expect(result.current.workerSessionId).toBeNull();

    mocks.workers = [makeWorker('worker-a', 'session-a', true)];
    rerender({ focusWorkerSessionId: null, focusWorkerHintRevision: 1 });

    expect(result.current.workerSessionId).toBeNull();

    await act(async () => {
      resolveRefresh({
        leadSessionId: 'lead-1',
        requestId: 2,
        status: 'applied',
        workers: mocks.workers,
      });
    });

    expect(result.current.workerSessionId).toBe('session-a');

    mocks.workers = [
      makeWorker('worker-a', 'session-a', true),
      makeWorker('worker-b', 'session-b'),
    ];
    rerender({ focusWorkerSessionId: null, focusWorkerHintRevision: 1 });
    expect(result.current.workerSessionId).toBe('session-a');
  });

  it('distinguishes consumed clear from a newer external null clear', async () => {
    const consumed = vi.fn();
    const { result, rerender } = renderHook(
      ({ focusWorkerSessionId, focusWorkerHintRevision }) =>
        useOrcaWorkerSelection({
          leadSessionId: 'lead-1',
          focusWorkerSessionId,
          focusWorkerHintRevision,
          onFocusWorkerSessionIdConsumed: consumed,
        }),
      {
        initialProps: {
          focusWorkerSessionId: 'session-b' as string | null,
          focusWorkerHintRevision: 4,
        },
        wrapper,
      },
    );

    expect(result.current.workerSessionId).toBe('session-b');
    rerender({ focusWorkerSessionId: null, focusWorkerHintRevision: 4 });
    expect(result.current.workerSessionId).toBe('session-b');

    rerender({ focusWorkerSessionId: null, focusWorkerHintRevision: 5 });
    expect(result.current.workerSessionId).toBe('session-a');
  });

  it('keeps the explicit target pending until it appears in a refreshed worker list', async () => {
    mocks.workers = [makeWorker('worker-a', 'session-a', true)];
    let resolveRefresh!: (value: unknown) => void;
    mocks.refresh.mockReset().mockReturnValue(
      new Promise((resolve) => {
        resolveRefresh = resolve;
      }),
    );
    const { result, rerender } = renderHook(
      ({ revision }) =>
        useOrcaWorkerSelection({
          leadSessionId: 'lead-1',
          focusWorkerSessionId: 'session-b',
          focusWorkerHintRevision: revision,
        }),
      { initialProps: { revision: 1 }, wrapper },
    );
    expect(result.current.workerSessionId).toBeNull();

    mocks.workers = [
      makeWorker('worker-a', 'session-a', true),
      makeWorker('worker-b', 'session-b'),
    ];
    rerender({ revision: 1 });
    expect(result.current.workerSessionId).toBe('session-b');

    await act(async () => {
      resolveRefresh({
        leadSessionId: 'lead-1',
        requestId: 2,
        status: 'applied',
        workers: mocks.workers,
      });
    });
    expect(result.current.workerSessionId).toBe('session-b');
  });

  it('invalidates a deferred hint refresh when the user switches workers', async () => {
    mocks.workers = [makeWorker('worker-a', 'session-a', true)];
    let resolveRefresh!: (value: unknown) => void;
    mocks.refresh.mockReset().mockReturnValue(
      new Promise((resolve) => {
        resolveRefresh = resolve;
      }),
    );
    const consumed = vi.fn();
    const cleared = vi.fn();
    const { result, rerender } = renderHook(
      ({ focusWorkerSessionId }) =>
        useOrcaWorkerSelection({
          leadSessionId: 'lead-1',
          focusWorkerSessionId,
          focusWorkerHintRevision: 7,
          onFocusWorkerSessionIdConsumed: consumed,
          onSelectionIntentCleared: cleared,
        }),
      {
        initialProps: { focusWorkerSessionId: 'session-b' as string | null },
        wrapper,
      },
    );
    await waitFor(() => expect(consumed).toHaveBeenCalledWith(7));
    rerender({ focusWorkerSessionId: null });

    act(() => result.current.handleSwitchFocus('worker-a'));
    expect(cleared).toHaveBeenCalledWith(7);
    expect(result.current.workerSessionId).toBe('session-a');

    mocks.workers = [
      makeWorker('worker-a', 'session-a', true),
      makeWorker('worker-b', 'session-b'),
    ];
    rerender({ focusWorkerSessionId: null });
    await act(async () => {
      resolveRefresh({
        leadSessionId: 'lead-1',
        requestId: 2,
        status: 'applied',
        workers: mocks.workers,
      });
    });

    expect(result.current.workerSessionId).toBe('session-a');
  });

  it('invalidates a deferred hint refresh when the Lead changes', async () => {
    mocks.workers = [makeWorker('worker-a', 'session-a', true)];
    let resolveRefresh!: (value: unknown) => void;
    mocks.refresh.mockReset().mockReturnValue(
      new Promise((resolve) => {
        resolveRefresh = resolve;
      }),
    );
    const { result, rerender } = renderHook(
      ({ leadSessionId, focusWorkerSessionId }) =>
        useOrcaWorkerSelection({
          leadSessionId,
          focusWorkerSessionId,
          focusWorkerHintRevision: 1,
        }),
      {
        initialProps: { leadSessionId: 'lead-1', focusWorkerSessionId: 'session-b' },
        wrapper,
      },
    );
    expect(result.current.workerSessionId).toBeNull();

    mocks.workers = [makeWorker('worker-c', 'session-c', true)];
    rerender({ leadSessionId: 'lead-2', focusWorkerSessionId: 'session-c' });
    expect(result.current.workerSessionId).toBe('session-c');

    await act(async () => {
      resolveRefresh({
        leadSessionId: 'lead-1',
        requestId: 2,
        status: 'applied',
        workers: [makeWorker('worker-b', 'session-b', true)],
      });
    });
    expect(result.current.workerSessionId).toBe('session-c');
  });

  it('does not start a pending timeout when the hinted worker is already cached', () => {
    vi.useFakeTimers();
    mocks.refresh.mockReset().mockReturnValue(new Promise(() => undefined));
    const { result, unmount } = renderHook(
      () =>
        useOrcaWorkerSelection({
          leadSessionId: 'lead-1',
          focusWorkerSessionId: 'session-b',
          focusWorkerHintRevision: 1,
        }),
      { wrapper },
    );

    expect(result.current.workerSessionId).toBe('session-b');
    expect(mocks.refresh).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(5000));
    expect(result.current.workerSessionId).toBe('session-b');
    unmount();
    vi.useRealTimers();
  });

  it('cancels the fallback timeout as soon as a pending worker appears', () => {
    vi.useFakeTimers();
    mocks.workers = [makeWorker('worker-a', 'session-a', true)];
    mocks.refresh.mockReset().mockReturnValue(new Promise(() => undefined));
    const { rerender, unmount } = renderHook(
      ({ revision }) =>
        useOrcaWorkerSelection({
          leadSessionId: 'lead-1',
          focusWorkerSessionId: 'session-b',
          focusWorkerHintRevision: revision,
        }),
      { initialProps: { revision: 1 }, wrapper },
    );
    expect(vi.getTimerCount()).toBe(1);

    mocks.workers = [
      makeWorker('worker-a', 'session-a', true),
      makeWorker('worker-b', 'session-b'),
    ];
    rerender({ revision: 1 });
    expect(vi.getTimerCount()).toBe(0);

    unmount();
    vi.useRealTimers();
  });

  it('clears a slow search jump when the user leaves its worker', async () => {
    const cleared = vi.fn();
    const jump = {
      kind: 'conversation-search' as const,
      sessionId: 'session-b',
      messageId: 'message-b',
      messageIdKind: 'clientId' as const,
      messageClientId: 'message-b',
    };
    const { result, rerender } = renderHook(
      ({ focusWorkerSessionId, searchJump }) =>
        useOrcaWorkerSelection({
          leadSessionId: 'lead-1',
          focusWorkerSessionId,
          focusWorkerHintRevision: 3,
          searchJump,
          onSelectionIntentCleared: cleared,
        }),
      {
        initialProps: {
          focusWorkerSessionId: 'session-b' as string | null,
          searchJump: jump as typeof jump | null,
        },
        wrapper,
      },
    );

    expect(result.current.workerSessionId).toBe('session-b');
    rerender({ focusWorkerSessionId: null, searchJump: jump });
    expect(result.current.workerSessionId).toBe('session-b');

    act(() => result.current.handleSwitchFocus('worker-a'));
    expect(cleared).toHaveBeenCalledWith(3);
    rerender({ focusWorkerSessionId: null, searchJump: null });
    expect(result.current.workerSessionId).toBe('session-a');

    act(() => result.current.handleSwitchFocus('worker-b'));
    expect(cleared).toHaveBeenCalledTimes(2);
    mocks.workers = [
      makeWorker('worker-a', 'session-a'),
      makeWorker('worker-b', 'session-b', true),
    ];
    rerender({ focusWorkerSessionId: null, searchJump: null });
    expect(result.current.workerSessionId).toBe('session-b');
  });

  it('falls back after a bounded wait when the latest refresh never settles', () => {
    vi.useFakeTimers();
    mocks.workers = [makeWorker('worker-a', 'session-a', true)];
    mocks.refresh.mockReset().mockReturnValue(new Promise(() => undefined));
    const { result, unmount } = renderHook(
      () =>
        useOrcaWorkerSelection({
          leadSessionId: 'lead-1',
          focusWorkerSessionId: 'session-b',
          focusWorkerHintRevision: 1,
        }),
      { wrapper },
    );
    expect(result.current.workerSessionId).toBeNull();

    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(result.current.workerSessionId).toBe('session-a');
    unmount();
    vi.useRealTimers();
  });
});
