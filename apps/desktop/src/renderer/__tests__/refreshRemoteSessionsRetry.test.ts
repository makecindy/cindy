import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { Session } from '@/lib/ccAgent.types';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { DEVICE_LINK_RECONCILIATION_PROBE_MARKER } from '@cindy/maker-shared/device-link-contract';
import { SESSION_READ_BATCH_LIMIT } from '../../shared/sessionRead';

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import {
  readAndSyncRemoteScheduleIndex,
  refreshRemoteDeviceSessions,
  isTransientRemoteError,
} from '@/features/device-link/refreshRemoteSessions';
import { getTaskRead, taskReadFailure } from '@/features/device-link/remoteTaskReads';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import {
  applyRemoteSessionActivity,
  clearRemoteSessionActivity,
  getRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';

const invoke = vi.fn();
const historyInvoke = vi.fn();
let n = 0;
const did = () => `retry-dev-${n++}`;
const noSleep = async () => {};

beforeEach(() => {
  invoke.mockReset();
  historyInvoke.mockReset().mockResolvedValue({ ok: true, sessions: [], hasMore: false });
  vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke: (...args: unknown[]) => {
    if (args[1] === 'local-db:history:query') return historyInvoke(...args);
    if (args[1] === 'local-db:sessions:get-many') return Promise.reject(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] old host'));
    return invoke(...args);
  } } } });
});

afterEach(() => {
  unresponsiveDevicesStore.clearAll();
  remoteProjectsStore.clear();
  clearRemoteSessionActivity();
  vi.unstubAllGlobals();
});

describe('remote task read evidence', () => {
  it.each([
    ['[DEVICE_LINK_ACCESS_REVOKED] revoked', 'revoked'],
    ['[DEVICE_LINK_TIMEOUT] mention DEVICE_LINK_ACCESS_REVOKED', 'gave-up'],
  ] as const)('classifies the schedule read by its leading code: %s', async (message, expected) => {
    const device = did();
    invoke.mockRejectedValue(new Error(message));
    await expect(refreshRemoteDeviceSessions(device, 'Remote', {
      scope: 'schedule', maxAttempts: 1,
    })).resolves.toBe(expected);
  });

  it('honors device revocation before a coalesced rerun in the same grant', async () => {
    const id = did();
    const first = Promise.withResolvers<Session[]>();
    invoke.mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] late'));
    const a = refreshRemoteDeviceSessions(id, 'A', { maxAttempts: 1 });
    const b = refreshRemoteDeviceSessions(id, 'A', { maxAttempts: 1 });
    first.reject(new Error('[DEVICE_LINK_ACCESS_REVOKED] revoked'));
    expect(await Promise.all([a, b])).toEqual(['revoked', 'revoked']);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(getTaskRead(id, 'active')).toBeUndefined();
  });

  it('ignores a late refusal across removal and a fresh grant for the same device', async () => {
    const id = did();
    const first = Promise.withResolvers<Session[]>();
    invoke.mockReturnValueOnce(first.promise).mockResolvedValueOnce([session('fresh')]);
    const old = refreshRemoteDeviceSessions(id);
    remoteProjectsStore.removeDevice(id);
    const granted = refreshRemoteDeviceSessions(id);
    first.reject(new Error('[DEVICE_LINK_ACCESS_REVOKED] old grant'));
    expect(await Promise.all([old, granted])).toEqual(['superseded', 'ok']);
    expect(remoteProjectsStore.getDeviceSessions(id).map((row) => row.id)).toEqual(['fresh']);
  });

  it.each([
    'DEVICE_LINK_ACCESS_REVOKED_ELSEWHERE',
    'CINDY_UPSTREAM_DISCONNECTED',
    'REMOTE_DAEMON_STOPPED',
    'DEVICE_LINK_CHANNEL_NOT_ALLOWED',
    'DEVICE_LINK_REMOTE_DISABLED',
  ])('uses the timeout code, not a mention of %s, through the retry path', async (mention) => {
    const id = did();
    const sleep = vi.fn(noSleep);
    invoke.mockRejectedValueOnce(new Error(`[DEVICE_LINK_TIMEOUT] mention ${mention}`)).mockResolvedValueOnce([]);
    expect(await refreshRemoteDeviceSessions(id, undefined, { maxAttempts: 2, sleep })).toBe('ok');
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(getTaskRead(id, 'active')).toMatchObject({ failure: null, recoveredAt: null });
  });

  it('keeps a structured timeout authoritative over contradictory text on the final attempt', async () => {
    const id = did();
    invoke.mockRejectedValueOnce(Object.assign(new Error('[DEVICE_LINK_ACCESS_REVOKED] stale text'), {
      code: 'DEVICE_LINK_TIMEOUT',
    }));
    expect(await refreshRemoteDeviceSessions(id, undefined, { maxAttempts: 1 })).toBe('gave-up');
    expect(getTaskRead(id, 'active')?.failure).toBe('timeout');
  });

  it('keeps the list read when a legacy single-row probe is denied', async () => {
    const id = did();
    historyInvoke.mockResolvedValueOnce({ ok: true, sessions: [
      { id: 'routine', source: 'bot', status: 'active', companion: { id: 'bot', role: 'routine' } },
    ] });
    invoke.mockResolvedValueOnce([session('ordinary')]).mockRejectedValueOnce(new Error('[PERMISSION_DENIED] row'));
    expect(await refreshRemoteDeviceSessions(id)).toBe('ok');
    expect(remoteProjectsStore.getDeviceSessions(id).map(row => row.id)).toEqual(['ordinary']);
  });

  it('does not infer access loss from an unrecognized marker suffix', async () => {
    const id = did();
    invoke.mockRejectedValueOnce(new Error('DEVICE_LINK_ACCESS_REVOKED_ELSEWHERE'));
    expect(await refreshRemoteDeviceSessions(id, undefined, { maxAttempts: 1 })).toBe('gave-up');
    expect(getTaskRead(id, 'active')?.failure).toBe('unknown');
  });

  it.each(['DEVICE_LINK_ACCESS_REVOKED', 'PERMISSION_DENIED'])('checks batch authority before announcing recovery on %s', async (code) => {
    const id = did();
    invoke.mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] initial'));
    await refreshRemoteDeviceSessions(id, undefined, { maxAttempts: 1 });
    const failed = getTaskRead(id, 'active');
    const started = Promise.withResolvers<void>();
    const batch = Promise.withResolvers<unknown>();
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke: async (_id: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return [];
      if (channel === 'local-db:history:query') return {
        ok: true, sessions: [{ id: 'routine', source: 'bot', status: 'active', companion: { id: 'bot', role: 'routine' } }],
      };
      started.resolve();
      return batch.promise;
    } } } });
    const refresh = refreshRemoteDeviceSessions(id);
    await started.promise;
    expect.soft(getTaskRead(id, 'active')).toBe(failed);
    batch.reject(new Error(`[${code}] denied`));
    if (code === 'DEVICE_LINK_ACCESS_REVOKED') {
      expect(await refresh).toBe('revoked');
      expect(getTaskRead(id, 'active')).toBe(failed);
    } else {
      expect(await refresh).toBe('ok');
      expect(getTaskRead(id, 'active')?.recoveredAt).toEqual(expect.any(Number));
    }
  });

  it('propagates a device denial from a missing companion probe', async () => {
    const id = did();
    remoteProjectsStore.setDeviceSessions(id, 'Peer', [session('bot', { source: 'bot' })]);
    invoke.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('[DEVICE_LINK_ACCESS_REVOKED] denied'));
    expect(await refreshRemoteDeviceSessions(id)).toBe('revoked');
    expect(getTaskRead(id, 'active')).toBeUndefined();
  });

  it('keeps authorized rows and the last successful read across timeouts and reconnects', async () => {
    const id = did();
    invoke.mockResolvedValueOnce([session('cached')]);
    await refreshRemoteDeviceSessions(id);
    const at = getTaskRead(id, 'active')?.lastSuccessAt;
    expect(at).toEqual(expect.any(Number));
    invoke.mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] private detail'));
    expect(await refreshRemoteDeviceSessions(id, undefined, { maxAttempts: 1 })).toBe('gave-up');
    expect(getTaskRead(id, 'active')).toEqual({
      deviceId: id, status: 'active', lastSuccessAt: at, failure: 'timeout', recoveredAt: null,
    });
    expect(remoteProjectsStore.getDeviceSessions(id).map((s) => s.id)).toEqual(['cached']);
    remoteProjectsStore.markDeviceDisconnected(id);
    remoteProjectsStore.markBootstrapLoading(id);
    expect(getTaskRead(id, 'active')?.recoveredAt).toBeNull();
    invoke.mockResolvedValueOnce([]);
    await refreshRemoteDeviceSessions(id);
    expect(getTaskRead(id, 'active')).toMatchObject({ failure: null, recoveredAt: expect.any(Number) });
  });

  it('isolates first failures, invalid replies, archived lists and schedule reads', async () => {
    const a = did();
    const b = did();
    invoke.mockRejectedValueOnce(new Error('unrecognized REMOTE_DAEMON_STOPPED'));
    await refreshRemoteDeviceSessions(a, undefined, { maxAttempts: 1 });
    invoke.mockResolvedValueOnce({ sessions: [] });
    await refreshRemoteDeviceSessions(b);
    invoke.mockResolvedValueOnce([]);
    await refreshRemoteDeviceSessions(a, undefined, { status: 'archived' });
    invoke.mockResolvedValue({ runs: [] });
    await refreshRemoteDeviceSessions(a, undefined, { scope: 'schedule', maxAttempts: 1 });
    expect(getTaskRead(a, 'active')).toMatchObject({ failure: 'unknown', lastSuccessAt: null });
    expect(getTaskRead(a, 'archived')).toMatchObject({ failure: null, recoveredAt: null });
    expect(getTaskRead(b, 'active')).toMatchObject({ failure: 'invalid', lastSuccessAt: null });
    const archivedAt = getTaskRead(a, 'archived')?.lastSuccessAt;
    expect(archivedAt).toEqual(expect.any(Number));
    remoteProjectsStore.markSessionStatusFailed(a, 'archived');
    expect(getTaskRead(a, 'archived')).toMatchObject({ failure: 'unknown', lastSuccessAt: archivedAt });
    remoteProjectsStore.clear((id) => id === a);
    expect(getTaskRead(a, 'active')).toBeUndefined();
    expect(getTaskRead(a, 'archived')).toBeUndefined();
    expect(getTaskRead(b, 'active')?.failure).toBe('invalid');
  });

  it.each(['success', 'failure'])('ignores a stale %s after a newer snapshot', async (outcome) => {
    const id = did();
    const pending = Promise.withResolvers<Session[]>();
    invoke.mockReturnValueOnce(pending.promise);
    const old = refreshRemoteDeviceSessions(id, 'Peer', { maxAttempts: 1 });
    remoteProjectsStore.nextSnapshotEpoch(id);
    remoteProjectsStore.setDeviceSessions(id, 'Peer', [session('new')]);
    if (outcome === 'success') pending.resolve([session('old')]);
    else pending.reject(new Error('[DEVICE_LINK_TIMEOUT] late'));
    expect(await old).toBe('superseded');
    expect(getTaskRead(id, 'active')).toBeUndefined();
    expect(remoteProjectsStore.getDeviceSessions(id).map((s) => s.id)).toEqual(['new']);
  });

  it.each([
    ['[DEVICE_LINK_TIMEOUT] CINDY_UPSTREAM_DISCONNECTED', 'timeout'],
    ["Error invoking remote method 'device-link:invoke': Error: REMOTE_DAEMON_STOPPED", 'disconnected'],
    ['CINDY_DAEMON_UPGRADING', 'upgrading'],
    ['[INTERNAL] CINDY_UPSTREAM_DISCONNECTED', 'disconnected'],
    ['[DEVICE_LINK_NOT_CONNECTED] link closed', 'disconnected'],
    ['[DEVICE_LINK_BUSY] CINDY_APP_UPGRADING', 'unknown'],
    ['timeout while checking CINDY_APP_UPGRADING', 'unknown'],
    ['REMOTE_DAEMON_STOPPED_ELSEWHERE', 'unknown'],
  ])('only maps a recognized remote error prefix (%s)', (message, expected) => {
    expect(taskReadFailure(new Error(message))).toBe(expected);
  });
});

it('keeps cached content and leaves recovery probing to main while a device is unresponsive', async () => {
  const device = did();
  const cached = session('cached');
  remoteProjectsStore.setDeviceSessions(device, 'Host', [cached]);
  const cachedSnapshot = remoteProjectsStore.getDeviceSessions(device);
  unresponsiveDevicesStore.apply(device, true);
  expect(await refreshRemoteDeviceSessions(device)).toBe('gave-up');
  expect(invoke).not.toHaveBeenCalled();
  expect(remoteProjectsStore.getDeviceSessions(device)).toEqual(cachedSnapshot);
  unresponsiveDevicesStore.apply(device, false);
  invoke.mockResolvedValue([session('fresh')]);
  expect(await refreshRemoteDeviceSessions(device)).toBe('ok');
  expect(invoke).toHaveBeenCalledOnce();
});

