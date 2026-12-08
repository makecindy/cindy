// @vitest-environment jsdom

import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Schedule } from '@cindy/maker-scheduler';

import { remoteResidentStatus, useResidentStates } from '../useResidentExecutor';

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
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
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
