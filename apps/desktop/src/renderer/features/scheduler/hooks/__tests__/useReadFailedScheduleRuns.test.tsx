// @vitest-environment jsdom

import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  remoteProjectsStore,
  useRemoteSessionScheduleInfo,
} from '@/features/device-link/remoteProjectsStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import { useReadFailedScheduleRuns } from '../useReadFailedScheduleRuns';

const { warnSpy } = vi.hoisted(() => ({ warnSpy: vi.fn() }));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn: warnSpy, debug: vi.fn(), info: vi.fn(), error: vi.fn() }),
}));

const EMPTY_RUN_IDS: readonly string[] = [];

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function RemoteFailedRunHarness({
  deviceId = 'remote-device',
  sessionId = 'sched-sess',
  visible = true,
}: {
  deviceId?: string;
  sessionId?: string;
  visible?: boolean;
}) {
  const info = useRemoteSessionScheduleInfo(sessionId, deviceId);
  const unreadFailedRunIds = info?.unreadFailedRunIds ?? EMPTY_RUN_IDS;
  useReadFailedScheduleRuns(unreadFailedRunIds, visible, deviceId, sessionId);
  return <div data-testid="unread">{unreadFailedRunIds.join(',')}</div>;
}

function seedRemoteFailedRuns(
  deviceId: string,
  entries: ReadonlyArray<{ sessionId: string; runIds: string[] }>,
): void {
  remoteProjectsStore.setDeviceSessions(
    deviceId,
    'Mac Studio',
    entries.map(({ sessionId }) => ({ id: sessionId } as never)),
  );
  const handle = remoteProjectsStore.beginDeviceScheduleIndexRead(deviceId);
  handle.commit(new Map(
    entries.map(({ sessionId, runIds }) => [
      sessionId,
      {
        scheduleId: 'sched-1',
        scheduleName: 'Nightly',
        unreadRunIds: runIds,
        hasUnreadRun: runIds.length > 0,
        unreadFailedRunIds: runIds,
        hasUnreadFailedRun: runIds.length > 0,
        latestUnreadFailedRunId: runIds[0],
      },
    ]),
  ));
  handle.release();
}

function seedRemoteFailedRun(deviceId: string, sessionId: string, runIds: string[]): void {
  seedRemoteFailedRuns(deviceId, [{ sessionId, runIds }]);
}

let focused = true;
let visibility: DocumentVisibilityState = 'visible';