it('marks periodic and archived reads as background while keeping initial reads foreground', async () => {
  invoke.mockResolvedValue([]);
  const initial = did();
  const periodic = did();
  await refreshRemoteDeviceSessions(initial);
  await refreshRemoteDeviceSessions(periodic, undefined, { coalescingMode: 'weak' });
  expect(invoke.mock.calls.find(([peer]) => peer === initial)?.[3]).toEqual({ background: false });
  expect(invoke.mock.calls.find(([peer]) => peer === periodic)?.[3]).toEqual({ background: true });
});

it('stops an existing retry chain as soon as main opens the circuit', async () => {
  const device = did();
  invoke.mockRejectedValue(new Error('[DEVICE_LINK_TIMEOUT] timeout'));
  const sleep = vi.fn(async () => { unresponsiveDevicesStore.apply(device, true); });
  expect(await refreshRemoteDeviceSessions(device, undefined, { sleep })).toBe('gave-up');
  expect(sleep).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledOnce();
});

function session(id: string, partial: Partial<Session> = {}): Session {
  return {
    id,
    userId: 'user-1',
    title: id,
    workingDir: null,
    workspaceKind: 'dialogue',
    model: 'model-1',
    effort: 'medium',
    permissionMode: 'default',
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 0,
    fastMode: false,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: null,
    status: 'active',
    agentKind: 'cc',
    extraDirs: [],
    createdAt: '2026-08-02T00:00:00.000Z',
    updatedAt: '2026-08-02T00:00:00.000Z',
    ...partial,
  };
}

