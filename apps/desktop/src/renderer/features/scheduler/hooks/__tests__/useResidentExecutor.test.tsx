// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Schedule } from '@cindy/maker-scheduler';

import {
  remoteResidentStatus,
  useRemoteResidentExecutor,
  useResidentExecutor,
  useResidentStates,
} from '../useResidentExecutor';

const viewVisibility = vi.hoisted(() => ({ shown: true }));

vi.mock('@/hooks/useWindowVisible', () => ({
  useWindowShown: () => viewVisibility.shown,
}));

function stubResidentStatus() {
  const residentStatus = vi.fn(async (id: string) => ({
    state: id === 'a' ? 'running' : 'starting',
    startedAt: 1_000,
    restartCount: 0,
    memoryMb: null,
    lastError: null,
    pid: 7,
  }));
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    maker: { schedule: { residentStatus } },
  };
  return residentStatus;
}

afterEach(() => {
  viewVisibility.shown = true;
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('useResidentExecutor', () => {
  it('ignores a status reply for the schedule that was previously selected', async () => {
    const residentStatus = stubResidentStatus();
    let finish!: (status: Awaited<ReturnType<typeof residentStatus>>) => void;
    residentStatus.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { result, rerender } = renderHook(({ id }) => useResidentExecutor(id, true, true), {
      initialProps: { id: 'a' },
    });
    rerender({ id: 'b' });
    await waitFor(() => expect(result.current.status?.state).toBe('starting'));
    await act(async () => finish({ state: 'running', startedAt: 1_000, restartCount: 0, memoryMb: null, lastError: null, pid: 7 }));
    expect(result.current.status?.state).toBe('starting');
  });

  it('does not read the executor while the window is hidden, and catches up when shown', async () => {
    viewVisibility.shown = false;
    const residentStatus = stubResidentStatus();
    const { result, rerender } = renderHook(() =>
      useResidentExecutor('a', true, true),
    );
    expect(residentStatus).not.toHaveBeenCalled();
    expect(result.current.status).toBeNull();

    viewVisibility.shown = true;
    rerender();
    await waitFor(() => expect(result.current.status?.state).toBe('running'));
    expect(residentStatus).toHaveBeenCalledTimes(1);
  });
});

describe('useResidentStates', () => {
  it('keeps polling stable while callers pass a fresh array every render', async () => {
    const residentStatus = stubResidentStatus();
    const schedules = [
      { id: 'a', lifecycle: 'resident' as const, status: 'active' },
      { id: 'b', lifecycle: 'resident' as const, status: 'active' },
    ];
    const { result, rerender } = renderHook(() =>
      useResidentStates(schedules.map((schedule) => ({ ...schedule }))),
    );

    await waitFor(() => expect(result.current.get('a')).toBe('running'));
    const callsAfterMount = residentStatus.mock.calls.length;
    expect(callsAfterMount).toBe(2);

    rerender();
    rerender();
    await waitFor(() => expect(result.current.get('b')).toBe('starting'));
    expect(residentStatus.mock.calls.length).toBeLessThanOrEqual(callsAfterMount + 2);
  });

  it('stops reading executor states while the window is hidden', async () => {
    viewVisibility.shown = false;
    const residentStatus = stubResidentStatus();
    const schedules = [{ id: 'a', lifecycle: 'resident' as const, status: 'active' }];
    const { result, rerender } = renderHook(() => useResidentStates(schedules));
    expect(residentStatus).not.toHaveBeenCalled();
    expect(result.current.size).toBe(0);

    viewVisibility.shown = true;
    rerender();
    await waitFor(() => expect(result.current.get('a')).toBe('running'));
    expect(residentStatus).toHaveBeenCalledTimes(1);
  });
});

describe('remoteResidentStatus', () => {
  it('projects the remote executor snapshot without local-only fields', () => {
    const schedule = {
      id: 'remote',
      residentExecutor: { state: 'ended', startedAt: 1_000, restartCount: 2 },
    } as unknown as Schedule;
    expect(remoteResidentStatus(schedule)).toEqual({
      state: 'ended',
      startedAt: 1_000,
      restartCount: 2,
      memoryMb: null,
      lastError: null,
      pid: null,
    });
  });

  it('returns null when the host did not project an executor', () => {
    expect(remoteResidentStatus({ id: 'local' } as Schedule)).toBeNull();
  });
});

describe('useRemoteResidentExecutor', () => {
  it('reads the runner state from the remote device instead of the cached schedule', async () => {
    const invoke = vi.fn(async () => ({
      id: 'remote',
      lifecycle: 'resident',
      residentExecutor: { state: 'stopped', startedAt: 2_000, restartCount: 1 },
    }));
    (window as unknown as { electronAPI: unknown }).electronAPI = { deviceLink: { invoke } };
    const { result } = renderHook(() => useRemoteResidentExecutor('studio', 'remote', false));
    expect(result.current.live).toBe(false);
    await waitFor(() => expect(result.current.live).toBe(true));
    expect(result.current.status?.state).toBe('stopped');
    expect(invoke).toHaveBeenCalledWith('studio', 'maker:schedule:get', ['remote']);
  });

  it('does not read a remote executor while the window is hidden', async () => {
    viewVisibility.shown = false;
    const invoke = vi.fn(async () => ({
      id: 'remote',
      residentExecutor: { state: 'running', startedAt: 2_000, restartCount: 0 },
    }));
    (window as unknown as { electronAPI: unknown }).electronAPI = { deviceLink: { invoke } };
    const { result, rerender } = renderHook(() => useRemoteResidentExecutor('studio', 'remote', true));
    expect(invoke).not.toHaveBeenCalled();
    expect(result.current.live).toBe(false);

    viewVisibility.shown = true;
    rerender();
    await waitFor(() => expect(result.current.status?.state).toBe('running'));
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('does not carry a previous device snapshot into the next one', async () => {
    const invoke = vi.fn(async (deviceId: string) => ({
      id: 'remote',
      residentExecutor: { state: deviceId === 'a' ? 'running' : 'ended' },
    }));
    (window as unknown as { electronAPI: unknown }).electronAPI = { deviceLink: { invoke } };
    const { result, rerender } = renderHook(
      ({ deviceId }: { deviceId: string }) => useRemoteResidentExecutor(deviceId, 'remote', false),
      { initialProps: { deviceId: 'a' } },
    );
    await waitFor(() => expect(result.current.status?.state).toBe('running'));

    rerender({ deviceId: 'b' });
    expect(result.current.live).toBe(false);
    await waitFor(() => expect(result.current.status?.state).toBe('ended'));
  });

  it('applies a slow remote read instead of discarding it when the next poll is due', async () => {
    vi.useFakeTimers();
    let resolveGet: ((value: unknown) => void) | undefined;
    const invoke = vi.fn(() => new Promise<unknown>((resolve) => {
      resolveGet = resolve;
    }));
    (window as unknown as { electronAPI: unknown }).electronAPI = { deviceLink: { invoke } };
    try {
      const { result } = renderHook(() => useRemoteResidentExecutor('studio', 'remote', true));
      expect(invoke).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(invoke).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveGet?.({ id: 'remote', residentExecutor: { state: 'running', startedAt: 3_000, restartCount: 2 } });
        await Promise.resolve();
      });
      expect(result.current.status?.state).toBe('running');
      expect(result.current.status?.startedAt).toBe(3_000);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(invoke).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