beforeEach(() => {
  vi.useFakeTimers();
  focused = true;
  visibility = 'visible';
  warnSpy.mockReset();
  setDataOwnerGeneration('owner-1', 1);
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  unresponsiveDevicesStore.clearAll();
  remoteProjectsStore.resetScheduleRunReadQueueForTests();
  remoteProjectsStore.clear();
  setDataOwnerGeneration(null);
  vi.restoreAllMocks();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('useReadFailedScheduleRuns remote failure loop protection', () => {
  it('stops the DEVICE_UNRESPONSIVE storm at 1 invoke without mirror amplification and queues replay', async () => {
    seedRemoteFailedRun('remote-device', 'sched-sess', ['run-1']);
    let invokeCount = 0;
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      invokeCount += 1;
      if (invokeCount > 15) return undefined;
      throw new Error(
        `[DEVICE_LINK_DEVICE_UNRESPONSIVE] target device remote-device is unresponsive (circuit open) on ${channel}`,
      );
    });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      deviceLink: { invoke },
    };

    render(<RemoteFailedRunHarness />);
    await act(async () => {
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(20_000);
    });

    expect(invoke.mock.calls).toEqual([
      ['remote-device', 'maker:schedule:mark-run-read', ['run-1']],
    ]);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(remoteProjectsStore.getPendingScheduleRunReads('remote-device')).toEqual(['run-1']);
    expect(remoteProjectsStore.getSessionScheduleInfo('sched-sess', 'remote-device')?.unreadFailedRunIds).toEqual([]);
  });

  it.each([
    '[DEVICE_LINK_REMOTE_DISABLED] remote control disabled',
    "[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'maker:schedule:mark-run-read' not allowed",
    '[DEVICE_LINK_ACCESS_REVOKED] access revoked',
    '[INTERNAL] database busy',
  ])('does not tight-loop when optimistic rollback restores unread runs on %s', async (errorMessage) => {
    seedRemoteFailedRun('remote-device', 'sched-sess', ['run-1']);
    let markReadCount = 0;
    const invoke = vi.fn(async (_deviceId: string, channel: string): Promise<unknown> => {
      if (channel === 'maker:schedule:mark-run-read') {
        markReadCount += 1;
        if (markReadCount > 15) return undefined;
      }
      throw new Error(errorMessage);
    });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      deviceLink: { invoke },
    };

    const view = render(<RemoteFailedRunHarness />);
    await act(async () => {
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(20_000);
    });

    expect(markReadCount).toBe(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(remoteProjectsStore.getSessionScheduleInfo('sched-sess', 'remote-device')?.unreadFailedRunIds).toEqual(['run-1']);

    invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:schedule:list') return [];
      if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [] };
      return undefined;
    });
    focused = false;
    fireEvent(window, new Event('blur'));
    focused = true;
    fireEvent(window, new Event('focus'));
    await act(async () => {
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(
      invoke.mock.calls.filter(([, ch]) => ch === 'maker:schedule:mark-run-read'),
    ).toHaveLength(2);
    view.unmount();
  });

  it.each(['blur-refocus', 'device-recovery'] as const)(
    'retries in the new visit generation after a deferred in-flight attempt fails (%s)',
    async (trigger) => {
      seedRemoteFailedRun('remote-device', 'sched-sess', ['run-1']);
      let rejectFirst!: (err: Error) => void;
      let calls = 0;
      const invoke = vi.fn((_deviceId: string, channel: string) => {
        if (channel === 'maker:schedule:mark-run-read') {
          calls += 1;
          if (calls === 1) {
            return new Promise<void>((_resolve, reject) => { rejectFirst = reject; });
          }
          return Promise.resolve(undefined);
        }
        if (channel === 'maker:schedule:list') return Promise.resolve([]);
        return Promise.resolve({ runs: [] });
      });
      (window as unknown as { electronAPI: unknown }).electronAPI = {
        deviceLink: { invoke },
      };

      render(<RemoteFailedRunHarness />);
      expect(calls).toBe(1);

      if (trigger === 'blur-refocus') {
        focused = false;
        fireEvent(window, new Event('blur'));
        focused = true;
        fireEvent(window, new Event('focus'));
      } else {
        act(() => {
          unresponsiveDevicesStore.apply('remote-device', true);
        });
        act(() => {
          unresponsiveDevicesStore.apply('remote-device', false);
        });
      }

      expect(calls).toBe(1);

      await act(async () => {
        rejectFirst(new Error('[DEVICE_LINK_REMOTE_DISABLED] temporary refusal'));
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(1_000);
      });

      expect(calls).toBe(2);
      expect(remoteProjectsStore.getSessionScheduleInfo('sched-sess', 'remote-device')?.unreadFailedRunIds ?? []).toEqual([]);
    },
  );

  it('resets failed run tracking across account switches and prunes runs that disappear naturally', async () => {
    seedRemoteFailedRun('remote-device', 'sched-sess', ['run-1']);
    let calls = 0;
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:schedule:mark-run-read') {
        calls += 1;
        throw new Error('[DEVICE_LINK_REMOTE_DISABLED] remote control disabled');
      }
      if (channel === 'maker:schedule:list') return [];
      return { runs: [] };
    });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      deviceLink: { invoke },
    };

    render(<RemoteFailedRunHarness />);
    await act(async () => {
      await flushMicrotasks();
    });
    expect(calls).toBe(1);

    act(() => {
      const clearHandle = remoteProjectsStore.beginDeviceScheduleIndexRead('remote-device');
      clearHandle.commit(new Map());
      clearHandle.release();
    });
    act(() => {
      seedRemoteFailedRun('remote-device', 'sched-sess', ['run-1']);
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(calls).toBe(2);

    act(() => {
      setDataOwnerGeneration('owner-2', 2);
      seedRemoteFailedRun('remote-device', 'sched-sess', ['run-1']);
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(calls).toBe(3);
  });

  it('does not pollute the visit failure set when switching cached sessions on the same device', async () => {
    seedRemoteFailedRuns('remote-device', [
      { sessionId: 'sess-a', runIds: ['run-a'] },
      { sessionId: 'sess-b', runIds: [] },
    ]);
    let rejectFirst!: (err: Error) => void;
    let markReadCalls = 0;
    const invoke = vi.fn((_deviceId: string, channel: string) => {
      if (channel === 'maker:schedule:mark-run-read') {
        markReadCalls += 1;
        if (markReadCalls === 1) {
          return new Promise<void>((_resolve, reject) => { rejectFirst = reject; });
        }
        return Promise.resolve(undefined);
      }
      if (channel === 'maker:schedule:list') return Promise.resolve([]);
      return Promise.resolve({ runs: [] });
    });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      deviceLink: { invoke },
    };

    const view = render(<RemoteFailedRunHarness deviceId="remote-device" sessionId="sess-a" visible />);
    expect(markReadCalls).toBe(1);

    view.rerender(<RemoteFailedRunHarness deviceId="remote-device" sessionId="sess-b" visible />);

    await act(async () => {
      rejectFirst(new Error('[DEVICE_LINK_REMOTE_DISABLED] temporary refusal'));
      await flushMicrotasks();
    });

    view.rerender(<RemoteFailedRunHarness deviceId="remote-device" sessionId="sess-a" visible />);
    await act(async () => {
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(1_000);
    });

    expect(markReadCalls).toBe(2);
    expect(remoteProjectsStore.getSessionScheduleInfo('sess-a', 'remote-device')?.unreadFailedRunIds ?? []).toEqual([]);
  });
});