function legacyMinimalSession(id: string) {
  return {
    id,
    title: id,
    workingDir: null,
    model: 'model-1',
    status: 'active',
    agentKind: 'cc',
    createdAt: '2026-08-02T00:00:00.000Z',
    updatedAt: '2026-08-02T00:00:00.000Z',
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('refresh lifecycle cancellation', () => {
  it.each(['removeDevice', 'markDeviceDisconnected', 'markAllDisconnected', 'clear'] as const)(
    '%s cancels queued strong refreshes, while another peer remains usable', async (action) => {
      const device = did();
      const pending = deferred<Session[]>();
      invoke.mockImplementation((peer: string) => peer === device ? pending.promise : Promise.resolve([session('healthy')]));
      const first = refreshRemoteDeviceSessions(device);
      const queued = refreshRemoteDeviceSessions(device);
      if (action === 'removeDevice' || action === 'markDeviceDisconnected') remoteProjectsStore[action](device);
      else remoteProjectsStore[action]();
      await expect(refreshRemoteDeviceSessions(did())).resolves.toBe('ok');
      pending.resolve([session('cancelled')]);
      expect(await Promise.all([first, queued])).toEqual(['superseded', 'superseded']);
      expect(invoke.mock.calls.filter(([peer]) => peer === device)).toHaveLength(1);
      expect(remoteProjectsStore.getDeviceSessions(device)).toEqual([]);
    },
  );

  it('re-enabling waits for the old physical request, then reads a fresh snapshot', async () => {
    const device = did();
    const pending = deferred<Session[]>();
    invoke.mockReturnValueOnce(pending.promise).mockResolvedValue([session('fresh')]);
    const old = refreshRemoteDeviceSessions(device);
    const queued = refreshRemoteDeviceSessions(device);
    remoteProjectsStore.removeDevice(device);
    const renewed = refreshRemoteDeviceSessions(device);
    expect(invoke).toHaveBeenCalledTimes(1);
    pending.resolve([session('stale')]);
    expect(await Promise.all([old, queued, renewed])).toEqual(['superseded', 'superseded', 'ok']);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(remoteProjectsStore.getDeviceSessions(device).map(row => row.id)).toEqual(['fresh']);
  });

  it('weak-network reads retain a fresh follow-up for new events', async () => {
    const device = did();
    const pending = deferred<Session[]>();
    invoke.mockReturnValueOnce(pending.promise).mockResolvedValue([session('created-during-read')]);
    const old = refreshRemoteDeviceSessions(device);
    const tick = refreshRemoteDeviceSessions(device, undefined, { coalescingMode: 'weak' });
    const changed = refreshRemoteDeviceSessions(device);
    expect(invoke).toHaveBeenCalledTimes(1);
    pending.resolve([session('old')]);
    await Promise.all([old, tick, changed]);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(remoteProjectsStore.getDeviceSessions(device).map(row => row.id)).toEqual(['created-during-read']);
  });
});

describe('isTransientRemoteError', () => {
  it('瞬态标记 → true', () => {
    expect(isTransientRemoteError('Error: DbClient not ready')).toBe(true);
    expect(isTransientRemoteError('[PRECONDITION_FAILED] DbClient not ready')).toBe(true);
    expect(isTransientRemoteError('[NOT_CONNECTED] not connected to relay')).toBe(true);
    expect(isTransientRemoteError('DEVICE_OFFLINE target device offline')).toBe(true);
    expect(isTransientRemoteError('[DEVICE_LINK_TIMEOUT] no result within 30000ms')).toBe(true);
    expect(isTransientRemoteError('[DEVICE_LINK_BUSY] local remote invoke queue is full')).toBe(true);
  });
  it('永久标记 → false(即便含其它字样也不重试)', () => {
    expect(isTransientRemoteError('[REMOTE_DISABLED] remote control disabled')).toBe(false);
    expect(isTransientRemoteError("[CHANNEL_NOT_ALLOWED] channel 'x' not allowed")).toBe(false);
  });
  it('未知错误 → false(不空转)', () => {
    expect(isTransientRemoteError('some unexpected error')).toBe(false);
  });
});

describe('refreshRemoteDeviceSessions retry', () => {
  it.each(['merge', 'replace'] as const)(
    '%s archived refresh reconciles companions deleted while disconnected',
    async (snapshotMode) => {
      const d = did();
      const bots = ['deleted', 'missing', 'kept', 'restored', 'timeout'].map((id) =>
        session(id, { source: 'bot', status: 'archived', model: 'gpt-6-astra' }),
      );
      remoteProjectsStore.mergeDeviceSessions(d, 'MacBook', bots, 'archived');
      remoteProjectsStore.markDeviceDisconnected(d);
      invoke.mockImplementation(async (_device, channel, args) => {
        if (channel === 'local-db:sessions:list') return [];
        if (args[0] === 'missing') throw new Error('[NOT_FOUND] removed');
        if (args[0] === 'timeout') throw new Error('[DEVICE_LINK_TIMEOUT] unavailable');
        const bot = bots.find((row) => row.id === args[0])!;
        return {
          ...bot,
          status: bot.id === 'deleted' ? 'deleted' : bot.id === 'restored' ? 'active' : 'archived',
        };
      });

      await refreshRemoteDeviceSessions(d, 'MacBook', { status: 'archived', snapshotMode });

      expect(remoteProjectsStore.getDeviceSessions(d, 'archived').map((row) => row.id)).toEqual([
        'kept',
        'timeout',
      ]);
      expect(remoteProjectsStore.getDeviceSessions(d, 'active').map((row) => row.id)).toEqual([
        'restored',
      ]);
      expect(
        remoteProjectsStore.getDeviceSessions(d).every((row) => row.model === 'gpt-6-astra'),
      ).toBe(true);
      expect(invoke).toHaveBeenCalledTimes(6);
    },
  );

  it('keeps independent bounded probe rotation for active and archived companions', async () => {
    const d = did();
    const bots = ['active', 'archived'].flatMap((status) =>
      Array.from({ length: 9 }, (_, i) =>
        session(`${status}-${i}`, {
          source: 'bot',
          status: status as Session['status'],
        }),
      ),
    );
    for (const status of ['active', 'archived'] as const) {
      remoteProjectsStore.mergeDeviceSessions(
        d,
        'MacBook',
        bots.filter((row) => row.status === status),
        status,
      );
    }
    const probed: string[] = [];
    invoke.mockImplementation(async (_device, channel, args) => {
      if (channel === 'local-db:sessions:list') return [];
      probed.push(args[0]);
      return bots.find((row) => row.id === args[0]);
    });
    for (const status of ['active', 'archived', 'active', 'archived'] as const) {
      const before = probed.length;
      await refreshRemoteDeviceSessions(d, 'MacBook', { status });
      expect(probed.length - before).toBe(8);
    }
    expect(new Set(probed).size).toBe(18);
    expect(remoteProjectsStore.getDeviceSessions(d)).toHaveLength(18);
  });

  it('does not invalidate an archived detail probe when the active bucket refreshes', async () => {
    const d = did();
    const bot = session('archived-concurrent', { source: 'bot', status: 'archived' });
    remoteProjectsStore.mergeDeviceSessions(d, 'MacBook', [bot], 'archived');
    const detail = deferred<Session>();
    invoke.mockImplementation(async (_device, channel) =>
      channel === 'local-db:sessions:list' ? [] : detail.promise,
    );
    const refresh = refreshRemoteDeviceSessions(d, 'MacBook', { status: 'archived' });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    await refreshRemoteDeviceSessions(d, 'MacBook');
    await refreshRemoteDeviceSessions(d, 'MacBook');
    detail.resolve({ ...bot, status: 'deleted' });
    await expect(refresh).resolves.toBe('ok');
    expect(remoteProjectsStore.getDeviceSessions(d)).toEqual([]);
  });

  it('fences archived detail responses against disconnect and newer pushes', async () => {
    const d = did();
    const bot = session('archived-late', {
      source: 'bot',
      status: 'archived',
      model: 'gpt-6-astra',
    });
    remoteProjectsStore.mergeDeviceSessions(d, 'MacBook', [bot], 'archived');
    for (const change of ['push', 'disconnect'] as const) {
      const detail = deferred<Session>();
      invoke
        .mockReset()
        .mockImplementation(async (_device, channel) =>
          channel === 'local-db:sessions:list' ? [] : detail.promise,
        );
      const refresh = refreshRemoteDeviceSessions(d, 'MacBook', { status: 'archived' });
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
      if (change === 'push') remoteProjectsStore.applyPatch(d, bot.id, { model: 'new-model' });
      else remoteProjectsStore.markDeviceDisconnected(d);
      detail.resolve({ ...bot, status: 'deleted' });
      await expect(refresh).resolves.toBe(change === 'push' ? 'ok' : 'superseded');
      expect(remoteProjectsStore.getDeviceSessions(d)[0]?.model).toBe('new-model');
    }
  });

  it.each(['merge', 'replace'] as const)(
    '%s refresh preserves a remote companion omitted by the ordinary task list',
    async (snapshotMode) => {
      const d = did();
      const bot = session('remote-lizi', {
        source: 'bot',
        model: 'gpt-6-astra',
        agentKind: 'codex',
        providerId: 'openai',
      });
      remoteProjectsStore.pinSessionOrigin(d, bot.id);
      remoteProjectsStore.mergeDeviceSessions(d, 'MacBook', [bot, session('old-task')]);
      invoke.mockImplementation(async (_device, channel, args) => {
        if (channel === 'local-db:sessions:list') return [session('ordinary-task')];
        if (channel === 'local-db:sessions:get' && args[0] === bot.id) return bot;
        throw new Error(`Unexpected channel: ${channel}`);
      });

      for (let turn = 0; turn < 3; turn++) {
        await expect(refreshRemoteDeviceSessions(d, 'MacBook', { snapshotMode })).resolves.toBe(
          'ok',
        );
        const mirrored = remoteProjectsStore.getDeviceSessions(d).find((row) => row.id === bot.id);
        expect(mirrored).toMatchObject({
          model: 'gpt-6-astra',
          agentKind: 'codex',
          providerId: 'openai',
          source: 'bot',
          deviceLinkDeviceId: d,
        });
        expect(remoteProjectsStore.getSessionDeviceId(bot.id)).toBe(d);
      }
      expect(remoteProjectsStore.getDeviceSessions(d).some((row) => row.id === 'old-task')).toBe(
        false,
      );
    },
  );

  it('preserves a busy companion and applies the host runtime model across an empty list refresh', async () => {
    const d = did();
    const bot = session('busy-companion', {
      source: 'bot',
      model: 'gpt-6-astra',
      agentKind: 'codex',
    });
    remoteProjectsStore.mergeDeviceSessions(d, 'MacBook', [bot]);
    applyRemoteSessionActivity(d, {
      sessionId: bot.id,
      phase: 'running',
      compactDetail: 'generating',
    });
    const runtimeEffective = {
      agentKind: 'codex' as const,
      model: 'gpt-6-astra',
      providerId: 'openai',
      effort: 'high' as const,
      fastMode: false,
    };
    invoke.mockImplementation(async (_device, channel) =>
      channel === 'local-db:sessions:list' ? [] : { ...bot, runtimeEffective },
    );

    await refreshRemoteDeviceSessions(d);

    expect(getRemoteSessionActivity(bot.id, d)?.phase).toBe('running');
    expect(remoteProjectsStore.getDeviceSessions(d)[0]).toMatchObject({ runtimeEffective });
    remoteProjectsStore.applyPatch(d, bot.id, { effort: 'high', listPreview: 'reply received' });
    expect(remoteProjectsStore.getDeviceSessions(d)[0]).toMatchObject({
      model: 'gpt-6-astra',
      effort: 'high',
      listPreview: 'reply received',
    });
  });

  it('keeps the companion snapshot when its detail request times out, without retrying other peers', async () => {
    const d = did();
    const other = did();
    const bot = session('offline-companion', { source: 'bot', model: 'gpt-6-astra' });
    remoteProjectsStore.mergeDeviceSessions(d, 'MacBook', [bot]);
    remoteProjectsStore.setDeviceSessions(other, 'Other Mac', [session('unaffected')]);
    applyRemoteSessionActivity(d, {
      sessionId: bot.id,
      phase: 'running',
      compactDetail: 'generating',
    });
    invoke.mockImplementation(async (device, channel) => {
      expect(device).toBe(d);
      if (channel === 'local-db:sessions:list') return [];
      throw new Error('[DEVICE_LINK_TIMEOUT] detail timed out');
    });

    await expect(refreshRemoteDeviceSessions(d)).resolves.toBe('ok');

    expect(invoke).toHaveBeenCalledTimes(2);
    expect(remoteProjectsStore.getDeviceSessions(d)[0]?.model).toBe('gpt-6-astra');
    expect(getRemoteSessionActivity(bot.id, d)?.phase).toBe('running');
    expect(remoteProjectsStore.getDeviceSessions(other)[0]?.deviceLinkConnectionStatus).toBe(
      'connected',
    );
  });

  it.each(['deleted', 'archived', 'missing'] as const)(
    'reconciles a companion that became %s while disconnected',
    async (terminal) => {
      const d = did();
      const bot = session('retired-companion', { source: 'bot' });
      remoteProjectsStore.mergeDeviceSessions(d, 'MacBook', [bot]);
      remoteProjectsStore.markDeviceDisconnected(d);
      applyRemoteSessionActivity(d, {
        sessionId: bot.id,
        phase: 'running',
        compactDetail: 'generating',
      });
      invoke.mockImplementation(async (_device, channel) => {
        if (channel === 'local-db:sessions:list') return [];
        if (terminal === 'missing') throw new Error('[NOT_FOUND] session missing');
        return { ...bot, status: terminal };
      });

      await refreshRemoteDeviceSessions(d, 'MacBook', { snapshotMode: 'replace' });

      expect(getRemoteSessionActivity(bot.id, d)).toBeUndefined();
      expect(remoteProjectsStore.getDeviceSessions(d, 'active')).toHaveLength(0);
      expect(remoteProjectsStore.getDeviceSessions(d)).toHaveLength(
        terminal === 'archived' ? 1 : 0,
      );
    },
  );

  it('does not revive or modify a companion from a late detail response after disconnect', async () => {
    const d = did();
    const bot = session('late-companion', { source: 'bot', model: 'gpt-6-astra' });
    const detail = deferred<Session>();
    remoteProjectsStore.mergeDeviceSessions(d, 'MacBook', [bot]);
    invoke.mockImplementation(async (_device, channel) =>
      channel === 'local-db:sessions:list' ? [] : detail.promise,
    );
    const refresh = refreshRemoteDeviceSessions(d);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    remoteProjectsStore.markDeviceDisconnected(d);
    detail.resolve({ ...bot, model: 'stale-model' });
    await expect(refresh).resolves.toBe('superseded');
    expect(remoteProjectsStore.getDeviceSessions(d)[0]).toMatchObject({
      model: 'gpt-6-astra',
      deviceLinkConnectionStatus: 'disconnected',
    });
  });

  it('does not overwrite a live model switch with an older companion detail response', async () => {
    const d = did();
    const bot = session('switching-companion', { source: 'bot', model: 'old-model' });
    const detail = deferred<Session>();
    remoteProjectsStore.mergeDeviceSessions(d, 'MacBook', [bot]);
    invoke.mockImplementation(async (_device, channel) =>
      channel === 'local-db:sessions:list' ? [] : detail.promise,
    );
    const refresh = refreshRemoteDeviceSessions(d);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    remoteProjectsStore.applyPatch(d, bot.id, { model: 'gpt-6-astra', agentKind: 'codex' });
    detail.resolve(bot);
    await refresh;
    expect(remoteProjectsStore.getDeviceSessions(d)[0]).toMatchObject({
      model: 'gpt-6-astra',
      agentKind: 'codex',
    });
  });

  it('被控端 DB 未就绪:重试两次后成功 → 会话出现在控制端', async () => {
    const d = did();
    invoke
      .mockRejectedValueOnce(new Error('DbClient not ready'))
      .mockRejectedValueOnce(new Error('DbClient not ready'))
      .mockResolvedValueOnce([session('s1'), session('s2')]);

    await refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep });

    expect(invoke).toHaveBeenCalledTimes(3);
    const ids = remoteProjectsStore.getMergedRemoteSessions().map((s) => s.id);
    expect(ids).toContain('s1');
    expect(ids).toContain('s2');
  });

  it('永久错误(REMOTE_DISABLED)→ 不重试,立即放弃(返回 gave-up)', async () => {
    const d = did();
    invoke.mockRejectedValue(new Error('[REMOTE_DISABLED] remote control disabled'));
    await expect(refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep })).resolves.toBe(
      'gave-up',
    );
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(remoteProjectsStore.getMergedRemoteSessions()).toHaveLength(0);
  });

  it('非数组响应不得冒充成功或权威空列表', async () => {
    const d = did();
    invoke.mockResolvedValueOnce(null);

    await expect(refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep })).resolves.toBe(
      'gave-up',
    );
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(remoteProjectsStore.hasDevice(d)).toBe(false);
  });

  it('空数组是权威空任务列表并正常发布', async () => {
    const d = did();
    invoke.mockResolvedValueOnce([]);

    await expect(refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep })).resolves.toBe('ok');

    expect(remoteProjectsStore.hasDevice(d)).toBe(true);
    expect(remoteProjectsStore.getDeviceSessions(d)).toEqual([]);
  });

  it('接受旧端最低任务列表形状，不强制要求新版附加字段', async () => {
    const d = did();
    invoke.mockResolvedValueOnce([legacyMinimalSession('legacy')]);

    await expect(refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep })).resolves.toBe('ok');

    expect(remoteProjectsStore.getDeviceSessions(d)).toEqual([
      expect.objectContaining({ id: 'legacy', title: 'legacy', status: 'active' }),
    ]);
  });

  it('数组混入非法会话时整份失败，保留旧 shard 且不部分应用', async () => {
    const d = did();
    remoteProjectsStore.setDeviceSessions(d, 'Mac B', [session('existing')]);
    invoke.mockResolvedValueOnce([session('fresh'), null]);

    await expect(refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep })).resolves.toBe(
      'gave-up',
    );
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(remoteProjectsStore.getDeviceSessions(d).map((item) => item.id)).toEqual(['existing']);
  });

  it('active 列表混入非 active 会话时按协议损坏处理', async () => {
    const d = did();
    remoteProjectsStore.setDeviceSessions(d, 'Mac B', [session('existing')]);
    invoke.mockResolvedValueOnce([session('archived', { status: 'archived' })]);

    await expect(refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep })).resolves.toBe(
      'gave-up',
    );
    expect(remoteProjectsStore.getDeviceSessions(d).map((item) => item.id)).toEqual(['existing']);
  });

  it('损坏的满窗口响应不会触发 sessions:get 补查或改写旧 shard', async () => {
    const d = did();
    remoteProjectsStore.setDeviceSessions(d, 'Mac B', [session('outside-window')]);
    const malformed = [
      ...Array.from({ length: 199 }, (_, index) => session(`recent-${index}`)),
      null,
    ];
    invoke.mockResolvedValueOnce(malformed);

    await expect(refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep })).resolves.toBe(
      'gave-up',
    );

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(remoteProjectsStore.getDeviceSessions(d).map((item) => item.id)).toEqual([
      'outside-window',
    ]);
  });

  it('访问被撤销(DEVICE_LINK_ACCESS_REVOKED)→ 不重试,返回 revoked(调用方据此 handleRevoked)', async () => {
    const d = did();
    invoke.mockRejectedValue(new Error('[DEVICE_LINK_ACCESS_REVOKED] revoked'));
    await expect(refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep })).resolves.toBe(
      'revoked',
    );
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(remoteProjectsStore.getMergedRemoteSessions()).toHaveLength(0);
  });

  it('超时类失败只额外重试 1 次:每次都吃满隧道超时,不许按完整预算连打 6 个', async () => {
    const d = did();
    invoke.mockRejectedValue(new Error('[DEVICE_LINK_TIMEOUT] no invoke-result within 12000ms'));
    await expect(refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep })).resolves.toBe(
      'gave-up',
    );
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('超时账本独立:一次超时不吞掉快速失败瞬态错误的完整预算', async () => {
    const d = did();
    invoke
      .mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] no invoke-result within 12000ms'))
      .mockRejectedValueOnce(new Error('DbClient not ready'))
      .mockRejectedValueOnce(new Error('DbClient not ready'))
      .mockResolvedValueOnce([session('s1')]);
    await expect(refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep })).resolves.toBe('ok');
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  it('熔断快速失败(DEVICE_LINK_DEVICE_UNRESPONSIVE)→ 不重试,立即放弃', async () => {
    const d = did();
    invoke.mockRejectedValue(
      new Error('[DEVICE_LINK_DEVICE_UNRESPONSIVE] target device is unresponsive (circuit open)'),
    );
    await expect(refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep })).resolves.toBe(
      'gave-up',
    );
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('重试耗尽 → 放弃,不抛(返回 gave-up,尝试次数 = maxAttempts)', async () => {
    const d = did();
    invoke.mockRejectedValue(new Error('DbClient not ready'));
    await expect(
      refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep, maxAttempts: 4 }),
    ).resolves.toBe('gave-up');
    expect(invoke).toHaveBeenCalledTimes(4);
    expect(remoteProjectsStore.getMergedRemoteSessions()).toHaveLength(0);
  });

  it('首次即成功 → 不重试', async () => {
    const d = did();
    invoke.mockResolvedValueOnce([session('only')]);
    await refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(remoteProjectsStore.getMergedRemoteSessions().map((s) => s.id)).toContain('only');
  });

  it('断连使在途快照失效 → 返回 superseded，不冒充终态请求失败', async () => {
    const d = did();
    const snapshot = deferred<Session[]>();
    invoke.mockReturnValueOnce(snapshot.promise);

    const refresh = refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep });
    remoteProjectsStore.markAllDisconnected();
    snapshot.resolve([session('stale')]);

    await expect(refresh).resolves.toBe('superseded');
    expect(remoteProjectsStore.getMergedRemoteSessions()).toHaveLength(0);
  });

  it('does not restore deleted tags from a first snapshot overtaken by a catalog push', async () => {
    const d = did();
    const snapshot = deferred<Session[]>();
    invoke.mockReturnValueOnce(snapshot.promise);
    const refresh = refreshRemoteDeviceSessions(d, 'Mac', { sleep: noSleep });
    remoteProjectsStore.applyTagCatalog(d, []);
    snapshot.resolve([session('task', { tags: [{
      id: 'old', name: 'Deleted', color: 'red', favoriteOrder: 0, revision: 1,
    }] })]);
    await expect(refresh).resolves.toBe('superseded');
    expect(remoteProjectsStore.getDeviceSessions(d)).toHaveLength(0);
    invoke.mockResolvedValueOnce([session('task', { tags: [] })]);
    await expect(refreshRemoteDeviceSessions(d, 'Mac', { sleep: noSleep })).resolves.toBe('ok');
    expect(remoteProjectsStore.getDeviceSessions(d)).toMatchObject([{ id: 'task', tags: [] }]);
  });

  it('首拉 active 列表时要求被控端补齐置顶,避免旧置顶被 200 条窗口截掉', async () => {
    const d = did();
    invoke.mockResolvedValueOnce([
      session('recent-1'),
      session('recent-2'),
      session('old-pinned-1'),
      session('old-pinned-2'),
    ]);

    await refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep });

    expect(invoke).toHaveBeenCalledWith(d, 'local-db:sessions:list', [
      200,
      'active',
      { includePinned: true, fresh: true },
    ], { background: false });
    expect(remoteProjectsStore.getMergedRemoteSessions().map((s) => s.id)).toEqual([
      'recent-1',
      'recent-2',
      'old-pinned-1',
      'old-pinned-2',
    ]);
  });

  it('按需读取 archived 桶并保留既有 active 桶', async () => {
    const d = did();
    remoteProjectsStore.setDeviceSessions(d, 'Mac B', [session('active-1')], 'active');
    invoke.mockResolvedValueOnce([session('archived-1', { status: 'archived' })]);

    await expect(
      refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep, status: 'archived' }),
    ).resolves.toBe('ok');

    expect(invoke).toHaveBeenCalledWith(d, 'local-db:sessions:list', [
      1000,
      'archived',
      { includePinned: true, fresh: true },
    ], { background: true });
    expect(remoteProjectsStore.getDeviceSessions(d, 'active').map((s) => s.id)).toEqual([
      'active-1',
    ]);
    expect(remoteProjectsStore.getDeviceSessions(d, 'archived').map((s) => s.id)).toEqual([
      'archived-1',
    ]);
  });

  it('archived 列表混入 active 会话时按协议损坏处理且不覆盖 active 桶', async () => {
    const d = did();
    remoteProjectsStore.setDeviceSessions(d, 'Mac B', [session('active-1')], 'active');
    invoke.mockResolvedValueOnce([session('wrong-active')]);

    await expect(
      refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep, status: 'archived' }),
    ).resolves.toBe('gave-up');

    expect(remoteProjectsStore.getDeviceSessions(d, 'active').map((s) => s.id)).toEqual([
      'active-1',
    ]);
    expect(remoteProjectsStore.hasLoadedSessionStatus(d, 'archived')).toBe(false);
  });

  it('同设备 active 与 archived 请求使用独立单飞和 epoch', async () => {
    const d = did();
    const activeSnapshot = deferred<Session[]>();
    const archivedSnapshot = deferred<Session[]>();
    invoke.mockImplementation(async (_deviceId, _channel, args) => {
      return args[1] === 'archived' ? archivedSnapshot.promise : activeSnapshot.promise;
    });

    const activeRefresh = refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep });
    const archivedRefresh = refreshRemoteDeviceSessions(d, 'Mac B', {
      sleep: noSleep,
      status: 'archived',
    });
    archivedSnapshot.resolve([session('archived-1', { status: 'archived' })]);
    activeSnapshot.resolve([session('active-1')]);

    await expect(Promise.all([activeRefresh, archivedRefresh])).resolves.toEqual(['ok', 'ok']);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(remoteProjectsStore.getMergedRemoteSessions().map((s) => s.id)).toEqual([
      'active-1',
      'archived-1',
    ]);
  });

  it('archived 使用 1000 条产品窗口，保留第 201 条之后的有效任务并清理陈旧缓存', async () => {
    const d = did();
    const archived = Array.from({ length: 250 }, (_, index) =>
      session(`archived-recent-${index}`, { status: 'archived' }),
    );
    remoteProjectsStore.setDeviceSessions(
      d,
      'Mac B',
      [session('stale-outside-window', { status: 'archived' })],
      'archived',
    );
    invoke.mockResolvedValueOnce(archived);

    await refreshRemoteDeviceSessions(d, 'Mac B', {
      sleep: noSleep,
      snapshotMode: 'merge',
      status: 'archived',
    });

    const archivedIds = remoteProjectsStore.getDeviceSessions(d, 'archived').map((item) => item.id);
    expect(archivedIds).toHaveLength(250);
    expect(archivedIds).toContain('archived-recent-200');
    expect(archivedIds).toContain('archived-recent-249');
    expect(archivedIds).not.toContain('stale-outside-window');
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith(d, 'local-db:sessions:list', [
      1000,
      'archived',
      { includePinned: true, fresh: true },
    ], { background: true });
  });

  it('周期有界快照更新命中行但保留 200 条窗口外的有效会话', async () => {
    const d = did();
    const recent = Array.from({ length: 200 }, (_, index) =>
      session(`recent-${index}`, index === 0 ? { title: 'new' } : {}),
    );
    remoteProjectsStore.setDeviceSessions(d, 'Mac B', [
      session('recent-0', { title: 'old' }),
      session('outside-window'),
    ]);
    invoke
      .mockResolvedValueOnce(recent)
      .mockResolvedValueOnce(session('outside-window', { status: 'active' }));

    await refreshRemoteDeviceSessions(d, 'Mac B', {
      sleep: noSleep,
      snapshotMode: 'merge',
    });

    const merged = remoteProjectsStore.getMergedRemoteSessions();
    expect(merged).toHaveLength(201);
    expect(merged.map((s) => s.id)).toContain('outside-window');
    expect(merged[0].title).toBe('new');
    expect(invoke).toHaveBeenNthCalledWith(2, d, 'local-db:sessions:get', [
      'outside-window',
      DEVICE_LINK_RECONCILIATION_PROBE_MARKER,
    ]);
  });

  it('默认事件重拉也按有界快照 merge，保留 200 条窗口外的有效会话', async () => {
    const d = did();
    const recent = Array.from({ length: 200 }, (_, index) => session(`recent-${index}`));
    remoteProjectsStore.setDeviceSessions(d, 'Mac B', [session('outside-window')]);
    invoke
      .mockResolvedValueOnce(recent)
      .mockResolvedValueOnce(session('outside-window', { status: 'active' }));

    await refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep });

    expect(remoteProjectsStore.getMergedRemoteSessions()).toHaveLength(201);
    expect(remoteProjectsStore.getMergedRemoteSessions().map((s) => s.id)).toContain(
      'outside-window',
    );
  });

  it('周期快照未满 200 条时视为完整 active 集合并清理缺席行', async () => {
    const d = did();
    remoteProjectsStore.setDeviceSessions(d, 'Mac B', [
      session('fresh'),
      session('stale-archived'),
    ]);
    applyRemoteSessionActivity(d, {
      sessionId: 'stale-archived',
      phase: 'running',
      compactDetail: 'still running',
    });
    invoke.mockResolvedValueOnce([session('fresh')]);

    await refreshRemoteDeviceSessions(d, 'Mac B', {
      sleep: noSleep,
      snapshotMode: 'merge',
    });

    expect(remoteProjectsStore.getMergedRemoteSessions().map((s) => s.id)).toEqual(['fresh']);
    expect(getRemoteSessionActivity('stale-archived', d)).toBeUndefined();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('周期满窗口用既有 sessions:get 有界补查并把已归档的窗口外行迁入归档桶', async () => {
    const d = did();
    const recent = Array.from({ length: 200 }, (_, index) => session(`recent-${index}`));
    remoteProjectsStore.setDeviceSessions(d, 'Mac B', [session('stale-archived')]);
    applyRemoteSessionActivity(d, {
      sessionId: 'stale-archived',
      phase: 'running',
      compactDetail: 'still running',
    });
    invoke
      .mockResolvedValueOnce(recent)
      .mockResolvedValueOnce(session('stale-archived', { status: 'archived' }));

    await refreshRemoteDeviceSessions(d, 'Mac B', {
      sleep: noSleep,
      snapshotMode: 'merge',
    });

    expect(remoteProjectsStore.getMergedRemoteSessions()).toHaveLength(201);
    expect(remoteProjectsStore.getDeviceSessions(d, 'active').map((s) => s.id)).not.toContain(
      'stale-archived',
    );
    expect(remoteProjectsStore.getDeviceSessions(d, 'archived')).toEqual([
      expect.objectContaining({ id: 'stale-archived', status: 'archived' }),
    ]);
    expect(getRemoteSessionActivity('stale-archived', d)).toBeUndefined();
  });

  it('周期满窗口补查 active 行时回填窗口外会话的权威元数据', async () => {
    const d = did();
    const recent = Array.from({ length: 200 }, (_, index) => session(`recent-${index}`));
    remoteProjectsStore.setDeviceSessions(d, 'Mac B', [
      session('outside-window', { title: 'old', pinnedAt: '2026-01-01T00:00:00.000Z' }),
    ]);
    invoke
      .mockResolvedValueOnce(recent)
      .mockResolvedValueOnce(
        session('outside-window', { status: 'active', title: 'new', pinnedAt: null }),
      );

    await refreshRemoteDeviceSessions(d, 'Mac B', {
      sleep: noSleep,
      snapshotMode: 'merge',
    });

    expect(remoteProjectsStore.getDeviceSessions(d).find((s) => s.id === 'outside-window')).toEqual(
      expect.objectContaining({ title: 'new', pinnedAt: null }),
    );
  });

  it('周期满窗口每轮最多补查 8 个缺席缓存 id', async () => {
    const d = did();
    const recent = Array.from({ length: 200 }, (_, index) => session(`recent-${index}`));
    const outside = Array.from({ length: 12 }, (_, index) => session(`outside-${index}`));
    remoteProjectsStore.setDeviceSessions(d, 'Mac B', outside);
    invoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'local-db:sessions:list') return recent;
      return session(String(args[0]), { status: 'active' });
    });

    await refreshRemoteDeviceSessions(d, 'Mac B', {
      sleep: noSleep,
      snapshotMode: 'merge',
    });

    const probes = invoke.mock.calls.filter(([, channel]) => channel === 'local-db:sessions:get');
    expect(probes).toHaveLength(8);
    expect(remoteProjectsStore.getMergedRemoteSessions()).toHaveLength(212);
  });

  it('周期满窗口的相邻补查批次按 8 条推进，不重复检查上一批', async () => {
    const d = did();
    const recent = Array.from({ length: 200 }, (_, index) => session(`recent-${index}`));
    const outside = Array.from({ length: 20 }, (_, index) => session(`outside-${index}`));
    remoteProjectsStore.setDeviceSessions(d, 'Mac B', outside);
    invoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'local-db:sessions:list') return recent;
      return session(String(args[0]), { status: 'active' });
    });

    await refreshRemoteDeviceSessions(d, 'Mac B', {
      sleep: noSleep,
      snapshotMode: 'merge',
    });
    const firstProbeIds = invoke.mock.calls
      .filter(([, channel]) => channel === 'local-db:sessions:get')
      .map(([, , args]) => String(args[0]));

    invoke.mockClear();
    await refreshRemoteDeviceSessions(d, 'Mac B', {
      sleep: noSleep,
      snapshotMode: 'merge',
    });
    const secondProbeIds = invoke.mock.calls
      .filter(([, channel]) => channel === 'local-db:sessions:get')
      .map(([, , args]) => String(args[0]));

    expect(firstProbeIds).toHaveLength(8);
    expect(secondProbeIds).toHaveLength(8);
    expect(firstProbeIds).toEqual(outside.slice(0, 8).map((item) => item.id));
    expect(secondProbeIds).toEqual(outside.slice(8, 16).map((item) => item.id));
  });

  it('前一批移除终态行后，下一批仍从原队列的紧邻候选继续', async () => {
    const d = did();
    const recent = Array.from({ length: 200 }, (_, index) => session(`recent-${index}`));
    const outside = Array.from({ length: 20 }, (_, index) => session(`outside-${index}`));
    remoteProjectsStore.setDeviceSessions(d, 'Mac B', outside);
    invoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'local-db:sessions:list') return recent;
      const sessionId = String(args[0]);
      return session(sessionId, {
        status: sessionId === 'outside-0' || sessionId === 'outside-1' ? 'archived' : 'active',
      });
    });

    await refreshRemoteDeviceSessions(d, 'Mac B', {
      sleep: noSleep,
      snapshotMode: 'merge',
    });
    invoke.mockClear();

    await refreshRemoteDeviceSessions(d, 'Mac B', {
      sleep: noSleep,
      snapshotMode: 'merge',
    });
    const secondProbeIds = invoke.mock.calls
      .filter(([, channel]) => channel === 'local-db:sessions:get')
      .map(([, , args]) => String(args[0]));

    expect(secondProbeIds).toEqual(outside.slice(8, 16).map((item) => item.id));
  });

  it('同设备并发重拉合并为单飞执行,期间新触发只补跑一次', async () => {
    const d = did();
    invoke.mockResolvedValueOnce([session('old')]).mockResolvedValueOnce([session('fresh')]);

    const first = refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep });
    const second = refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep });
    await expect(Promise.all([first, second])).resolves.toEqual(['ok', 'ok']);

    expect(invoke).toHaveBeenCalledTimes(2);
    expect(remoteProjectsStore.getMergedRemoteSessions().map((s) => s.id)).toEqual(['fresh']);
  });

  it('慢周期 merge 在途时忽略后续周期 tick，不 bump epoch 自取消', async () => {
    const d = did();
    const snapshot = deferred<Session[]>();
    invoke.mockReturnValueOnce(snapshot.promise);

    const first = refreshRemoteDeviceSessions(d, 'Mac B', {
      sleep: noSleep,
      snapshotMode: 'merge',
      coalescingMode: 'weak',
    });
    const second = refreshRemoteDeviceSessions(d, 'Mac B', {
      sleep: noSleep,
      snapshotMode: 'merge',
      coalescingMode: 'weak',
    });

    snapshot.resolve([session('slow-but-valid')]);
    await expect(Promise.all([first, second])).resolves.toEqual(['ok', 'ok']);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(remoteProjectsStore.getMergedRemoteSessions().map((s) => s.id)).toEqual([
      'slow-but-valid',
    ]);
  });

  it('事件重拉传 fresh，周期 tick 不传', async () => {
    const d = did();
    invoke.mockResolvedValue([]);

    await refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep });
    expect(invoke).toHaveBeenCalledWith(d, 'local-db:sessions:list', [
      200,
      'active',
      { includePinned: true, fresh: true },
    ], { background: false });

    invoke.mockClear();
    invoke.mockResolvedValue([]);
    await refreshRemoteDeviceSessions(d, 'Mac B', {
      sleep: noSleep,
      coalescingMode: 'weak',
    });
    expect(invoke).toHaveBeenCalledWith(d, 'local-db:sessions:list', [
      200,
      'active',
      { includePinned: true },
    ], { background: true });
  });

  it('同设备补跑排队时立即作废当前 snapshot,避免旧结果短暂覆盖 push 状态', async () => {
    const d = did();
    const firstSnapshot = deferred<Session[]>();
    const secondSnapshot = deferred<Session[]>();
    const secondStarted = deferred<void>();
    invoke.mockReturnValueOnce(firstSnapshot.promise).mockImplementationOnce(() => {
      secondStarted.resolve();
      return secondSnapshot.promise;
    });

    const first = refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep });
    const second = refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep });

    firstSnapshot.resolve([session('old')]);
    await secondStarted.promise;
    expect(remoteProjectsStore.getMergedRemoteSessions()).toHaveLength(0);

    secondSnapshot.resolve([session('fresh')]);
    await expect(Promise.all([first, second])).resolves.toEqual(['ok', 'ok']);
    expect(remoteProjectsStore.getMergedRemoteSessions().map((s) => s.id)).toEqual(['fresh']);
  });

  it('事件型 refresh 排在弱周期 merge 后时保持强语义补跑', async () => {
    const d = did();
    remoteProjectsStore.setDeviceSessions(d, 'Mac B', [session('outside-window')]);
    const periodicSnapshot = deferred<Session[]>();
    const replacementSnapshot = deferred<Session[]>();
    const replacementStarted = deferred<void>();
    invoke.mockReturnValueOnce(periodicSnapshot.promise).mockImplementationOnce(() => {
      replacementStarted.resolve();
      return replacementSnapshot.promise;
    });

    const periodic = refreshRemoteDeviceSessions(d, 'Mac B', {
      sleep: noSleep,
      snapshotMode: 'merge',
      coalescingMode: 'weak',
    });
    const bootstrap = refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep });

    periodicSnapshot.resolve([session('stale')]);
    await replacementStarted.promise;
    replacementSnapshot.resolve([session('fresh')]);

    await expect(Promise.all([periodic, bootstrap])).resolves.toEqual(['ok', 'ok']);
    expect(remoteProjectsStore.getMergedRemoteSessions().map((s) => s.id)).toEqual(['fresh']);
    expect(invoke.mock.calls[1]?.[2]).toEqual([
      200,
      'active',
      { includePinned: true, fresh: true },
    ]);
    expect(invoke.mock.calls[1]?.[3]).toEqual({ background: false });
  });

  it('事件型 refresh 在途时弱周期 tick 直接复用，不补跑也不取消当前请求', async () => {
    const d = did();
    remoteProjectsStore.setDeviceSessions(d, 'Mac B', [session('outside-window')]);
    const bootstrapSnapshot = deferred<Session[]>();
    invoke.mockReturnValueOnce(bootstrapSnapshot.promise);

    const bootstrap = refreshRemoteDeviceSessions(d, 'Mac B', { sleep: noSleep });
    const periodic = refreshRemoteDeviceSessions(d, 'Mac B', {
      sleep: noSleep,
      snapshotMode: 'merge',
      coalescingMode: 'weak',
    });

    bootstrapSnapshot.resolve([session('fresh')]);

    await expect(Promise.all([bootstrap, periodic])).resolves.toEqual(['ok', 'ok']);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(remoteProjectsStore.getMergedRemoteSessions().map((s) => s.id)).toEqual(['fresh']);
  });
});

