// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { refreshRemoteScheduleMirror } from '../../../device-link/refreshRemoteSessions';
import { remoteProjectsStore } from '../../../device-link/remoteProjectsStore';

vi.mock('../../../device-link/refreshRemoteSessions', { spy: true });

import {
  flushPendingRemoteScheduleRunReads,
  formatScheduleReadSyncError,
  markAllScheduleRunsReadAndSync,
  markScheduleRunReadAndSync,
  markScheduleRunsReadAndSync,
  subscribeDeviceScheduleRunReadSync,
  subscribeScheduleRunReadSync,
} from '../scheduleRunReadSync';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

function stubScheduleApi(overrides: {
  markRunRead?: ReturnType<typeof vi.fn>;
  markAllRunsRead?: ReturnType<typeof vi.fn>;
}): { markRunRead: ReturnType<typeof vi.fn>; markAllRunsRead: ReturnType<typeof vi.fn> } {
  const markRunRead = overrides.markRunRead ?? vi.fn().mockResolvedValue(undefined);
  const markAllRunsRead = overrides.markAllRunsRead ?? vi.fn().mockResolvedValue(0);
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    maker: { schedule: { markRunRead, markAllRunsRead } },
  };
  return { markRunRead, markAllRunsRead };
}

afterEach(() => {
  remoteProjectsStore.resetScheduleRunReadQueueForTests();
  remoteProjectsStore.clear();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('scheduleRunReadSync', () => {
  it('批量标记:逐条打 IPC,settle 后通知订阅者(与 main 是否 no-op 无关)', async () => {
    const { markRunRead } = stubScheduleApi({});
    const listener = vi.fn();
    const off = subscribeScheduleRunReadSync(listener);
    try {
      await markScheduleRunsReadAndSync(['run-1', 'run-2']);
      expect(markRunRead).toHaveBeenCalledTimes(2);
      expect(markRunRead).toHaveBeenCalledWith('run-1');
      expect(markRunRead).toHaveBeenCalledWith('run-2');
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
  });

  it('单条 IPC 拒绝不阻塞其余,也不吞掉刷新通知', async () => {
    const markRunRead = vi
      .fn()
      .mockRejectedValueOnce(new Error('already read (no-op)'))
      .mockResolvedValue(undefined);
    stubScheduleApi({ markRunRead });
    const listener = vi.fn();
    const off = subscribeScheduleRunReadSync(listener);
    try {
      await expect(markScheduleRunsReadAndSync(['run-1', 'run-2'])).resolves.toEqual({
        processed: ['run-2'],
        failed: ['run-1'],
        firstError: 'already read (no-op)',
      });
      expect(markRunRead).toHaveBeenCalledTimes(2);
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
  });

  it('单条包装转发到批量路径', async () => {
    const { markRunRead } = stubScheduleApi({});
    const listener = vi.fn();
    const off = subscribeScheduleRunReadSync(listener);
    try {
      await markScheduleRunReadAndSync('run-solo');
      expect(markRunRead).toHaveBeenCalledWith('run-solo');
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
  });

  it('全部标已读:main 返回 0(全 no-op)也照样通知刷新', async () => {
    const { markAllRunsRead } = stubScheduleApi({});
    const listener = vi.fn();
    const off = subscribeScheduleRunReadSync(listener);
    try {
      await expect(markAllScheduleRunsReadAndSync()).resolves.toBe(0);
      expect(markAllRunsRead).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
  });

  it('全部标已读 IPC 抛错:错误上抛给调用方(toast 路径),刷新仍执行', async () => {
    const markAllRunsRead = vi.fn().mockRejectedValue(new Error('ipc down'));
    stubScheduleApi({ markAllRunsRead });
    const listener = vi.fn();
    const off = subscribeScheduleRunReadSync(listener);
    try {
      await expect(markAllScheduleRunsReadAndSync()).rejects.toThrow('ipc down');
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
  });

  it('退订后不再收到通知', async () => {
    stubScheduleApi({});
    const listener = vi.fn();
    const off = subscribeScheduleRunReadSync(listener);
    off();
    await markScheduleRunsReadAndSync(['run-1']);
    expect(listener).not.toHaveBeenCalled();
  });
});

it('routes remote reads and the no-op refresh to the owning device only', async () => {
  const { markRunRead } = stubScheduleApi({});
  const invoke = vi.fn(async (_device: string, channel: string) =>
    channel === 'maker:schedule:list' ? [] : { runs: [] },
  );
  Object.assign(window.electronAPI, { deviceLink: { invoke } });
  const listener = vi.fn();
  const off = subscribeScheduleRunReadSync(listener);
  try {
    await expect(markScheduleRunsReadAndSync(['remote-run'], 'remote-device')).resolves.toEqual({
      processed: ['remote-run'], failed: [],
    });
    expect(markRunRead).not.toHaveBeenCalled();
    expect(invoke.mock.calls).toEqual([
      ['remote-device', 'maker:schedule:mark-run-read', ['remote-run']],
      ['remote-device', 'maker:schedule:list-sidebar-index-runs', []],
      ['remote-device', 'maker:schedule:list', [null, { sessionBindings: true }]],
    ]);
    expect(listener).not.toHaveBeenCalled();
  } finally { off(); }
});

it.each(['gave-up', 'revoked', 'superseded'] as const)(
  'reports %s refresh failure for no-op and successful remote writes', async result => {
    stubScheduleApi({});
    Object.assign(window.electronAPI, { deviceLink: { invoke: vi.fn().mockResolvedValue(undefined) } });
    for (const runIds of [[], ['remote-run']]) {
      vi.mocked(refreshRemoteScheduleMirror).mockResolvedValueOnce({ result });
      const outcome = await markScheduleRunsReadAndSync(runIds, 'remote-device');
      expect(outcome.processed).toEqual(runIds);
      expect(outcome.failed).toEqual([]);
      expect(outcome.firstError).toBe(result === 'gave-up' ? 'DEVICE_UNRESPONSIVE' : `Remote schedule refresh: ${result}`);
      expect(outcome.refreshResult).toBe(result);
    }
  },
);

it('retries once when superseded while the remote device is already connected', async () => {
  stubScheduleApi({});
  remoteProjectsStore.setDeviceSessions('remote-device', 'Studio', []);
  Object.assign(window.electronAPI, { deviceLink: { invoke: vi.fn().mockResolvedValue(undefined) } });
  vi.mocked(refreshRemoteScheduleMirror)
    .mockResolvedValueOnce({ result: 'superseded' })
    .mockResolvedValueOnce({ result: 'ok' });

  await expect(markScheduleRunsReadAndSync(['remote-run'], 'remote-device')).resolves.toEqual({
    processed: ['remote-run'],
    failed: [],
  });
});

it('maps internal remote schedule refresh results to localized reasons', () => {
  const t = (key: string) => key;
  expect(formatScheduleReadSyncError(t, { failed: [], refreshResult: 'superseded' })).toBe(
    'ccAgent.layout.markAllReadRefreshReason.superseded',
  );
  expect(formatScheduleReadSyncError(t, { failed: [], firstError: 'Remote schedule refresh: gave-up' })).toBe(
    'ccAgent.layout.markAllReadRefreshReason.gaveUp',
  );
  expect(formatScheduleReadSyncError(t, { failed: [], firstError: '[DEVICE_LINK_ACCESS_REVOKED]' })).toBe(
    'ccAgent.layout.markAllReadRefreshReason.revoked',
  );
  expect(formatScheduleReadSyncError(t, { failed: ['run-1'], firstError: 'db locked' })).toBe('db locked');
});

it('reports a rejected refresh without losing a prior write error', async () => {
  stubScheduleApi({});
  const invoke = vi.fn().mockResolvedValue(undefined);
  Object.assign(window.electronAPI, { deviceLink: { invoke } });
  vi.mocked(refreshRemoteScheduleMirror).mockRejectedValueOnce(new Error('refresh unavailable'));
  await expect(markScheduleRunsReadAndSync([], 'remote-device')).resolves.toEqual({
    processed: [], failed: [], firstError: 'refresh unavailable',
  });
  invoke.mockRejectedValueOnce(new Error('write failed'));
  vi.mocked(refreshRemoteScheduleMirror).mockResolvedValueOnce({ result: 'gave-up' });
  await expect(markScheduleRunsReadAndSync(['remote-run'], 'remote-device')).resolves.toEqual({
    processed: [], failed: ['remote-run'], firstError: 'write failed',
  });
});

it('optimistically clears remote schedule unread rows at 0ms, queues transient offline errors for reconnect replay, and reverts permanent errors', async () => {
  setDataOwnerGeneration('acct-sched', 1);
  remoteProjectsStore.setDeviceSessions('remote-device', 'Studio', [{ id: 'sched-sess' } as never]);
  const readHandle = remoteProjectsStore.beginDeviceScheduleIndexRead('remote-device');
  readHandle.commit(new Map([
    ['sched-sess', {
      scheduleId: 'sched-1',
      scheduleName: 'Daily',
      unreadRunIds: ['run-offline', 'run-perm'],
      hasUnreadRun: true,
      unreadFailedRunIds: [],
      hasUnreadFailedRun: false,
    }],
  ]));
  readHandle.release();

  let resolveOffline!: () => void;
  let rejectOffline!: (err: Error) => void;
  let rejectPerm!: (err: Error) => void;
  const invoke = vi.fn((_device: string, channel: string, args: unknown[]) => {
    if (channel === 'maker:schedule:mark-run-read' && args[0] === 'run-offline') {
      return new Promise<void>((resolve, reject) => { resolveOffline = resolve; rejectOffline = reject; });
    }
    if (channel === 'maker:schedule:mark-run-read' && args[0] === 'run-perm') {
      return new Promise<void>((_resolve, reject) => { rejectPerm = reject; });
    }
    return Promise.resolve({ runs: [] });
  });
  stubScheduleApi({});
  Object.assign(window.electronAPI, { deviceLink: { invoke } });
  vi.mocked(refreshRemoteScheduleMirror).mockResolvedValue({ result: 'ok' });

  const pendingPromise = markScheduleRunsReadAndSync(['run-offline', 'run-perm'], 'remote-device');
  expect(remoteProjectsStore.getSessionScheduleInfo('sched-sess', 'remote-device')?.unreadRunIds).toEqual([]);
  expect(remoteProjectsStore.getSessionScheduleInfo('sched-sess', 'remote-device')?.hasUnreadRun).toBe(false);

  rejectOffline(new Error('[DEVICE_OFFLINE] studio offline'));
  rejectPerm(new Error('permission denied'));
  await pendingPromise;

  expect(remoteProjectsStore.getSessionScheduleInfo('sched-sess', 'remote-device')?.unreadRunIds).toEqual(['run-perm']);
  expect(remoteProjectsStore.getPendingScheduleRunReads('remote-device')).toEqual(['run-offline']);

  invoke.mockClear();
  invoke.mockResolvedValue(undefined);
  await flushPendingRemoteScheduleRunReads('remote-device');
  expect(invoke).toHaveBeenCalledWith('remote-device', 'maker:schedule:mark-run-read', ['run-offline']);
  expect(remoteProjectsStore.getPendingScheduleRunReads('remote-device')).toEqual([]);
  void resolveOffline;
});

it('notifies device-scoped subscribers with owning deviceId without waking local listeners on remote reads', async () => {
  stubScheduleApi({});
  const invoke = vi.fn(async (_device: string, channel: string) =>
    channel === 'maker:schedule:list' ? [] : { runs: [] },
  );
  Object.assign(window.electronAPI, { deviceLink: { invoke } });
  const localListener = vi.fn();
  const deviceListener = vi.fn();
  const offLocal = subscribeScheduleRunReadSync(localListener);
  const offDevice = subscribeDeviceScheduleRunReadSync(deviceListener);
  try {
    await markScheduleRunsReadAndSync(['remote-run'], 'studio');
    expect(localListener).not.toHaveBeenCalled();
    expect(deviceListener).toHaveBeenCalledTimes(1);
    expect(deviceListener).toHaveBeenCalledWith('studio');

    await markScheduleRunsReadAndSync(['local-run']);
    expect(localListener).toHaveBeenCalledTimes(1);
    expect(deviceListener).toHaveBeenCalledTimes(2);
    expect(deviceListener).toHaveBeenLastCalledWith(null);
  } finally {
    offLocal();
    offDevice();
  }
});