describe('queued refresh cancellation', () => {
  it.each(['disconnect', 'disconnect-all', 'remove', 'clear'] as const)(
    'does not revive a queued refresh after %s; another target in the same controller still works',
    async (action) => {
      const device = did();
      const otherTarget = did();
      remoteProjectsStore.setDeviceSessions(device, 'Remote', [session('cached')]);
      const pending = deferred<Session[]>();
      invoke.mockReturnValueOnce(pending.promise).mockResolvedValue([]);
      const first = refreshRemoteDeviceSessions(device, 'Remote', { sleep: noSleep });
      const queued = refreshRemoteDeviceSessions(device, 'Remote', { sleep: noSleep });
      if (action === 'disconnect') remoteProjectsStore.markDeviceDisconnected(device);
      if (action === 'disconnect-all') remoteProjectsStore.markAllDisconnected();
      if (action === 'remove') remoteProjectsStore.removeDevice(device);
      if (action === 'clear') remoteProjectsStore.clear();
      await expect(refreshRemoteDeviceSessions(otherTarget)).resolves.toBe('ok');
      pending.resolve([session('stale')]);
      await expect(Promise.all([first, queued])).resolves.toEqual(['superseded', 'superseded']);
      expect(invoke.mock.calls.filter(([peer]) => peer === device)).toHaveLength(1);
      expect(remoteProjectsStore.getDeviceIds()).not.toContain(device);
      expect(remoteProjectsStore.getDeviceIds()).toContain(otherTarget);
    },
  );

  it('accepts a new refresh after reconnect while the stale read is still in flight', async () => {
    const device = did();
    const pending = deferred<Session[]>();
    invoke.mockReturnValueOnce(pending.promise).mockResolvedValue([session('fresh')]);
    const first = refreshRemoteDeviceSessions(device, 'Remote', { sleep: noSleep });
    const queued = refreshRemoteDeviceSessions(device, 'Remote', { sleep: noSleep });
    remoteProjectsStore.markDeviceDisconnected(device);
    const reconnected = refreshRemoteDeviceSessions(device, 'Remote', { sleep: noSleep });
    expect(invoke).toHaveBeenCalledTimes(1);
    pending.resolve([session('stale')]);
    await expect(Promise.all([first, queued, reconnected])).resolves.toEqual(['superseded', 'superseded', 'ok']);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(remoteProjectsStore.getDeviceSessions(device).map((s) => s.id)).toEqual(['fresh']);
  });
});

describe('remote schedule mirror', () => {
  const snapshot = (readAt?: number) => ({ runs: [{
    sessionId: 'schedule-session', runId: 'run', scheduleId: 'auto', scheduleName: 'auto',
    scheduleStatus: 'active', status: 'failed', firedAt: 1, readAt,
  }], inflightRunIds: [], inflightPolicies: [] });
  it('bootstraps remote unread and refreshes only metadata on read', async () => {
    const device = did();
    invoke.mockResolvedValueOnce([session('schedule-session')]).mockResolvedValueOnce(snapshot());
    await refreshRemoteDeviceSessions(device, 'Remote', { scope: 'both' });
    expect(remoteProjectsStore.getSessionScheduleInfo('schedule-session')).toMatchObject({ hasUnreadFailedRun: true });
    invoke.mockClear().mockResolvedValue(snapshot(10));
    await refreshRemoteDeviceSessions(device, undefined, { scope: 'schedule' });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenCalledWith(device, 'maker:schedule:list-sidebar-index-runs', []);
    expect(remoteProjectsStore.getSessionScheduleInfo('schedule-session')).toMatchObject({ hasUnreadFailedRun: false });
  });
  it('discards a late response after disconnect and keeps the existing mirror on failure', async () => {
    const device = did();
    invoke.mockResolvedValueOnce([session('schedule-session')]).mockResolvedValueOnce(snapshot());
    await refreshRemoteDeviceSessions(device, 'Remote', { scope: 'both' });
    invoke.mockRejectedValueOnce(new Error('channel not allowed'));
    await refreshRemoteDeviceSessions(device, undefined, { scope: 'schedule', maxAttempts: 1 });
    expect(remoteProjectsStore.getSessionScheduleInfo('schedule-session')?.hasUnreadFailedRun).toBe(true);
    const pending = deferred<unknown>();
    invoke.mockReturnValueOnce(pending.promise);
    const refresh = refreshRemoteDeviceSessions(device, undefined, { scope: 'schedule' });
    remoteProjectsStore.clear();
    pending.resolve(snapshot(10));
    expect(await refresh).toBe('superseded');
    expect(remoteProjectsStore.getSessionScheduleInfo('schedule-session')).toBeUndefined();
  });

  it('keeps schedule refresh alive across applyTagCatalog and concurrent sessions:list without swallowing index errors', async () => {
    const device = did();
    remoteProjectsStore.setDeviceSessions(device, 'Remote', [session('schedule-session')]);
    const sessionsPending = deferred<Session[]>();
    const schedulePending = deferred<unknown>();
    invoke.mockImplementation((_peer: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return sessionsPending.promise;
      if (channel === 'maker:schedule:list-sidebar-index-runs') return schedulePending.promise;
      if (channel === 'maker:schedule:list') return Promise.resolve([]);
      return Promise.resolve([]);
    });

    const sessionsRefresh = refreshRemoteDeviceSessions(device, 'Remote', { scope: 'sessions', sleep: noSleep });
    const scheduleRefresh = refreshRemoteDeviceSessions(device, undefined, { scope: 'schedule', sleep: noSleep });

    remoteProjectsStore.applyTagCatalog(device, []);
    schedulePending.resolve(snapshot(10));
    sessionsPending.resolve([session('schedule-session')]);

    expect(await scheduleRefresh).toBe('ok');
    expect(await sessionsRefresh).toBe('superseded');
    expect(remoteProjectsStore.getSessionScheduleInfo('schedule-session')?.hasUnreadFailedRun).toBe(false);

    const sessionsPending2 = deferred<Session[]>();
    invoke.mockImplementation((_peer: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return sessionsPending2.promise;
      if (channel === 'maker:schedule:list-sidebar-index-runs') return Promise.reject(new Error('index boom'));
      return Promise.resolve([]);
    });
    const sessions2 = refreshRemoteDeviceSessions(device, 'Remote', { scope: 'sessions', sleep: noSleep });
    const schedule2 = refreshRemoteDeviceSessions(device, undefined, { scope: 'schedule', maxAttempts: 1, sleep: noSleep });
    expect(await schedule2).toBe('gave-up');
    sessionsPending2.resolve([session('schedule-session')]);
    expect(await sessions2).toBe('ok');
  });

  it('commits remote schedule index in one round-trip and fails closed on disconnect', async () => {
    const device = did();
    remoteProjectsStore.setDeviceSessions(device, 'Remote', [session('schedule-session')]);
    invoke.mockResolvedValueOnce(snapshot(20));

    const synced = await readAndSyncRemoteScheduleIndex(device);
    expect(synced.status).toBe('ok');
    if (synced.status === 'ok') {
      expect(synced.index.get('schedule-session')?.hasUnreadFailedRun).toBe(false);
    }
    expect(remoteProjectsStore.getSessionScheduleInfo('schedule-session')?.hasUnreadFailedRun).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith(device, 'maker:schedule:list-sidebar-index-runs', [], { background: false });

    const pending = deferred<unknown>();
    invoke.mockReturnValueOnce(pending.promise);
    const midDisconnect = readAndSyncRemoteScheduleIndex(device);
    remoteProjectsStore.markDeviceDisconnected(device);
    pending.resolve(snapshot(30));
    expect(await midDisconnect).toEqual({ status: 'superseded' });
  });

  it('retries fast DEVICE_LINK_BUSY on foreground schedule reads without retrying slow timeouts or expirations', async () => {
    vi.useFakeTimers();
    try {
      const device = did();
      remoteProjectsStore.setDeviceSessions(device, 'Remote', [session('schedule-session')]);
      invoke
        .mockRejectedValueOnce(new Error('[DEVICE_LINK_BUSY] local remote invoke queue is full'))
        .mockResolvedValueOnce(snapshot(20));

      const recovered = readAndSyncRemoteScheduleIndex(device);
      await vi.advanceTimersByTimeAsync(250);
      await expect(recovered).resolves.toMatchObject({ status: 'ok' });
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(invoke).toHaveBeenNthCalledWith(1, device, 'maker:schedule:list-sidebar-index-runs', [], { background: false });
      expect(invoke).toHaveBeenNthCalledWith(2, device, 'maker:schedule:list-sidebar-index-runs', [], { background: false });

      invoke.mockClear();
      invoke.mockRejectedValueOnce(new Error('[DEVICE_LINK_BUSY] remote invoke expired before dispatch'));
      await expect(readAndSyncRemoteScheduleIndex(device)).rejects.toThrow('expired before dispatch');
      expect(invoke).toHaveBeenCalledTimes(1);

      invoke.mockClear();
      invoke.mockRejectedValueOnce(new Error('[DEVICE_LINK_BUSY] invoke expired before session dispatch'));
      await expect(readAndSyncRemoteScheduleIndex(device)).rejects.toThrow('expired before session dispatch');
      expect(invoke).toHaveBeenCalledTimes(1);

      invoke.mockClear();
      invoke.mockRejectedValueOnce(new Error('[DEVICE_LINK_BUSY] relay authentication timed out before socket write'));
      await expect(readAndSyncRemoteScheduleIndex(device)).rejects.toThrow('timed out before socket write');
      expect(invoke).toHaveBeenCalledTimes(1);

      invoke.mockClear();
      invoke.mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] no invoke-result within 30000ms'));
      await expect(readAndSyncRemoteScheduleIndex(device)).rejects.toThrow('DEVICE_LINK_TIMEOUT');
      expect(invoke).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the foreground timeout cap when it joins an existing schedule refresh', async () => {
    const device = did();
    invoke.mockRejectedValue(new Error('[DEVICE_LINK_TIMEOUT] no invoke-result within 30000ms'));

    const backgroundRefresh = refreshRemoteDeviceSessions(device, undefined, {
      scope: 'schedule',
      background: true,
      maxAttempts: 1,
      sleep: noSleep,
    });
    const foregroundRead = readAndSyncRemoteScheduleIndex(device);

    await expect(backgroundRefresh).resolves.toBe('gave-up');
    await expect(foregroundRead).rejects.toThrow('DEVICE_LINK_TIMEOUT');
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:schedule:list-sidebar-index-runs')).toHaveLength(2);
  });

  it('keeps an ordinary schedule refresh on its lane when a background poll joins', async () => {
    const device = did();
    remoteProjectsStore.setDeviceSessions(device, 'Remote', [session('schedule-session')]);
    const sleepStarted = deferred<void>();
    const sleepGate = deferred<void>();
    let indexCalls = 0;
    invoke.mockImplementation((_deviceId, channel) => {
      if (channel === 'maker:schedule:list-sidebar-index-runs') {
        indexCalls++;
        return indexCalls === 1
          ? Promise.reject(new Error('[DEVICE_LINK_BUSY] local remote invoke queue is full'))
          : Promise.resolve(snapshot(20));
      }
      return Promise.resolve([]);
    });
    const sleep = async () => {
      sleepStarted.resolve();
      await sleepGate.promise;
    };

    const ordinary = refreshRemoteDeviceSessions(device, undefined, {
      scope: 'schedule',
      maxAttempts: 6,
      sleep,
    });
    await sleepStarted.promise;
    const background = refreshRemoteDeviceSessions(device, undefined, {
      scope: 'schedule',
      background: true,
      maxAttempts: 1,
      sleep,
    });
    sleepGate.resolve();

    await expect(ordinary).resolves.toBe('ok');
    await expect(background).resolves.toBe('ok');
    const indexReads = invoke.mock.calls.filter(([, channel]) => channel === 'maker:schedule:list-sidebar-index-runs');
    expect(indexReads.length).toBeGreaterThan(1);
    expect(indexReads.every((call) => call[3] === undefined)).toBe(true);
  });

  it('keeps the foreground retry budget while preserving bindings when it joins an existing refresh', async () => {
    const device = did();
    const binding = { id: 'binding', name: 'Daily', targetSessionId: 'schedule-session', status: 'active', cronExpr: '* * * * *' };
    remoteProjectsStore.setDeviceSessions(device, 'Remote', [session('schedule-session')]);
    invoke.mockRejectedValue(new Error('[DEVICE_LINK_BUSY] local remote invoke queue is full'));

    const backgroundRefresh = refreshRemoteDeviceSessions(device, undefined, {
      scope: 'schedule',
      background: true,
      maxAttempts: 6,
      sleep: noSleep,
    });
    const foregroundRead = readAndSyncRemoteScheduleIndex(device);

    await expect(backgroundRefresh).resolves.toBe('gave-up');
    await expect(foregroundRead).rejects.toThrow('DEVICE_LINK_BUSY');
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:schedule:list-sidebar-index-runs')).toHaveLength(4);
    expect(invoke.mock.calls.some(([, channel]) => channel === 'maker:schedule:list')).toBe(true);
  });

  it('fetches bindings in a follow-up refresh when a notification joins a foreground index read', async () => {
    const device = did();
    remoteProjectsStore.setDeviceSessions(device, 'Remote', [session('schedule-session')]);
    const indexPending = deferred<unknown>();
    const bindingPending = deferred<unknown>();
    const binding = { id: 'binding', name: 'Daily', targetSessionId: 'schedule-session', status: 'active', cronExpr: '* * * * *' };
    let indexCalls = 0;
    invoke.mockImplementation((_deviceId, channel) => {
      if (channel === 'maker:schedule:list-sidebar-index-runs') {
        indexCalls++;
        return indexCalls === 1 ? indexPending.promise : Promise.resolve(snapshot(20));
      }
      if (channel === 'maker:schedule:list') return bindingPending.promise;
      return Promise.resolve([]);
    });

    const foregroundRead = readAndSyncRemoteScheduleIndex(device);
    let notificationSettled = false;
    const notification = refreshRemoteDeviceSessions(device, undefined, { scope: 'schedule' })
      .then((result) => {
        notificationSettled = true;
        return result;
      });

    indexPending.resolve(snapshot(10));
    await expect(foregroundRead).resolves.toMatchObject({ status: 'ok' });
    await vi.waitFor(() => {
      expect(invoke.mock.calls.some(([, channel]) => channel === 'maker:schedule:list')).toBe(true);
    });
    expect(notificationSettled).toBe(false);

    bindingPending.resolve([binding]);
    await expect(notification).resolves.toBe('ok');
    expect(remoteProjectsStore.getSessionScheduleBindings(device, 'schedule-session')).toEqual([
      expect.objectContaining(binding),
    ]);
  });

  it('keeps bindings when a foreground index read joins a retrying schedule refresh', async () => {
    const device = did();
    remoteProjectsStore.setDeviceSessions(device, 'Remote', [session('schedule-session')]);
    const sleepStarted = deferred<void>();
    const sleepGate = deferred<void>();
    const binding = { id: 'binding', name: 'Daily', targetSessionId: 'schedule-session', status: 'active', cronExpr: '* * * * *' };
    let indexCalls = 0;
    invoke.mockImplementation((_deviceId, channel) => {
      if (channel === 'maker:schedule:list-sidebar-index-runs') {
        indexCalls++;
        return indexCalls === 1
          ? Promise.reject(new Error('[DEVICE_LINK_BUSY] local remote invoke queue is full'))
          : Promise.resolve(snapshot(20));
      }
      if (channel === 'maker:schedule:list') return Promise.resolve([binding]);
      return Promise.resolve([]);
    });
    const sleep = async () => {
      sleepStarted.resolve();
      await sleepGate.promise;
    };

    const scheduleRefresh = refreshRemoteDeviceSessions(device, undefined, { scope: 'schedule', sleep });
    await sleepStarted.promise;
    const foregroundRead = readAndSyncRemoteScheduleIndex(device);
    sleepGate.resolve();

    await expect(scheduleRefresh).resolves.toBe('ok');
    await expect(foregroundRead).resolves.toMatchObject({ status: 'ok' });
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:schedule:list')).toHaveLength(2);
    expect(remoteProjectsStore.getSessionScheduleBindings(device, 'schedule-session')).toEqual([
      expect.objectContaining(binding),
    ]);
  });

  it('retries DEVICE_LINK_BUSY during session refresh while capping slow queue expirations', async () => {
    const device = did();
    invoke
      .mockRejectedValueOnce(new Error('[DEVICE_LINK_BUSY] local remote invoke queue is full'))
      .mockResolvedValueOnce([session('recovered')]);
    expect(await refreshRemoteDeviceSessions(device, 'Remote', { sleep: noSleep })).toBe('ok');
    expect(invoke).toHaveBeenCalledTimes(2);

    invoke.mockClear();
    invoke.mockRejectedValue(new Error('[DEVICE_LINK_BUSY] remote invoke expired before dispatch'));
    expect(await refreshRemoteDeviceSessions(device, 'Remote', { sleep: noSleep })).toBe('gave-up');
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('weak reconcile still refreshes schedule bindings (sessions already in flight: %s)', async (joinSessions) => {
    vi.useFakeTimers();
    try {
      const device = did();
      const indexOnly = deferred<unknown>();
      const sessions = deferred<Session[]>();
      const binding = { id: 'binding', name: 'Daily', targetSessionId: 'schedule-session', status: 'active', cronExpr: '* * * * *' };
      invoke.mockImplementation((_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') return sessions.promise;
        if (channel === 'maker:schedule:list') return Promise.resolve([binding]);
        return Promise.resolve(snapshot());
      });
      invoke.mockReturnValueOnce(indexOnly.promise);

      const indexRead = readAndSyncRemoteScheduleIndex(device);
      const sessionRead = joinSessions && refreshRemoteDeviceSessions(device, 'Remote', { coalescingMode: 'weak' });
      const reconcile = () => refreshRemoteDeviceSessions(device, 'Remote', { scope: 'both', coalescingMode: 'weak' });
      const results = Promise.all([reconcile(), reconcile()]);
      sessions.resolve([session('schedule-session')]);
      await vi.advanceTimersByTimeAsync(0);
      expect(invoke.mock.calls.map(([, channel]) => channel)).toEqual([
        'maker:schedule:list-sidebar-index-runs', 'local-db:sessions:list',
      ]);

      indexOnly.resolve(snapshot(20));
      await expect(indexRead).resolves.toMatchObject({ status: 'ok' });
      if (sessionRead) await expect(sessionRead).resolves.toBe('ok');
      await expect(results).resolves.toEqual(['ok', 'ok']);
      expect(invoke.mock.calls.map(([, channel]) => channel)).toEqual([
        'maker:schedule:list-sidebar-index-runs', 'local-db:sessions:list',
        'maker:schedule:list-sidebar-index-runs', 'maker:schedule:list',
      ]);
      expect(remoteProjectsStore.getSessionScheduleBindings(device, 'schedule-session')).toEqual([
        expect.objectContaining(binding),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not drop a refresh started on the microtask right after a prior task settles', async () => {
    const device = did();
    const firstPending = deferred<Session[]>();
    invoke
      .mockReturnValueOnce(firstPending.promise)
      .mockResolvedValueOnce([session('second-read')]);

    const first = refreshRemoteDeviceSessions(device, 'Remote', { sleep: noSleep });
    firstPending.resolve([session('first-read')]);
    const second = first.then(() => refreshRemoteDeviceSessions(device, 'Remote', { sleep: noSleep }));

    expect(await first).toBe('ok');
    expect(await second).toBe('ok');
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(remoteProjectsStore.getDeviceSessions(device).map((row) => row.id)).toEqual(['second-read']);
  });

  it.each(['strong', 'weak'] as const)('keeps session refresh successful when a shared %s schedule read fails', async (coalescingMode) => {
    vi.useFakeTimers();
    try {
      const device = did();
      const pendingIndex = deferred<unknown>();
      const indexError = new Error('Invalid remote schedule index');
      const binding = { id: 'binding', name: 'Daily', targetSessionId: 'schedule-session', status: 'active', cronExpr: '* * * * *' };
      invoke.mockImplementation((_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') return Promise.resolve([session('schedule-session')]);
        if (channel === 'maker:schedule:list') return Promise.resolve([binding]);
        return Promise.reject(indexError);
      }).mockReturnValueOnce(pendingIndex.promise);

      const strict = refreshRemoteDeviceSessions(device, 'Remote', { scope: 'schedule', maxAttempts: 1 });
      const both = refreshRemoteDeviceSessions(device, 'Remote', { scope: 'both', coalescingMode, maxAttempts: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(remoteProjectsStore.getDeviceSessions(device).map((row) => row.id)).toEqual(['schedule-session']);
      pendingIndex.reject(indexError);

      await expect(strict).resolves.toBe('gave-up');
      await expect(both).resolves.toBe('ok');
      expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:schedule:list')).toHaveLength(1);
      expect(remoteProjectsStore.getSessionScheduleBindings(device, 'schedule-session')).toEqual([
        expect.objectContaining(binding),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not turn an open circuit during the schedule phase into session refresh success', async () => {
    const device = did();
    invoke.mockResolvedValueOnce([session('schedule-session')]).mockImplementationOnce(async () => {
      unresponsiveDevicesStore.apply(device, true);
      throw new Error('[DEVICE_LINK_DEVICE_UNRESPONSIVE] circuit open');
    });

    await expect(refreshRemoteDeviceSessions(device, 'Remote', { scope: 'both' })).resolves.toBe('gave-up');
    expect(invoke.mock.calls.map(([, channel]) => channel)).toEqual([
      'local-db:sessions:list', 'maker:schedule:list-sidebar-index-runs',
    ]);
  });

  it.each([
    { scope: 'both', failingChannel: 'maker:schedule:list-sidebar-index-runs' },
    { scope: 'both', failingChannel: 'maker:schedule:list' },
    { scope: 'schedule', failingChannel: 'maker:schedule:list-sidebar-index-runs' },
    { scope: 'schedule', failingChannel: 'maker:schedule:list' },
  ] as const)('reports a circuit rejection from $failingChannel before the store push ($scope)', async ({ scope, failingChannel }) => {
    const device = did();
    const sleep = vi.fn(noSleep);
    invoke.mockImplementation(async (_deviceId, channel) => {
      if (channel === failingChannel) {
        throw new Error("Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_DEVICE_UNRESPONSIVE] circuit open");
      }
      if (channel === 'local-db:sessions:list') return [session('schedule-session')];
      return snapshot();
    });

    expect(await refreshRemoteDeviceSessions(device, 'Remote', { scope, sleep })).toBe('gave-up');
    expect(unresponsiveDevicesStore.has(device)).toBe(false);
    expect(sleep).not.toHaveBeenCalled();
    const expectedChannels: string[] = scope === 'both' ? ['local-db:sessions:list'] : [];
    expectedChannels.push('maker:schedule:list-sidebar-index-runs');
    if (failingChannel === 'maker:schedule:list') expectedChannels.push(failingChannel);
    expect(invoke.mock.calls.map(([, channel]) => channel)).toEqual(expectedChannels);
  });
});

it('does not publish unchanged schedule snapshots or swallow revocation', async () => {
  const device = did();
  remoteProjectsStore.setDeviceSessions(device, 'Remote', [session('s')]);
  const data = { runs: [{ sessionId: 's', runId: 'r', scheduleId: 'a', scheduleName: 'a', scheduleStatus: 'active', status: 'success' }] };
  invoke.mockResolvedValue(data);
  await refreshRemoteDeviceSessions(device, undefined, { scope: 'schedule' });
  const info = remoteProjectsStore.getSessionScheduleInfo('s');
  const listener = vi.fn();
  const off = remoteProjectsStore.subscribe(listener);
  await refreshRemoteDeviceSessions(device, undefined, { scope: 'schedule' });
  expect(remoteProjectsStore.getSessionScheduleInfo('s')).toBe(info);
  expect(listener).not.toHaveBeenCalled();
  off();
  invoke.mockResolvedValueOnce([session('s')]).mockRejectedValueOnce(new Error('DEVICE_LINK_ACCESS_REVOKED'));
  expect(await refreshRemoteDeviceSessions(device, undefined, { scope: 'both' })).toBe('revoked');
});

describe('remote batch request lifetime', () => {
  const unsupported = '[DEVICE_LINK_CHANNEL_NOT_ALLOWED] old host';

  async function pendingBatch(ids: string[], source: 'history' | 'missing' = 'history') {
    const device = did();
    const started = deferred<void>();
    const batch = deferred<Session[]>();
    const rows = ids.map(id => session(id, { source: 'bot' }));
    if (source === 'missing') remoteProjectsStore.setDeviceSessions(device, 'Peer', rows);
    const history = source === 'history' ? rows.map(row => ({
      ...row, companion: { id: 'bot', role: 'routine' },
    })) : [];
    const ipc = vi.fn(async (_peer: string, channel: string, args: unknown[]) => {
      if (channel === 'local-db:sessions:list') return [];
      if (channel === 'local-db:history:query') return { ok: true, sessions: history };
      if (channel === 'local-db:sessions:get-many') {
        started.resolve();
        return batch.promise;
      }
      return session(String(args[0]), { source: 'bot' });
    });
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke: ipc } } });
    const refresh = refreshRemoteDeviceSessions(device);
    await started.promise;
    expect(ipc).toHaveBeenLastCalledWith(device, 'local-db:sessions:get-many', [ids.slice(0, SESSION_READ_BATCH_LIMIT)]);
    ipc.mockClear();
    return { device, ipc, batch, refresh };
  }

  describe.each(['history', 'missing'] as const)('%s reads', (source) => {
    it.each(['switch account', 'remove device', 'renew grant'])('stops before fallback on %s', async (change) => {
      setDataOwnerGeneration('owner-a');
      onTestFinished(() => setDataOwnerGeneration(null));
      const { device, ipc, batch, refresh } = await pendingBatch(['old-row'], source);
      if (change === 'switch account') {
        setDataOwnerGeneration('owner-b');
        remoteProjectsStore.clear();
      } else {
        remoteProjectsStore.removeDevice(device);
      }
      if (change === 'renew grant') remoteProjectsStore.setDeviceSessions(device, 'Peer', [session('fresh')]);
      batch.reject(new Error(unsupported));
      expect(await refresh).toBe('superseded');
      expect(getTaskRead(device, 'active')).toBeUndefined();
      expect(remoteProjectsStore.getDeviceSessions(device).map(row => row.id))
        .toEqual(change === 'renew grant' ? ['fresh'] : []);
      expect(ipc.mock.calls).toEqual([]);
      if (change !== 'remove device') {
        ipc.mockImplementation(async (_peer, channel) => channel === 'local-db:sessions:list'
          ? [session('new-row')] : { ok: true, sessions: [] });
        expect(await refreshRemoteDeviceSessions(device)).toBe('ok');
        expect(remoteProjectsStore.getDeviceSessions(device).map(row => row.id)).toEqual(['new-row']);
      }
    });
  });

  it('does not issue another individual GET if the first dispatch invalidates access', async () => {
    const { device, ipc, batch, refresh } = await pendingBatch(['first', 'second']);
    ipc.mockImplementationOnce(async () => {
      remoteProjectsStore.removeDevice(device);
      return session('first', { source: 'bot' });
    });
    batch.reject(new Error('[PRECONDITION_FAILED] REMOTE_SESSION_BATCH_TOO_LARGE'));
    expect(await refresh).toBe('superseded');
    expect(remoteProjectsStore.hasDevice(device)).toBe(false);
    expect(ipc.mock.calls).toEqual([
      [device, 'local-db:sessions:get', ['first', DEVICE_LINK_RECONCILIATION_PROBE_MARKER]],
    ]);
  });

  it.each(['switch account', 'renew grant'])('does not dispatch the next chunk after %s', async (change) => {
    setDataOwnerGeneration('owner-a');
    onTestFinished(() => setDataOwnerGeneration(null));
    const ids = Array.from({ length: SESSION_READ_BATCH_LIMIT + 1 }, (_, index) => `old-${index}`);
    const { device, ipc, batch, refresh } = await pendingBatch(ids);
    if (change === 'switch account') {
      setDataOwnerGeneration('owner-b');
    } else {
      remoteProjectsStore.removeDevice(device);
      remoteProjectsStore.setDeviceSessions(device, 'Peer', [session('fresh')]);
    }
    batch.resolve([session('old-0', { source: 'bot' })]);
    expect(await refresh).toBe('superseded');
    expect(remoteProjectsStore.getDeviceSessions(device).map(row => row.id))
      .toEqual(change === 'renew grant' ? ['fresh'] : []);
    expect(getTaskRead(device, 'active')).toBeUndefined();
    expect(ipc.mock.calls).toEqual([]);
  });

  it('keeps individual reads and their probe marker within a valid grant', async () => {
    const { device, ipc, batch, refresh } = await pendingBatch(['first', 'second']);
    batch.reject(new Error(unsupported));
    expect(await refresh).toBe('ok');
    expect(ipc.mock.calls).toEqual(['first', 'second'].map(id =>
      [device, 'local-db:sessions:get', [id, DEVICE_LINK_RECONCILIATION_PROBE_MARKER]]));
    expect(remoteProjectsStore.getDeviceSessions(device).map(row => row.id).sort()).toEqual(['first', 'second']);
  });

  it('propagates a late individual revocation across a newer snapshot of the same grant', async () => {
    const { device, ipc, batch, refresh } = await pendingBatch(['pending']);
    const started = deferred<void>();
    const single = deferred<Session>();
    ipc.mockImplementationOnce(async () => {
      started.resolve();
      return single.promise;
    });
    batch.reject(new Error(unsupported));
    await started.promise;
    const newer = refreshRemoteDeviceSessions(device);
    single.reject(new Error('[DEVICE_LINK_ACCESS_REVOKED] denied'));
    expect(await Promise.all([refresh, newer])).toEqual(['revoked', 'revoked']);
    expect(ipc).toHaveBeenCalledOnce();
    expect(getTaskRead(device, 'active')).toBeUndefined();
  });
});

describe('batch reconciliation', () => {
  it('uses one batch for eight missing rows and retains metadata and removal semantics', async () => {
    const d = did();
    const recent = Array.from({ length: 200 }, (_, i) => session(`recent-${i}`));
    const outside = Array.from({ length: 8 }, (_, i) => session(`outside-${i}`));
    remoteProjectsStore.setDeviceSessions(d, 'Mac', outside);
    const batchInvoke = vi.fn(async (_device: string, channel: string) => {
      if (channel === 'local-db:history:query') return { ok: true, sessions: [] };
      if (channel === 'local-db:sessions:list') return recent;
      if (channel === 'local-db:sessions:get-many') return outside.slice(1).map((s) => ({ ...s, title: 'updated', model: 'new-model', pinnedAt: '2026-09-12T00:00:00.000Z' }));
      throw new Error('unexpected individual read');
    });
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke: batchInvoke } } });
    await refreshRemoteDeviceSessions(d, 'Mac', { maxAttempts: 1, snapshotMode: 'merge' });
    expect(batchInvoke).toHaveBeenCalledTimes(3);
    expect(batchInvoke).toHaveBeenLastCalledWith(d, 'local-db:sessions:get-many', [outside.map((s) => s.id)]);
    const result = remoteProjectsStore.getDeviceSessions(d);
    expect(result.find((s) => s.id === 'outside-0')).toBeUndefined();
    expect(result.find((s) => s.id === 'outside-1')).toMatchObject({ title: 'updated', model: 'new-model', pinnedAt: '2026-09-12T00:00:00.000Z' });
  });

  it.each(['timeout', 'malformed', 'revoked'])('does not multiply a %s batch failure into GET retries or erase cached rows', async (failure) => {
    const d = did();
    const outside = session('outside');
    remoteProjectsStore.setDeviceSessions(d, 'Mac', [outside]);
    const batchInvoke = vi.fn(async (_device: string, channel: string) => {
      if (channel === 'local-db:history:query') return { ok: true, sessions: [] };
      if (channel === 'local-db:sessions:list') return Array.from({ length: 200 }, (_, i) => session(`recent-${i}`));
      if (failure === 'malformed') return [{ id: 'not-requested', status: 'active' }];
      throw new Error(failure === 'timeout' ? '[DEVICE_LINK_TIMEOUT] slow' : '[DEVICE_LINK_ACCESS_REVOKED] revoked');
    });
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke: batchInvoke } } });
    await refreshRemoteDeviceSessions(d, 'Mac', { maxAttempts: 1, snapshotMode: 'merge' });
    expect(batchInvoke).toHaveBeenCalledTimes(3);
    expect(remoteProjectsStore.getDeviceSessions(d).find((s) => s.id === 'outside')).toMatchObject({ title: 'outside' });
  });

  it('keeps newer pushes when a batch response arrives late', async () => {
    const d = did();
    remoteProjectsStore.setDeviceSessions(d, 'Mac', [session('outside')]);
    const response = deferred<Session[]>();
    const started = deferred<void>();
    const batchInvoke = vi.fn(async (_device: string, channel: string) => {
      if (channel === 'local-db:history:query') return { ok: true, sessions: [] };
      if (channel === 'local-db:sessions:list') return Array.from({ length: 200 }, (_, i) => session(`recent-${i}`));
      started.resolve();
      return response.promise;
    });
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke: batchInvoke } } });
    const pending = refreshRemoteDeviceSessions(d, 'Mac', { maxAttempts: 1, snapshotMode: 'merge' });
    await started.promise;
    remoteProjectsStore.applyPatch(d, 'outside', { title: 'newer push' });
    response.resolve([session('outside', { title: 'old response' })]);
    await pending;
    expect(remoteProjectsStore.getDeviceSessions(d).find((s) => s.id === 'outside')?.title).toBe('newer push');
  });
});

it('falls back to bounded GETs for oversized batches', async () => {
  const d = did();
  remoteProjectsStore.setDeviceSessions(d, 'Mac', [session('outside')]);
  const calls = vi.fn(async (_device: string, channel: string) => {
    if (channel === 'local-db:history:query') return { ok: true, sessions: [] };
    if (channel === 'local-db:sessions:list') return Array.from({ length: 200 }, (_, i) => session(`recent-${i}`));
    if (channel === 'local-db:sessions:get-many') throw new Error('[PRECONDITION_FAILED] REMOTE_SESSION_BATCH_TOO_LARGE');
    return session('outside', { title: 'updated' });
  });
  vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke: calls } } });
  await refreshRemoteDeviceSessions(d, 'Mac', { maxAttempts: 1, snapshotMode: 'merge' });
  expect(calls).toHaveBeenCalledTimes(4);
  expect(remoteProjectsStore.getDeviceSessions(d).find((s) => s.id === 'outside')?.title).toBe('updated');
});

it('lists projectless group tasks from legacy history with ownership, excluding private conversations', async () => {
  const device = did();
  historyInvoke.mockResolvedValueOnce({ ok: true, sessions: [
    { id: 'main', source: 'bot', status: 'active', companion: { id: 'cindy', role: 'canonical' } },
    { id: 'im', source: 'bot', status: 'active', companion: { id: 'cindy', role: 'channel', channel: 'feishu' } },
  ], hasMore: true, nextCursor: 'next' }).mockResolvedValueOnce({ ok: true, sessions: [
    { id: 'routine', source: 'bot', status: 'active', companion: { id: 'cindy', role: 'routine' } },
    { id: 'group', source: 'bot', status: 'active', workspaceKind: 'dialogue', projectDir: null, companion: { id: 'cindy', role: 'group' } },
  ], hasMore: false });
  invoke.mockImplementation(async (_device, channel, args) => channel === 'local-db:sessions:list'
    ? [session('ordinary')] : session(args[0], { source: 'bot' }));
  expect(await refreshRemoteDeviceSessions(device)).toBe('ok');
  const rows = remoteProjectsStore.getDeviceSessions(device);
  expect(rows.map(row => row.id).sort()).toEqual(['group', 'im', 'ordinary', 'routine']);
  expect(rows.find(row => row.id === 'im')).toMatchObject({ deviceLinkDeviceId: device, companion: { id: 'cindy', role: 'channel', channel: 'feishu' } });
  expect(rows.find(row => row.id === 'group')).toMatchObject({
    deviceLinkDeviceId: device, workspaceKind: 'dialogue', companion: { id: 'cindy', role: 'group' },
  });
  expect(rows.find(row => row.id === 'group')?.projectDir ?? null).toBeNull();
  expect(historyInvoke).toHaveBeenCalledTimes(2);
});

it('does not resurrect teammate task discovery after its device snapshot is invalidated', async () => {
  const device = did();
  let finish!: (value: unknown) => void;
  invoke.mockResolvedValue([]);
  historyInvoke.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const refresh = refreshRemoteDeviceSessions(device);
  await Promise.resolve(); await Promise.resolve();
  remoteProjectsStore.removeDevice(device);
  finish({ ok: true, sessions: [{ id: 'im', source: 'bot', status: 'active', companion: { id: 'cindy', role: 'channel' } }], hasMore: false });
  expect(await refresh).toBe('superseded');
  expect(remoteProjectsStore.getDeviceSessions(device)).toEqual([]);
});

it('publishes ordinary tasks before legacy teammate discovery finishes', async () => {
  const device = did();
  const pending = deferred<{ ok: boolean; sessions: Session[]; hasMore: boolean }>();
  invoke.mockResolvedValue([session('ready')]);
  historyInvoke.mockReturnValue(pending.promise);
  const refresh = refreshRemoteDeviceSessions(device);
  await Promise.resolve(); await Promise.resolve();
  const earlyIds = remoteProjectsStore.getDeviceSessions(device).map(row => row.id);
  pending.resolve({ ok: true, sessions: [], hasMore: false });
  await expect(refresh).resolves.toBe('ok');
  expect(earlyIds).toContain('ready');
});

describe('steady peer upstream disconnect stops inner burst retries', () => {
  it.each(['CINDY_UPSTREAM_DISCONNECTED', 'REMOTE_DAEMON_STOPPED'] as const)(
    'attempts %s once in sessions refresh without sleeping while preserving isTransientRemoteError',
    async (marker) => {
      const device = did();
      const sleep = vi.fn(noSleep);
      invoke.mockRejectedValue(
        new Error(`Error invoking remote method 'device-link:invoke': Error: ${marker}`),
      );

      expect(isTransientRemoteError(marker)).toBe(true);
      await expect(refreshRemoteDeviceSessions(device, 'Mac B', { sleep })).resolves.toBe('gave-up');
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    },
  );

  it.each(['CINDY_APP_UPGRADING', 'CINDY_UPSTREAM_SUPERSEDED', 'CINDY_DAEMON_UPGRADING'] as const)(
    'keeps transient inner retries for short peer restart marker %s',
    async (marker) => {
      const device = did();
      const sleep = vi.fn(noSleep);
      invoke
        .mockRejectedValueOnce(new Error(`Error invoking remote method 'device-link:invoke': Error: ${marker}`))
        .mockRejectedValueOnce(new Error(marker))
        .mockResolvedValueOnce([session('after-upgrade')]);

      await expect(refreshRemoteDeviceSessions(device, 'Mac B', { sleep })).resolves.toBe('ok');
      expect(invoke).toHaveBeenCalledTimes(3);
      expect(sleep).toHaveBeenCalledTimes(2);
      expect(remoteProjectsStore.getDeviceSessions(device).map((s) => s.id)).toEqual(['after-upgrade']);
    },
  );

  it.each([
    { scope: 'schedule', marker: 'CINDY_UPSTREAM_DISCONNECTED', failingChannel: 'maker:schedule:list-sidebar-index-runs' },
    { scope: 'schedule', marker: 'REMOTE_DAEMON_STOPPED', failingChannel: 'maker:schedule:list-sidebar-index-runs' },
    { scope: 'both', marker: 'CINDY_UPSTREAM_DISCONNECTED', failingChannel: 'maker:schedule:list-sidebar-index-runs' },
    { scope: 'both', marker: 'CINDY_UPSTREAM_DISCONNECTED', failingChannel: 'maker:schedule:list' },
    { scope: 'schedule', marker: 'CINDY_UPSTREAM_DISCONNECTED', failingChannel: 'maker:schedule:list' },
  ] as const)(
    'short-circuits schedule fan-out and inner retries for $marker on $failingChannel ($scope)',
    async ({ scope, marker, failingChannel }) => {
      const device = did();
      const sleep = vi.fn(noSleep);
      invoke.mockImplementation(async (_peer, channel) => {
        if (channel === failingChannel) {
          throw new Error(`Error invoking remote method 'device-link:invoke': Error: ${marker}`);
        }
        if (channel === 'local-db:sessions:list') return [session('s-sched')];
        return { runs: [] };
      });

      await expect(refreshRemoteDeviceSessions(device, 'Mac B', { scope, sleep })).resolves.toBe('gave-up');
      expect(sleep).not.toHaveBeenCalled();
      const expectedChannels: string[] = scope === 'both' ? ['local-db:sessions:list'] : [];
      expectedChannels.push('maker:schedule:list-sidebar-index-runs');
      if (failingChannel === 'maker:schedule:list') expectedChannels.push('maker:schedule:list');
      expect(invoke.mock.calls.map(([, channel]) => channel)).toEqual(expectedChannels);
    },
  );

  it('fails fast on CINDY_UPSTREAM_DISCONNECTED in readAndSyncRemoteScheduleIndex while keeping CINDY_APP_UPGRADING retry', async () => {
    vi.useFakeTimers();
    try {
      const device = did();
      invoke.mockRejectedValue(
        new Error("Error invoking remote method 'device-link:invoke': Error: CINDY_UPSTREAM_DISCONNECTED"),
      );
      await expect(readAndSyncRemoteScheduleIndex(device)).rejects.toThrow('CINDY_UPSTREAM_DISCONNECTED');
      expect(invoke).toHaveBeenCalledTimes(1);

      invoke.mockReset();
      invoke
        .mockRejectedValueOnce(new Error("Error invoking remote method 'device-link:invoke': Error: CINDY_APP_UPGRADING"))
        .mockResolvedValueOnce({ runs: [] });
      const upgrading = readAndSyncRemoteScheduleIndex(device);
      await vi.advanceTimersByTimeAsync(250);
      await expect(upgrading).resolves.toMatchObject({ status: 'ok' });
      expect(invoke).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves the schedule-index upstream fence when bindings overwrite it after recovery', async () => {
    const { clearPeerUpstreamDisconnected, isPeerUpstreamDisconnected } = await import(
      '@/features/device-link/remoteChannelBackoff'
    );
    const device = did();
    const sleep = vi.fn(noSleep);
    invoke.mockImplementation(async (_peer, channel) => {
      if (channel === 'maker:schedule:list-sidebar-index-runs') {
        clearPeerUpstreamDisconnected(device);
        throw new Error("Error invoking remote method 'device-link:invoke': Error: CINDY_APP_UPGRADING");
      }
      if (channel === 'maker:schedule:list') {
        throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] unsupported');
      }
      return [];
    });

    await expect(
      refreshRemoteDeviceSessions(device, 'Mac B', { scope: 'schedule', maxAttempts: 1, sleep }),
    ).resolves.toBe('gave-up');
    expect(isPeerUpstreamDisconnected(device)).toBe(false);
  });
});

describe('peer listed online but not reachable', () => {
  const NOT_REACHED =
    "Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_NOT_CONNECTED] peer is listed online but could not be reached yet";

  it.each(['sessions', 'schedule'] as const)('reads %s once and leaves the next try to the recovery loop', async (scope) => {
    const device = did();
    const sleep = vi.fn(noSleep);
    invoke.mockRejectedValue(new Error(NOT_REACHED));

    expect(isTransientRemoteError(NOT_REACHED)).toBe(true);
    await expect(refreshRemoteDeviceSessions(device, 'Mac B', { scope, sleep })).resolves.toBe('gave-up');
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('keeps the retries of a read the user is waiting for', async () => {
    vi.useFakeTimers();
    try {
      const device = did();
      invoke.mockRejectedValueOnce(new Error(NOT_REACHED)).mockResolvedValueOnce({ runs: [] });
      const outcome = readAndSyncRemoteScheduleIndex(device).then((value) => value.status, String);
      await vi.advanceTimersByTimeAsync(250);
      expect(await outcome).toBe('ok');
      expect(invoke).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps those retries when the read joins a background refresh already in flight', async () => {
    vi.useFakeTimers();
    try {
      const device = did();
      invoke
        .mockRejectedValueOnce(new Error(NOT_REACHED))
        .mockRejectedValueOnce(new Error(NOT_REACHED))
        .mockResolvedValue({ runs: [] });
      const background = refreshRemoteDeviceSessions(device, 'Mac B', { scope: 'schedule', background: true });
      const outcome = readAndSyncRemoteScheduleIndex(device).then((value) => value.status, String);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await outcome).toBe('ok');
      expect(await background).toBe('ok');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not mistake another error that quotes the same text', async () => {
    const device = did();
    const sleep = vi.fn(noSleep);
    invoke.mockRejectedValue(new Error(NOT_REACHED.replace('DEVICE_LINK_NOT_CONNECTED', 'DEVICE_LINK_BUSY')));

    await expect(refreshRemoteDeviceSessions(device, 'Mac B', { scope: 'sessions', sleep })).resolves.toBe('gave-up');
    expect(invoke.mock.calls.length).toBeGreaterThan(1);
  });

  it('keeps retrying a shared task peer, which has no recovery loop of its own', async () => {
    const peer = sharedTaskHostPeer('11111111-1111-4111-8111-111111111111', 'shared-host');
    const sleep = vi.fn(noSleep);
    invoke.mockRejectedValue(new Error(NOT_REACHED));

    await expect(refreshRemoteDeviceSessions(peer, 'Shared', { scope: 'sessions', sleep })).resolves.toBe('gave-up');
    expect(invoke.mock.calls.length).toBeGreaterThan(1);
  });
});
