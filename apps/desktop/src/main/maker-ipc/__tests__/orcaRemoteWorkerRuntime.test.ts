import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OrcaRemoteWorkerModelIdentity } from '@cindy/device-link';
import type { AgentInputProjection } from '../../../shared/agentInputQueue.js';
import type { OrcaRemotePendingReport } from '../../../shared/orcaRemoteWorker.js';

import {
  createOrcaRemoteWorkerRuntime,
  type OrcaRemoteWorkerRuntimeDeps,
  type RemoteWorkerReportContext,
  type RemoteWorkerRef,
  type RemoteWorkerTurnEnd,
} from '../orcaRemoteWorkerRuntime.js';

const ref: RemoteWorkerRef = {
  workerId: 'worker-1',
  teamId: 'team-1',
  leadSessionId: 'lead-1',
  proxySessionId: 'proxy-1',
  deviceId: 'mac-mini',
  remoteSessionId: 'remote-1',
  lastBridgedMessageId: null,
};

interface FakeHistoryMessage {
  id: string;
  clientId?: string;
  role: 'user' | 'assistant';
  content: unknown;
  agentMeta?: { parentUuid?: string; autoResume?: boolean; delivery?: 'turn' | 'steer' };
}

interface FakeDevice {
  agentKind?: string;
  modelIdentity?: OrcaRemoteWorkerModelIdentity;
  offline: boolean;
  running: boolean;
  receipts: Record<string, string>;
  acceptedAgents: Record<string, string>;
  assistant: { id: string; content: unknown } | null;
  terminalError: boolean;
  inputProjection?: Partial<AgentInputProjection>;
  history?: FakeHistoryMessage[];
  enqueueError?: Error & { inFlight?: boolean };
  enqueued: unknown[];
  aborted: number;
  released: number;
}

function setup(device: Partial<FakeDevice> = {}) {
  const state: FakeDevice = {
    offline: false,
    running: false,
    receipts: {},
    acceptedAgents: {},
    assistant: { id: 'msg-0', content: '旧回复' },
    terminalError: false,
    enqueued: [],
    aborted: 0,
    released: 0,
    ...device,
  };
  const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]): Promise<unknown> => {
    if (state.offline) throw new Error('[DEVICE_OFFLINE] target offline');
    switch (channel) {
      case 'maker:list-active':
        return {
          format: 'active-sessions-v2',
          sessions: [{ sessionId: 'remote-1', isTurnRunning: state.running, workerModelIdentity: state.modelIdentity }],
        };
      case 'local-db:sessions:get':
        return {
          id: 'remote-1',
          status: 'active',
          agentKind: state.agentKind ?? 'cc',
          workingDir: '/Users/demo/Interviews',
          model: 'claude-opus-5-5',
          effort: 'high',
          permissionMode: 'auto',
          fastMode: false,
          sdkSessionId: 'sdk-1',
        };
      case 'local-db:history:messages': {
        const limit = (args[0] as { contentCharLimit?: number | null }).contentCharLimit;
        if (limit != null && (!Number.isInteger(limit) || limit < 1 || limit > 8_000)) {
          throw new Error('[INVALID_PARAMS] contentCharLimit must be an integer between 1 and 8000 or null');
        }
        const inputs = Object.entries(state.receipts)
          .filter(([, delivery]) => delivery === 'accepted')
          .map(([clientId]) => ({ id: `input-${clientId}`, clientId, role: 'user' as const, content: 'Lead input' }));
        const assistant = state.assistant ? [{ ...state.assistant, role: 'assistant' as const }] : [];
        const history = state.history ?? (state.assistant?.id === 'msg-0'
          ? [...assistant, ...inputs] : [...inputs, ...assistant]);
        const request = args[0] as { roles: string[]; limit: number; cursor: { id: string } | null };
        const rows = history.filter((row) => request.roles.includes(row.role)).slice().reverse();
        const start = request.cursor ? rows.findIndex((row) => row.id === request.cursor!.id) + 1 : 0;
        const items = rows.slice(start, start + request.limit);
        const hasMore = start + items.length < rows.length;
        return {
          items,
          hasMore,
          nextCursor: hasMore ? { id: items.at(-1)!.id, createdAt: 0 } : null,
          terminal: state.terminalError ? { status: 'error' } : null,
        };
      }
      case 'maker:input:enqueue':
        if (state.enqueueError) throw state.enqueueError;
        state.enqueued.push(args[1]);
        state.receipts[(args[1] as { clientId: string }).clientId] = 'pending';
        return {};
      case 'local-db:messages:around-client-id': {
        const clientId = args[1] as string;
        const agentKind = state.acceptedAgents[clientId];
        return agentKind ? [{ clientId, role: 'user', agentKind }] : [];
      }
      case 'maker:input:get-projection': {
        const ids = (args[1] as { deliveryClientIds: string[] }).deliveryClientIds;
        return {
          ...state.inputProjection,
          deliveryReceipts: ids.map((clientId) => ({
            clientId,
            state: state.receipts[clientId] ?? 'unknown',
          })),
        };
      }
      case 'maker:abort-session':
        state.aborted += 1;
        return undefined;
      case 'maker:orca:remote-worker:release':
        state.released += 1;
        return { released: true };
      default:
        throw new Error(`[CHANNEL_NOT_ALLOWED] ${channel}`);
    }
  });
  const onTurnEnded = vi.fn(async (_proxySessionId: string, _turn: RemoteWorkerTurnEnd) => true);
  const onTurnReport = vi.fn<(report: RemoteWorkerReportContext) => void>();
  let reportId = 0;
  const deps: OrcaRemoteWorkerRuntimeDeps = {
    createReportId: () => `report-${++reportId}`,
    readLeadReportReceipt: vi.fn(async () => 'unknown' as const),
    captureReportedTurn: () => async commit => { await commit(true); },
    invoke,
    deviceName: () => 'Mac mini',
    saveReport: vi.fn(async () => undefined),
    notifyBlockedInput: vi.fn(async () => true),
    onTurnStarted: vi.fn(async () => undefined),
    captureTurnEnded: (proxySessionId) => (turn, report) => {
      onTurnReport(report);
      return onTurnEnded(proxySessionId, turn);
    },
    onWorkerStateChanged: vi.fn(),
    now: () => Date.parse('2026-10-09T10:24:00Z'),
    setTimeout: vi.fn(() => ({})),
    clearTimeout: vi.fn(),
    log: { info: vi.fn(), warn: vi.fn() },
  };
  const coreRuntime = createOrcaRemoteWorkerRuntime(deps);
  coreRuntime.track(ref);
  const runtime = { ...coreRuntime, dispatch: async (params: Parameters<typeof coreRuntime.dispatch>[0]) => {
    const result = await coreRuntime.dispatch(params);
    if (result.ok) coreRuntime.confirmDispatchAccepted(params.proxySessionId, params.clientId);
    return result;
  } };
  return { runtime, coreRuntime, deps: { ...deps, onTurnEnded, onTurnReport }, state, invoke };
}

describe('remote Worker device polling', () => {
  const pendingReport = { clientIds: ['c-1'], baselineMessageId: null };
  const other = { ...ref, deviceId: 'other-pc', workerId: 'worker-b', proxySessionId: 'proxy-b' };

  it('deduplicates controlled poll diagnostics until the code changes or polling succeeds', async () => {
    const { runtime, deps, invoke } = setup({ running: true });
    const fail = async (error: unknown) => {
      invoke.mockRejectedValueOnce(error);
      await runtime.pollNow();
    };
    try {
      await fail(new Error('[BACKPRESSURE] synthetic detail'));
      await fail({ code: 'BACKPRESSURE' });
      await fail(new Error('[CHANNEL_NOT_ALLOWED] synthetic channel'));
      await fail(new Error('[PRIVATE_CODE] synthetic detail'));
      await fail({ code: 'OTHER_PRIVATE_CODE' });
      await runtime.pollNow();
      await fail(new Error('synthetic detail'));
      expect(runtime.isReachable(ref.proxySessionId)).toBe(true);
      expect(vi.mocked(deps.log.warn).mock.calls).toEqual(
        ['BACKPRESSURE', 'CHANNEL_NOT_ALLOWED', 'UNKNOWN', 'UNKNOWN'].map(code =>
          ['orca remote worker: poll failed', { deviceId: ref.deviceId, stage: 'list-active', code }]),
      );
    } finally {
      runtime.stop();
    }
  });

  function setupPolling(isOwnerCurrent = () => true) {
    vi.useFakeTimers({ now: 0 });
    const { coreRuntime, deps, invoke, state } = setup({ running: true });
    coreRuntime.stop();
    const timerFired = vi.fn();
    const clearTimer = vi.fn((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    const runtime = createOrcaRemoteWorkerRuntime({
      ...deps,
      isOwnerCurrent,
      now: Date.now,
      setTimeout: (fn, ms) => setTimeout(() => { timerFired(); fn(); }, ms),
      clearTimeout: clearTimer,
    });
    const polls = (deviceId: string) => invoke.mock.calls.filter(([peer, channel]) =>
      peer === deviceId && channel === 'maker:list-active');
    return { runtime, deps, invoke, state, polls, timerFired, clearTimer };
  }

  afterEach(() => { vi.useRealTimers(); });

  it.each([
    { peers: 1, waiting: false, signal: false, callbacks: 40 },
    { peers: 1, waiting: true, signal: false, callbacks: 301 },
    { peers: 1, waiting: true, signal: true, callbacks: 301 },
    { peers: 4, waiting: false, signal: false, callbacks: 40 },
    { peers: 4, waiting: true, signal: true, callbacks: 320 },
  ])('shares ten minutes of callbacks by deadline (peers=$peers, waiting=$waiting, signal=$signal)', async ({ peers, waiting, signal, callbacks }) => {
    const { runtime, invoke, polls, deps, timerFired, clearTimer } = setupPolling();
    const online = Array.from({ length: peers }, (_, index) => 'online-' + index);
    for (const deviceId of online) {
      runtime.track({
        ...ref, deviceId, proxySessionId: deviceId, workerId: deviceId,
        pendingReport: waiting && deviceId === online[0] ? pendingReport : null,
      });
    }
    const sessions = ['one', 'two', 'three', 'four'];
    for (const id of sessions) {
      runtime.track({ ...ref, proxySessionId: id, workerId: id, remoteSessionId: id });
    }
    await runtime.pollNow();
    expect(polls(ref.deviceId)).toHaveLength(1);
    expect(polls(ref.deviceId)[0]![2]).toEqual([expect.objectContaining({ orcaWorkerModelSessionIds: sessions })]);
    invoke.mockClear();
    clearTimer.mockClear();
    const original = invoke.getMockImplementation()!;
    const failures: number[] = [];
    let offline = true;
    let recoveredAt: number | undefined;
    invoke.mockImplementation(async (deviceId, channel, args) => {
      if (deviceId === ref.deviceId && channel === 'maker:list-active') {
        if (offline) {
          failures.push(Date.now());
          throw new Error('[DEVICE_OFFLINE] disconnected');
        }
        recoveredAt ??= Date.now();
      }
      return original(deviceId, channel, args);
    });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(runtime.isReachable('one')).toBe(false);
    expect(deps.log.warn).toHaveBeenCalledTimes(2);
    for (const deviceId of online) {
      expect(polls(deviceId)).toHaveLength(waiting && deviceId === online[0] ? 300 : 40);
    }
    expect(polls(ref.deviceId)).toHaveLength(12);
    expect(timerFired).toHaveBeenCalledTimes(callbacks);
    expect(clearTimer).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(waiting && peers > 1 ? 3 : 2);
    offline = false;
    if (signal) {
      runtime.deviceOnline(ref.deviceId);
      runtime.deviceOnline(ref.deviceId);
      runtime.deviceOnline('untracked');
      expect(runtime.isReachable('one')).toBe(false);
    }
    await vi.advanceTimersByTimeAsync(signal ? 0 : 60_000);
    expect(runtime.isReachable('one')).toBe(true);
    expect(polls(ref.deviceId)).toHaveLength(13);
    expect({ failures: failures.length, recoveredAt }).toEqual({ failures: 12, recoveredAt: signal ? 600_000 : 660_000 });
    expect(failures.slice(0, 4)).toEqual([15_000, 30_000, 60_000, 120_000]);
    runtime.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { jump: 3_600_000, signal: true },
    { jump: -3_600_000, signal: false },
  ])('keeps offline recovery on time after a wall clock jump (jump=$jump, signal=$signal)', async ({ jump, signal }) => {
    const { runtime, state, polls } = setupPolling();
    runtime.track(ref);
    state.offline = true;
    await runtime.pollNow();
    await vi.advanceTimersByTimeAsync(45_000);
    expect(polls(ref.deviceId)).toHaveLength(3);
    const start = performance.now();
    vi.setSystemTime(Date.now() + jump);
    state.offline = false;
    if (signal) {
      runtime.deviceOnline(ref.deviceId);
      await vi.advanceTimersByTimeAsync(0);
    } else {
      await vi.advanceTimersByTimeAsync(59_999);
      expect(polls(ref.deviceId)).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(performance.now() - start).toBe(signal ? 0 : 60_000);
    expect(polls(ref.deviceId)).toHaveLength(4);
    expect(runtime.isReachable(ref.proxySessionId)).toBe(true);
    await runtime.dispatch({ proxySessionId: ref.proxySessionId, rawContent: 'Run', clientId: 'after-recovery' });
    expect(state.enqueued[0]).toMatchObject({ chatMessage: { createdAt: new Date(Date.now()).toISOString() } });
    runtime.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps healthy peers on their own cadence while backing off timeouts', async () => {
    const { runtime, invoke, polls, timerFired } = setupPolling();
    runtime.track(ref);
    runtime.track({ ...other, remoteSessionId: 'idle-session' });
    runtime.track({ ...other, proxySessionId: 'waiting', workerId: 'waiting', pendingReport });
    invoke.mockRejectedValueOnce(new Error('[INVOKE_TIMEOUT] no response'))
      .mockRejectedValueOnce(new Error('[INVOKE_TIMEOUT] no response'));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(runtime.isReachable('waiting')).toBe(false);
    expect(polls(other.deviceId)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(polls(other.deviceId)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(runtime.isReachable('waiting')).toBe(true);
    expect(polls(other.deviceId)).toHaveLength(3);
    expect(polls(ref.deviceId)).toHaveLength(1);
    expect(timerFired).toHaveBeenCalledTimes(4);
    runtime.untrack('waiting');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(polls(other.deviceId)).toHaveLength(4);
    expect(polls(ref.deviceId)).toHaveLength(2);
    expect(timerFired).toHaveBeenCalledTimes(5);
    runtime.untrack(other.proxySessionId);
    runtime.untrack(ref.proxySessionId);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bridges a reply from the outage once and clears the previous backoff after recovery', async () => {
    const { runtime, state, polls, deps } = setupPolling();
    runtime.track({ ...ref, pendingReport });
    await runtime.pollNow();
    state.offline = true;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(polls(ref.deviceId)).toHaveLength(43);
    expect(runtime.hasPendingReport(ref.proxySessionId)).toBe(true);
    state.offline = false;
    state.running = false;
    state.receipts['c-1'] = 'accepted';
    state.assistant = { id: 'reply', content: 'Finished' };
    runtime.deviceOnline(ref.deviceId);
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.hasPendingReport(ref.proxySessionId)).toBe(false);
    expect(deps.saveReport).toHaveBeenCalledExactlyOnceWith(ref.workerId, null, 'reply');
    state.offline = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(polls(ref.deviceId)).toHaveLength(46);
    expect(deps.onTurnEnded).toHaveBeenCalledExactlyOnceWith(ref.proxySessionId, { status: 'done', finalText: 'Finished' });
    expect(state.enqueued).toHaveLength(0);
    runtime.stop();
  });

  it('settles the local receipt during offline backoff without waking the remote device', async () => {
    const { runtime, state, polls, deps } = setupPolling();
    state.offline = true;
    const delivery = { clientId: 'report', inputClientIds: ['c-1'], kind: 'manual' as const };
    runtime.track({ ...ref, pendingReport: { ...pendingReport, delivery } });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(runtime.isReachable(ref.proxySessionId)).toBe(false);
    vi.mocked(deps.readLeadReportReceipt).mockResolvedValue('accepted');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(deps.saveReport).toHaveBeenCalledExactlyOnceWith(ref.workerId, null, undefined, true);
    expect(runtime.hasPendingReport(ref.proxySessionId)).toBe(false);
    expect(polls(ref.deviceId)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(13_000);
    expect(polls(ref.deviceId)).toHaveLength(2);
    expect(deps.readLeadReportReceipt).toHaveBeenCalledTimes(2);
    runtime.stop();
  });

  it('moves fast polling and the pending turn to the new device without accepting the old poll', async () => {
    const { runtime, invoke, state, polls, deps } = setupPolling();
    const oldPoll = Promise.withResolvers<unknown>();
    try {
      runtime.track({ ...ref, pendingReport });
      runtime.track({ ...other, remoteSessionId: 'idle-session' });
      invoke.mockImplementationOnce(() => oldPoll.promise);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(polls(ref.deviceId)).toHaveLength(1);
      runtime.track({ ...ref, deviceId: other.deviceId });
      oldPoll.resolve({ sessions: [{ sessionId: ref.remoteSessionId, isTurnRunning: true }] });
      await vi.advanceTimersByTimeAsync(1_999);
      expect(runtime.hasPendingReport(ref.proxySessionId)).toBe(true);
      expect(deps.onTurnStarted).not.toHaveBeenCalled();
      expect(polls(other.deviceId)).toHaveLength(0);
      state.running = false;
      state.receipts['c-1'] = 'accepted';
      state.assistant = { id: 'reply', content: 'Finished' };
      await vi.advanceTimersByTimeAsync(1);
      expect(deps.onTurnEnded).toHaveBeenCalledExactlyOnceWith(ref.proxySessionId, { status: 'done', finalText: 'Finished' });
      expect(deps.saveReport).toHaveBeenCalledExactlyOnceWith(ref.workerId, null, 'reply');
      expect(runtime.hasPendingReport(ref.proxySessionId)).toBe(false);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(polls(ref.deviceId)).toHaveLength(1);
      expect(polls(other.deviceId)).toHaveLength(2);
      expect(state.enqueued).toHaveLength(0);
    } finally {
      runtime.stop();
      oldPoll.resolve({ sessions: [] });
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it.each(['rejected', 'accepted', 'unknown', 'replaced'] as const)(
    'handles a report in flight across a device change: %s', async outcome => {
      const { runtime, deps, state } = setupPolling();
      try {
        runtime.track({ ...ref, pendingReport });
        await runtime.runReportDelivery(ref.proxySessionId, ['c-1'], async (_id, reject) => {
          runtime.track({
            ...ref, deviceId: other.deviceId, pendingReport,
            workerId: outcome === 'replaced' ? other.workerId : ref.workerId,
          });
          if (outcome === 'unknown') {
            await runtime.pollNow();
            expect(deps.readLeadReportReceipt).not.toHaveBeenCalled();
          }
          if (outcome === 'rejected') reject();
          return outcome === 'accepted' || outcome === 'replaced';
        }, Boolean);
        if (outcome === 'accepted') {
          expect(runtime.hasPendingReport(ref.proxySessionId)).toBe(false);
          expect(deps.saveReport).toHaveBeenLastCalledWith(ref.workerId, null, undefined, true);
        } else if (outcome === 'replaced') {
          expect(runtime.hasPendingReport(ref.proxySessionId)).toBe(true);
          expect(deps.saveReport).toHaveBeenCalledTimes(1);
        } else {
          state.running = false;
          state.receipts['c-1'] = 'accepted';
          state.assistant = { id: 'reply', content: 'Finished' };
          await runtime.pollNow();
          if (outcome === 'rejected') {
            expect(deps.saveReport).toHaveBeenNthCalledWith(2, ref.workerId, pendingReport, undefined);
            expect(deps.onTurnEnded).toHaveBeenCalledExactlyOnceWith(ref.proxySessionId, { status: 'done', finalText: 'Finished' });
          } else {
            expect(deps.onTurnEnded).not.toHaveBeenCalled();
            expect(runtime.hasPendingReport(ref.proxySessionId)).toBe(true);
          }
        }
      } finally {
        runtime.stop();
      }
    },
  );

  it('keeps the outstanding Lead receipt across a device change and settles it once', async () => {
    const { runtime, deps } = setupPolling();
    try {
      runtime.track({ ...ref, pendingReport });
      await runtime.runReportDelivery(ref.proxySessionId, ['c-1'], async () => false, Boolean);
      runtime.track({ ...ref, deviceId: other.deviceId });
      vi.mocked(deps.readLeadReportReceipt).mockResolvedValue('accepted');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(deps.saveReport).toHaveBeenLastCalledWith(ref.workerId, null, undefined, true);
      expect(runtime.hasPendingReport(ref.proxySessionId)).toBe(false);
      expect(deps.onTurnEnded).not.toHaveBeenCalled();
      expect(deps.saveReport).toHaveBeenCalledTimes(2);
    } finally {
      runtime.stop();
    }
  });

  it('keeps a slow device single-flight, remembers an online signal and lets the other device run', async () => {
    const { runtime, invoke, polls, timerFired } = setupPolling();
    const slow = Promise.withResolvers<unknown>();
    try {
      invoke.mockImplementationOnce(() => slow.promise);
      runtime.track({ ...ref, pendingReport });
      runtime.track({ ...other, pendingReport });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(polls(ref.deviceId)).toHaveLength(1);
      expect(polls(other.deviceId)).toHaveLength(5);
      expect(timerFired).toHaveBeenCalledTimes(5);
      runtime.deviceOnline(ref.deviceId);
      runtime.deviceOnline(ref.deviceId);
      expect(polls(ref.deviceId)).toHaveLength(1);
      slow.reject(new Error('[DEVICE_OFFLINE] late failure'));
      await vi.advanceTimersByTimeAsync(1);
      expect(polls(ref.deviceId)).toHaveLength(2);
      expect(runtime.isReachable(ref.proxySessionId)).toBe(true);
      expect(runtime.isTurnRunning(ref.proxySessionId)).toBe(true);
    } finally {
      runtime.stop();
      slow.resolve({ sessions: [] });
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('keeps one poll in flight when the last Worker is replaced on the same device', async () => {
    const { runtime, invoke, polls } = setupPolling();
    const pending = Promise.withResolvers<unknown>();
    const replacement = { ...other, deviceId: ref.deviceId, pendingReport };
    try {
      invoke.mockImplementationOnce(() => pending.promise);
      runtime.track(ref);
      const first = runtime.pollNow();
      runtime.untrack(ref.proxySessionId);
      runtime.track(replacement);
      await vi.advanceTimersByTimeAsync(6_000);
      await runtime.pollNow();
      expect(polls(ref.deviceId)).toHaveLength(1);
      pending.reject(new Error('[DEVICE_OFFLINE] previous Worker'));
      await first;
      expect(runtime.isReachable(replacement.proxySessionId)).toBe(true);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(polls(ref.deviceId)).toHaveLength(2);
      expect(runtime.isTurnRunning(replacement.proxySessionId)).toBe(true);
    } finally {
      runtime.stop();
      pending.resolve({ sessions: [] });
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it.each([false, true])('retires only the empty device that started the poll (reset=%s)', async reset => {
    const { runtime, invoke, polls } = setupPolling();
    const pending = Promise.withResolvers<unknown>();
    try {
      invoke.mockImplementationOnce(() => pending.promise);
      runtime.track(ref);
      const first = runtime.pollNow();
      runtime.untrack(ref.proxySessionId);
      if (reset) {
        runtime.reset();
        runtime.track(ref);
      }
      pending.resolve({ sessions: [] });
      await first;
      expect(vi.getTimerCount()).toBe(reset ? 1 : 0);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(polls(ref.deviceId)).toHaveLength(reset ? 2 : 1);
    } finally {
      runtime.stop();
      pending.resolve({ sessions: [] });
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('drops old timers and in-flight results across owner changes, reset and stop', async () => {
    let current = true;
    const { runtime, invoke, polls, deps } = setupPolling(() => current);
    const pending = Promise.withResolvers<unknown>();
    try {
      invoke.mockImplementationOnce(() => pending.promise);
      runtime.track({ ...ref, pendingReport });
      runtime.track(other);
      await vi.advanceTimersByTimeAsync(2_000);
      current = false;
      runtime.deviceOnline(ref.deviceId);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(polls(other.deviceId)).toHaveLength(0);
      runtime.reset();
      current = true;
      runtime.track(ref);
      pending.resolve({ sessions: [{ sessionId: ref.remoteSessionId, isTurnRunning: true }] });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(runtime.isTurnRunning(ref.proxySessionId)).toBe(false);
      expect(deps.onTurnStarted).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);
      runtime.stop();
      runtime.deviceOnline(ref.deviceId);
      await runtime.pollNow();
      expect(polls(ref.deviceId)).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      runtime.stop();
      pending.resolve({ sessions: [] });
      await vi.advanceTimersByTimeAsync(0);
    }
  });
});

describe('orca remote worker runtime', () => {
  it.each(['LAZY_CREATE_FAILED', 'REHYDRATE_FAILED'])('notifies the Lead once about its %s head and still bridges the recovered input', async code => {
    const { runtime, deps, state } = setup();
    await runtime.dispatch({ proxySessionId: ref.proxySessionId, rawContent: 'Run', clientId: 'original', initialTask: code === 'LAZY_CREATE_FAILED' });
    const head = state.enqueued[0] as AgentInputProjection['pendingQueue'][number];
    state.inputProjection = {
      pendingQueue: [head],
      error: `${code}: [SUBSCRIPTION_ACCOUNT_UNAVAILABLE] private account details`,
      recovery: { kind: 'queue-head', clientId: 'unrelated' },
    };
    await runtime.pollNow();
    expect(deps.notifyBlockedInput).not.toHaveBeenCalled();
    state.inputProjection.recovery = { kind: 'queue-head', clientId: head.clientId };
    await runtime.pollNow();
    await runtime.pollNow();
    expect(deps.notifyBlockedInput).toHaveBeenCalledTimes(1);
    expect(deps.onTurnEnded).not.toHaveBeenCalled();
    state.inputProjection = {};
    state.receipts.original = 'accepted';
    state.assistant = { id: 'reply', content: 'Finished' };
    await runtime.pollNow();
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledExactlyOnceWith(ref.proxySessionId, { status: 'done', finalText: 'Finished' });
    expect(state.enqueued).toHaveLength(1);
  });

  it('settles a withdrawn head with the following assignment after its reply', async () => {
    const { runtime, deps, state } = setup();
    for (const clientId of ['a', 'b']) {
      await runtime.dispatch({ proxySessionId: ref.proxySessionId, rawContent: clientId, clientId, initialTask: clientId === 'a' });
    }
    state.receipts.a = 'removed';
    await runtime.pollNow();
    expect(runtime.hasPendingReport(ref.proxySessionId)).toBe(true);
    expect(deps.onTurnEnded).not.toHaveBeenCalled();
    state.receipts.b = 'accepted';
    state.assistant = { id: 'reply-b', content: 'B finished' };
    await runtime.pollNow();
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledExactlyOnceWith(ref.proxySessionId, { status: 'done', finalText: 'B finished' });
    expect(runtime.hasPendingReport(ref.proxySessionId)).toBe(false);
    expect(deps.saveReport).toHaveBeenLastCalledWith(ref.workerId, null, 'reply-b');
    expect(state.enqueued).toHaveLength(2);
  });

  it.each(['pending', 'accepted', 'removed', 'unknown'] as const)(
    'reconciles a persisted report handoff with a %s Lead receipt while the Worker is offline', async receipt => {
      const first = setup();
      await first.runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'Review', clientId: 'c-1' });
      let saved: OrcaRemotePendingReport | null = null;
      vi.mocked(first.deps.saveReport).mockImplementation(async (_worker, pending) => {
        if (!pending) throw new Error('crash before retirement');
        saved = structuredClone(pending);
      });
      const deliver = vi.fn(async (id: string) => {
        expect(saved?.delivery?.clientId).toBe(id);
        return { accepted: true };
      });
      await expect(first.runtime.runReportDelivery('proxy-1', ['c-1'], deliver, r => r.accepted))
        .rejects.toThrow('crash before retirement');
      expect(deliver).toHaveBeenCalledOnce();
      first.runtime.stop();

      const restored = setup({ offline: true });
      restored.runtime.untrack('proxy-1');
      restored.runtime.track({ ...ref, pendingReport: structuredClone(saved) });
      vi.mocked(restored.deps.readLeadReportReceipt).mockResolvedValue(receipt);
      await restored.runtime.pollNow();
      expect(restored.deps.readLeadReportReceipt).toHaveBeenCalledWith('lead-1', 'report-1');
      expect(restored.deps.onTurnEnded).not.toHaveBeenCalled();
      expect(restored.runtime.hasPendingReport('proxy-1')).toBe(receipt === 'unknown');
      if (receipt === 'unknown') {
        const resend = vi.fn(async () => true);
        await expect(restored.runtime.runReportDelivery('proxy-1', ['c-1'], resend, Boolean, { alreadyReported: true }))
          .rejects.toThrow('REPORT_DELIVERY_UNCONFIRMED');
        expect(resend).not.toHaveBeenCalled();
        expect(restored.deps.saveReport).not.toHaveBeenCalled();
      } else expect(restored.deps.saveReport).toHaveBeenCalledWith('worker-1', null, undefined, true);
      restored.runtime.stop();
    },
  );

  it('preserves an automatic error status and newer assignment while retiring the report', async () => {
    const h = setup();
    await h.runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'A', clientId: 'a' });
    await h.runtime.runReportDelivery('proxy-1', ['a'], async () => {
      await h.runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'B', clientId: 'b' });
      return true;
    }, Boolean, { messageId: 'error-reply', alreadyReported: true });
    expect(h.runtime.hasPendingReport('proxy-1')).toBe(true);
    expect(h.deps.saveReport).toHaveBeenLastCalledWith('worker-1', {
      clientIds: ['b'], baselineMessageId: 'msg-0',
    }, 'error-reply');
    expect(h.runtime.get('proxy-1')?.lastBridgedMessageId).toBe('error-reply');
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) await h.runtime.runReportDelivery('proxy-1', ['b'], async id => {
      ids.push(id); return true;
    }, Boolean);
    expect(new Set(ids).size).toBe(2);
    h.runtime.stop();
  });

  it('does not send when the handoff intent cannot be persisted', async () => {
    const h = setup();
    await h.runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'A', clientId: 'a' });
    vi.mocked(h.deps.saveReport).mockRejectedValueOnce(new Error('disk unavailable'));
    const deliver = vi.fn(async () => true);
    await expect(h.runtime.runReportDelivery('proxy-1', ['a'], deliver, Boolean)).rejects.toThrow('disk unavailable');
    expect(deliver).not.toHaveBeenCalled();
    await h.runtime.runReportDelivery('proxy-1', ['a'], deliver, Boolean);
    expect(deliver).toHaveBeenCalledOnce();
    h.runtime.stop();
  });

  it.each(['rejected', 'unknown', 'receipt-won'] as const)('keeps report retry evidence distinct: %s', async outcome => {
    const h = setup();
    await h.runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'A', clientId: 'a' });
    if (outcome === 'receipt-won') vi.mocked(h.deps.readLeadReportReceipt).mockResolvedValue('accepted');
    await h.runtime.runReportDelivery('proxy-1', ['a'], async (_id, onRejected) => {
      if (outcome !== 'unknown') onRejected();
      return false;
    }, Boolean);
    if (outcome === 'receipt-won') {
      expect(h.runtime.hasPendingReport('proxy-1')).toBe(false);
    } else if (outcome === 'rejected') {
      expect(h.runtime.hasPendingReport('proxy-1')).toBe(true);
      const retry = vi.fn(async () => true);
      await h.runtime.runReportDelivery('proxy-1', ['a'], retry, Boolean);
      expect(retry).toHaveBeenCalledOnce();
    } else {
      const retry = vi.fn(async () => true);
      await expect(h.runtime.runReportDelivery('proxy-1', ['a'], retry, Boolean, { alreadyReported: true })).rejects.toThrow('REPORT_DELIVERY_UNCONFIRMED');
      expect(retry).not.toHaveBeenCalled();
    }
    h.runtime.stop();
  });

  it('retires a confirmed old handoff after the bounded pending inputs have advanced', async () => {
    const h = setup({ offline: true });
    const newer = Array.from({ length: 64 }, (_, i) => `new-${i}`);
    h.runtime.untrack('proxy-1');
    h.runtime.track({ ...ref, pendingReport: { clientIds: newer, baselineMessageId: 'new-baseline',
      delivery: { clientId: 'old-report', inputClientIds: ['old-input'], kind: 'manual' },
    } });
    vi.mocked(h.deps.readLeadReportReceipt).mockResolvedValue('accepted');
    await h.runtime.pollNow();
    expect(h.deps.saveReport).toHaveBeenCalledWith('worker-1', { clientIds: newer, baselineMessageId: 'new-baseline' });
    expect(h.runtime.hasPendingReport('proxy-1')).toBe(true);
    const send = vi.fn(async () => true);
    await h.runtime.runReportDelivery('proxy-1', ['new-0'], send, Boolean);
    expect(send).toHaveBeenCalledOnce();
    h.runtime.stop();
  });

  it.each(['accepted', 'rejected', 'write-failed', 'crash-after-write'] as const)('atomically replaces an unknown report for a new explicit send: %s', async mode => {
    const h = setup({ offline: true });
    const old: OrcaRemotePendingReport = { clientIds: ['a'], baselineMessageId: null,
      delivery: { clientId: 'old-report', inputClientIds: ['a'], kind: 'manual' },
    };
    h.runtime.untrack('proxy-1');
    h.runtime.track({ ...ref, pendingReport: old });
    let saved: OrcaRemotePendingReport | null = structuredClone(old);
    vi.mocked(h.deps.saveReport).mockImplementation(async (_worker, pending) => {
      if (mode === 'write-failed') throw new Error('disk failure');
      saved = structuredClone(pending);
      if (mode === 'crash-after-write') throw new Error('process exit after commit');
    });
    const send = vi.fn(async (id: string, onRejected: () => void) => {
      expect(saved).toMatchObject({ clientIds: ['a'], delivery: { clientId: id, inputClientIds: ['a'] } });
      expect(id).not.toBe('old-report');
      if (mode === 'rejected') { onRejected(); return false; }
      return true;
    });
    const result = h.runtime.runReportDelivery('proxy-1', ['a'], send, Boolean);
    if (mode === 'accepted' || mode === 'rejected') {
      await result;
      expect(send).toHaveBeenCalledOnce();
      if (mode === 'accepted') expect(saved).toBeNull();
      else expect(saved).toMatchObject({ clientIds: ['a'], delivery: {
        clientId: 'old-report', inputClientIds: ['a'], kind: 'manual',
      } });
    } else {
      await expect(result).rejects.toThrow(mode === 'write-failed' ? 'disk failure' : 'process exit');
      expect(send).not.toHaveBeenCalled();
      expect(saved?.delivery?.clientId).toBe(mode === 'write-failed' ? 'old-report' : 'report-1');
      expect(saved?.clientIds).toEqual(['a']);
      h.runtime.untrack('proxy-1');
      h.runtime.track({ ...ref, pendingReport: saved });
      await h.runtime.pollNow();
      expect(h.deps.onTurnEnded).not.toHaveBeenCalled();
    }
    h.runtime.stop();
  });

  it('keeps overlapping unknown handoffs across restart and another explicit rejection', async () => {
    const h = setup({ offline: true });
    h.runtime.untrack('proxy-1');
    let saved: OrcaRemotePendingReport | null = { clientIds: ['a', 'old-only'], baselineMessageId: null,
      delivery: { clientId: 'old-report', inputClientIds: ['a', 'old-only'], kind: 'manual' } };
    vi.mocked(h.deps.saveReport).mockImplementation(async (_worker, pending) => { saved = structuredClone(pending); });
    h.runtime.track({ ...ref, pendingReport: saved });
    await h.runtime.runReportDelivery('proxy-1', ['a'], async () => false, Boolean);
    expect(saved).toMatchObject({ clientIds: ['a'], delivery: { clientId: 'report-1', previous: {
      clientId: 'old-report', inputClientIds: ['a'],
    } } });
    h.runtime.untrack('proxy-1');
    h.runtime.track({ ...ref, pendingReport: saved });
    await h.runtime.runReportDelivery('proxy-1', ['a'], async (_id, reject) => { reject(); return false; }, Boolean);
    expect(saved).toMatchObject({ clientIds: ['a'], delivery: { clientId: 'report-1', inputClientIds: ['a'],
      previous: { clientId: 'old-report', inputClientIds: ['a'] } } });
    h.state.offline = false;
    h.state.history = [
      { id: 'input-a', clientId: 'a', role: 'user', content: 'A' },
      { id: 'reply-a', role: 'assistant', content: 'Completed A' },
    ];
    await h.runtime.pollNow();
    expect(h.deps.onTurnEnded).not.toHaveBeenCalled();
    h.runtime.stop();
  });

  it('allows only a verified new completed input to replace an unknown automatic report', async () => {
    const h = setup();
    h.runtime.stop();
    const send = vi.fn(async () => true);
    const contexts: string[][] = [];
    const runtime = createOrcaRemoteWorkerRuntime({ ...h.deps,
      captureTurnEnded: () => async (_turn, report) => {
        contexts.push(report.inputClientIds);
        return runtime.runReportDelivery('proxy-1', report.inputClientIds, send, Boolean,
          { messageId: report.messageId, alreadyReported: true });
      },
    });
    runtime.track({ ...ref, pendingReport: { clientIds: ['a'], baselineMessageId: 'msg-0',
      delivery: { clientId: 'old-report', inputClientIds: ['a'], kind: 'automatic', messageId: 'reply-a' },
    } });
    h.state.history = [
      { id: 'input-a', clientId: 'a', role: 'user', content: 'A' },
      { id: 'reply-a', role: 'assistant', content: 'Completed A' },
    ];
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'B', clientId: 'b' });
    runtime.confirmDispatchAccepted('proxy-1', 'b');
    await runtime.pollNow();
    expect(send).not.toHaveBeenCalled();
    h.state.receipts.b = 'accepted';
    h.state.history.push({ id: 'input-b', clientId: 'b', role: 'user', content: 'B' },
      { id: 'reply-b', role: 'assistant', content: 'Completed B' });
    await runtime.pollNow();
    expect(contexts).toEqual([['b']]);
    expect(send).toHaveBeenCalledOnce();
    expect(h.deps.saveReport).toHaveBeenCalledWith('worker-1', {
      clientIds: ['b'], baselineMessageId: 'msg-0',
      delivery: { clientId: 'report-1', inputClientIds: ['b'], kind: 'automatic', messageId: 'reply-b' },
    });
    expect(runtime.hasPendingReport('proxy-1')).toBe(false);
    expect(runtime.get('proxy-1')?.lastBridgedMessageId).toBe('reply-b');
    runtime.stop();
  });

  it('keeps polling device status while a manual report is awaiting Lead acceptance', async () => {
    const h = setup();
    await h.runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'A', clientId: 'a' });
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const report = h.runtime.runReportDelivery('proxy-1', ['a'], async () => { entered(); await gate; return true; }, Boolean);
    await started;
    try {
      await h.runtime.pollNow();
      expect(h.invoke).toHaveBeenCalledWith('mac-mini', 'maker:list-active', [{ summary: true, snapshotVersion: 2, orcaWorkerModelSessionIds: ['remote-1'] }]);
      expect(h.deps.readLeadReportReceipt).not.toHaveBeenCalled();
    } finally { release(); await report; h.runtime.stop(); }
  });
  it('refreshes an idle remotely executed Worker model identity on the existing poll', async () => {
    const h = setup({ modelIdentity: { agentKind: 'codex', model: 'gpt-5', effort: 'high',
      providerId: 'openai', modelGroupRouteName: 'Research route' } });
    await h.runtime.pollNow();
    expect(h.runtime.modelIdentity('proxy-1')).toMatchObject({ modelGroupRouteName: 'Research route' });
    vi.mocked(h.deps.onWorkerStateChanged).mockClear();
    h.state.modelIdentity = { agentKind: 'codex', model: 'gpt-5', effort: 'high', providerId: 'openai' };
    h.invoke.mockClear();
    await h.runtime.pollNow();
    expect(h.runtime.modelIdentity('proxy-1')).not.toHaveProperty('modelGroupRouteName');
    expect(h.deps.onWorkerStateChanged).toHaveBeenCalledWith('lead-1');
    expect(h.invoke).toHaveBeenCalledExactlyOnceWith('mac-mini', 'maker:list-active', [
      { summary: true, snapshotVersion: 2, orcaWorkerModelSessionIds: ['remote-1'] },
    ]);
    h.state.modelIdentity = undefined;
    await h.runtime.pollNow();
    expect(h.runtime.modelIdentity('proxy-1')).toBeUndefined();
    h.runtime.stop();
  });

  it('enqueues a Lead message on the execution device with the device task’s own settings', async () => {
    const { runtime, state } = setup();
    await expect(
      runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: '转写这段访谈', clientId: 'c-1' }),
    ).resolves.toEqual({ ok: true, mode: 'queued', agentKind: 'claude-code' });
    expect(state.enqueued).toHaveLength(1);
    expect(state.enqueued[0]).toMatchObject({
      clientId: 'c-1',
      durableDelivery: true,
      text: expect.stringContaining('[From Orca Lead]\n转写这段访谈'),
      origin: { kind: 'orca', senderLabel: 'Lead', displayText: '转写这段访谈' },
      createOpts: {
        agentKind: 'claude-code',
        workingDir: '/Users/demo/Interviews',
        model: 'claude-opus-5-5',
        resumeSessionId: 'sdk-1',
      },
    });
    expect((state.enqueued[0] as { text: string }).text).toContain('worker_id for tool calls is worker-1');
    expect(runtime.hasPendingReport('proxy-1')).toBe(true);
  });

  it('lists the Lead of a remote Worker only while its turn runs on a reachable computer', async () => {
    const { runtime, state } = setup();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: '转写', clientId: 'c-1' });
    expect(runtime.runningLeadSessionIds()).toEqual([]);
    state.running = true;
    await runtime.pollNow();
    expect(runtime.runningLeadSessionIds()).toEqual(['lead-1']);
    state.offline = true;
    await runtime.pollNow();
    expect(runtime.runningLeadSessionIds()).toEqual([]);
    state.offline = false;
    state.running = false;
    await runtime.pollNow();
    expect(runtime.runningLeadSessionIds()).toEqual([]);
  });

  it('refreshes the Lead when a remote Worker is removed while its turn runs', async () => {
    const { runtime, deps, state } = setup();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: '转写', clientId: 'c-1' });
    state.running = true;
    await runtime.pollNow();
    const seen: string[][] = [];
    vi.mocked(deps.onWorkerStateChanged).mockReset().mockImplementation(() => { seen.push(runtime.runningLeadSessionIds()); });
    runtime.untrack('proxy-1');
    expect(deps.onWorkerStateChanged).toHaveBeenCalledExactlyOnceWith('lead-1');
    expect(seen).toEqual([[]]);
  });

  it('reports the turn start once and the final reply once after the message was consumed', async () => {
    const { runtime, deps, state } = setup();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: '转写', clientId: 'c-1' });

    state.running = true;
    state.receipts['c-1'] = 'accepted';
    await runtime.pollNow();
    await runtime.pollNow();
    expect(deps.onTurnStarted).toHaveBeenCalledTimes(1);
    expect(runtime.isTurnRunning('proxy-1')).toBe(true);

    state.running = false;
    state.assistant = { id: 'msg-1', content: [{ type: 'text', text: '逐字稿已生成' }] };
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledWith('proxy-1', {
      status: 'done',
      finalText: '逐字稿已生成',
    });
    expect(deps.saveReport).toHaveBeenCalledWith('worker-1', null, 'msg-1');
    expect(runtime.hasPendingReport('proxy-1')).toBe(false);

    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledTimes(1);
  });

  it('retires a manual report before the first running poll without auto-reporting it again', async () => {
    const { runtime, deps, state } = setup();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'report', clientId: 'c-1' });
    await expect(runtime.captureReportSettlement('proxy-1', ['c-1'])()).resolves.toBe(true);
    expect(deps.saveReport).toHaveBeenLastCalledWith('worker-1', null);
    state.running = true;
    await runtime.pollNow();
    state.running = false;
    state.receipts['c-1'] = 'accepted';
    state.assistant = { id: 'msg-1', content: 'already reported' };
    await runtime.pollNow();
    expect(deps.onTurnStarted).not.toHaveBeenCalled();
    expect(deps.onTurnEnded).not.toHaveBeenCalled();
    expect(runtime.hasPendingReport('proxy-1')).toBe(false);
  });

  it('does not let an older manual report settle a newly dispatched task', async () => {
    const { runtime } = setup();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'old', clientId: 'c-1' });
    const settleOld = runtime.captureReportSettlement('proxy-1', ['c-1']);
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'new', clientId: 'c-2' });
    await expect(settleOld()).resolves.toBe(false);
    expect(runtime.hasPendingReport('proxy-1')).toBe(true);
  });

  it.each([false, true])('reports queued B after A reports, restored=%s', async (restore) => {
    const { runtime, deps, state } = setup();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'A', clientId: 'a' });
    state.receipts.a = 'accepted';
    state.running = true;
    await runtime.pollNow();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'B', clientId: 'b' });

    await expect(runtime.captureReportSettlement('proxy-1', ['a'])()).resolves.toBe(false);
    expect(state.receipts.b).toBe('pending');
    expect(runtime.hasPendingReport('proxy-1')).toBe(true);
    expect(deps.saveReport).toHaveBeenLastCalledWith('worker-1', {
      clientIds: ['b'], baselineMessageId: 'msg-0',
    });
    if (restore) {
      runtime.untrack('proxy-1');
      runtime.track({ ...ref, pendingReport: { clientIds: ['b'], baselineMessageId: 'msg-0' } });
    }
    state.receipts.b = 'accepted';
    state.running = false;
    state.assistant = { id: 'result-b', content: 'B completed' };
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledExactlyOnceWith('proxy-1', {
      status: 'done', finalText: 'B completed',
    });
  });

  it('waits for an in-flight running notification before settling a manual report', async () => {
    const { runtime, deps, state } = setup();
    let release!: () => void;
    vi.mocked(deps.onTurnStarted).mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'report', clientId: 'c-1' });
    state.running = true;
    const poll = runtime.pollNow();
    await vi.waitFor(() => expect(deps.onTurnStarted).toHaveBeenCalledTimes(1));
    const settled = runtime.captureReportSettlement('proxy-1', ['c-1'])();
    expect(runtime.hasPendingReport('proxy-1')).toBe(true);
    release();
    await poll;
    await expect(settled).resolves.toBe(true);
    expect(runtime.hasPendingReport('proxy-1')).toBe(false);
  });

  it('keeps automatic reporting when an older peer supplies no input identity', async () => {
    const { runtime, deps, state } = setup();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'A', clientId: 'a' });
    await expect(runtime.captureReportSettlement('proxy-1')()).resolves.toBe(false);
    state.receipts.a = 'accepted';
    state.assistant = { id: 'result-a', content: 'A completed' };
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledExactlyOnceWith('proxy-1', {
      status: 'done', finalText: 'A completed',
    });
  });

  it('keeps an enqueued input confirmable when its device changes before the response arrives', async () => {
    const { runtime, invoke, deps, state } = setup();
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (device, channel, args) => {
      const result = await original(device, channel, args);
      if (channel === 'maker:input:enqueue') runtime.track({ ...ref, deviceId: 'other-device' });
      return result;
    });
    await expect(runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'A', clientId: 'a' }))
      .resolves.toMatchObject({ ok: true, mode: 'queued' });
    state.receipts.a = 'accepted';
    state.assistant = { id: 'reply-a', content: 'Finished' };
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledExactlyOnceWith('proxy-1', { status: 'done', finalText: 'Finished' });
    expect(state.enqueued).toHaveLength(1);
    expect(runtime.hasPendingReport('proxy-1')).toBe(false);
  });

  it('rolls back only the unsent input when the device changes before enqueue', async () => {
    const { runtime, deps, state } = setup();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'A', clientId: 'a' });
    const result = await runtime.dispatch({
      proxySessionId: 'proxy-1', rawContent: 'B', clientId: 'b',
      beforeEnqueue: () => runtime.track({ ...ref, deviceId: 'other-device' }),
    });
    expect(result).toMatchObject({ ok: false, code: 'SEND_FAILED' });
    expect(state.enqueued).toHaveLength(1);
    expect(deps.saveReport).toHaveBeenLastCalledWith(ref.workerId, expect.objectContaining({ clientIds: ['a'] }), undefined);
    state.receipts.a = 'accepted';
    state.assistant = { id: 'reply-a', content: 'First result' };
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledExactlyOnceWith('proxy-1', { status: 'done', finalText: 'First result' });
    expect(runtime.hasPendingReport('proxy-1')).toBe(false);
  });

  it('does not resurrect reported A when B is prepared during settlement then rejected', async () => {
    const { runtime, deps, state, invoke } = setup();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'A', clientId: 'a' });
    let release!: () => void;
    vi.mocked(deps.saveReport).mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const settle = runtime.captureReportSettlement('proxy-1', ['a'])();
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    invoke.mockClear();
    const dispatch = runtime.dispatch({
      proxySessionId: 'proxy-1', rawContent: 'B', clientId: 'b',
      beforeEnqueue: () => { throw new Error('B rejected'); },
    }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith(ref.deviceId, 'local-db:sessions:get', ['remote-1']));
    release();
    await settle;
    expect(await dispatch).toMatchObject({ message: 'B rejected' });
    expect(runtime.hasPendingReport('proxy-1')).toBe(false);
    expect(deps.saveReport).toHaveBeenLastCalledWith('worker-1', null, undefined);
    state.receipts.a = 'accepted';
    state.assistant = { id: 'result-a', content: 'already reported' };
    await runtime.pollNow();
    expect(deps.onTurnEnded).not.toHaveBeenCalled();
  });

  it('preserves automatic reporting when persisting manual settlement fails', async () => {
    const { runtime, deps, state } = setup();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'report', clientId: 'c-1' });
    vi.mocked(deps.saveReport).mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(runtime.captureReportSettlement('proxy-1', ['c-1'])()).rejects.toThrow('storage unavailable');
    expect(runtime.hasPendingReport('proxy-1')).toBe(true);
    state.receipts['c-1'] = 'accepted';
    state.assistant = { id: 'msg-1', content: 'result' };
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledTimes(1);
  });

  it('preserves B prepared while the Team settlement is waiting', async () => {
    const { runtime, deps, invoke, state } = setup();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'A', clientId: 'a' });
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const settle = runtime.captureReportSettlement('proxy-1', ['a'], async commit => {
      entered(); await gate; await commit(true);
    })();
    try {
      await started;
      invoke.mockClear();
      const dispatch = runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'B', clientId: 'b' });
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith(ref.deviceId, 'local-db:sessions:get', ['remote-1']));
      release();
      await expect(settle).resolves.toBe(false);
      await dispatch;
      expect(runtime.hasPendingReport('proxy-1')).toBe(true);
      expect(deps.saveReport).toHaveBeenLastCalledWith('worker-1', {
        clientIds: ['b'], baselineMessageId: 'msg-0',
      }, undefined);
      state.receipts.b = 'accepted';
      state.assistant = { id: 'result-b', content: 'B completed' };
      await runtime.pollNow();
      expect(deps.onTurnEnded).toHaveBeenCalledExactlyOnceWith('proxy-1', {
        status: 'done', finalText: 'B completed',
      });
    } finally { release(); await settle; }
  });

  it('keeps waiting while the message is still queued behind other input on the device', async () => {
    const { runtime, deps, state } = setup();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: '转写', clientId: 'c-1' });
    state.assistant = { id: 'msg-user-turn', content: '插话的回复' };
    await runtime.pollNow();
    expect(deps.onTurnEnded).not.toHaveBeenCalled();
    expect(runtime.hasPendingReport('proxy-1')).toBe(true);
  });

  it('does not report turns started by someone on the device itself', async () => {
    const { runtime, deps, state } = setup();
    state.running = true;
    await runtime.pollNow();
    expect(runtime.isTurnRunning('proxy-1')).toBe(true);
    state.running = false;
    state.assistant = { id: 'msg-9', content: '插话的回复' };
    await runtime.pollNow();
    expect(deps.onTurnStarted).not.toHaveBeenCalled();
    expect(deps.onTurnEnded).not.toHaveBeenCalled();
  });

  it('reports the Lead reply across pages instead of a later phone reply or its terminal error', async () => {
    const { runtime, deps, state, invoke } = setup({ history: [] });
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'Lead task', clientId: 'c-1' });
    state.receipts['c-1'] = 'accepted';
    state.history = [
      { id: 'lead-input', clientId: 'c-1', role: 'user', content: 'Lead task' },
      { id: 'lead-progress', role: 'assistant', content: 'Lead progress' },
      { id: 'lead-final', role: 'assistant', content: 'Lead final' },
      ...Array.from({ length: 80 }, (_, i): FakeHistoryMessage[] => [
        { id: `phone-input-${i}`, clientId: `phone-${i}`, role: 'user', content: 'Phone input' },
        { id: `phone-reply-${i}`, role: 'assistant', content: 'Phone reply' },
      ]).flat(),
    ];
    state.terminalError = true;
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledWith('proxy-1', { status: 'done', finalText: 'Lead final' });
    expect(deps.saveReport).toHaveBeenCalledWith('worker-1', null, 'lead-final');
    expect(invoke.mock.calls.some(([, channel, args]) => channel === 'local-db:history:messages'
      && (args[0] as { cursor: unknown }).cursor !== null)).toBe(true);
    expect(runtime.hasPendingReport('proxy-1')).toBe(false);
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledTimes(1);
  });

  it('keeps awaiting when only the later phone input has a reply', async () => {
    const { runtime, deps, state } = setup({ history: [] });
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'Lead task', clientId: 'c-1' });
    state.receipts['c-1'] = 'accepted';
    state.history = [
      { id: 'lead-input', clientId: 'c-1', role: 'user', content: 'Lead task' },
      { id: 'phone-input', clientId: 'phone-1', role: 'user', content: 'Phone input' },
      { id: 'phone-reply', role: 'assistant', content: 'Phone reply' },
    ];
    state.terminalError = true;
    await runtime.pollNow();
    expect(deps.onTurnEnded).not.toHaveBeenCalled();
    expect(runtime.hasPendingReport('proxy-1')).toBe(true);
  });

  it('continues a bounded history scan on the next poll instead of declaring a missing reply', async () => {
    const { runtime, deps, state } = setup({ history: [] });
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'Long task', clientId: 'c-1' });
    state.receipts['c-1'] = 'accepted';
    state.history = [
      { id: 'input-1', clientId: 'c-1', role: 'user', content: 'Long task' },
      ...Array.from({ length: 2001 }, (_, i): FakeHistoryMessage => ({
        id: `reply-${i}`, role: 'assistant', content: i === 2000 ? 'Final result' : 'Progress',
      })),
    ];
    await runtime.pollNow();
    expect(deps.onTurnEnded).not.toHaveBeenCalled();
    expect(runtime.hasPendingReport('proxy-1')).toBe(true);
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledWith('proxy-1', { status: 'done', finalText: 'Final result' });
  });

  it('discards a previous partial history scan when another dispatch is accepted', async () => {
    const { runtime, deps, state } = setup({ history: [] });
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'Long task', clientId: 'c-1' });
    state.receipts['c-1'] = 'accepted';
    state.history = [
      { id: 'input-1', clientId: 'c-1', role: 'user', content: 'Long task' },
      ...Array.from({ length: 2001 }, (_, i): FakeHistoryMessage => ({ id: `reply-${i}`, role: 'assistant', content: 'Old progress' })),
    ];
    await runtime.pollNow();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'New task', clientId: 'c-2' });
    state.receipts['c-2'] = 'accepted';
    state.history.push(
      { id: 'input-2', clientId: 'c-2', role: 'user', content: 'New task' },
      { id: 'reply-new', role: 'assistant', content: 'New result' },
    );
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledOnce();
    expect(deps.onTurnEnded).toHaveBeenCalledWith('proxy-1', { status: 'done', finalText: 'New result' });
  });

  it.each(['confirm', 'reject'])('ignores a stale accepted lifecycle %s while a newer dispatch is awaiting', async (action) => {
    const { coreRuntime, deps, state } = setup();
    await coreRuntime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'First', clientId: 'c-1' });
    await coreRuntime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'Second', clientId: 'c-2' });
    if (action === 'confirm') coreRuntime.confirmDispatchAccepted('proxy-1', 'c-1');
    else coreRuntime.rejectDispatchAcceptance('proxy-1', 'c-1');
    state.receipts = { 'c-1': 'accepted', 'c-2': 'accepted' };
    state.assistant = { id: 'reply-2', content: 'Second result' };
    await coreRuntime.pollNow();
    expect(deps.onTurnEnded).not.toHaveBeenCalled();
    expect(coreRuntime.hasPendingReport('proxy-1')).toBe(true);
    coreRuntime.confirmDispatchAccepted('proxy-1', 'c-2');
    await coreRuntime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledWith('proxy-1', { status: 'done', finalText: 'Second result' });
  });

  it('uses the latest accepted Lead input and ignores child Agent messages', async () => {
    const { runtime, deps, state } = setup({ history: [] });
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'First task', clientId: 'c-1' });
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'Second task', clientId: 'c-2' });
    state.receipts = { 'c-1': 'accepted', 'c-2': 'accepted' };
    state.history = [
      { id: 'input-1', clientId: 'c-1', role: 'user', content: 'First task' },
      { id: 'reply-1', role: 'assistant', content: 'First reply' },
      { id: 'input-2', clientId: 'c-2', role: 'user', content: 'Second task' },
      { id: 'child-input', role: 'user', content: 'Child task', agentMeta: { parentUuid: 'subagent-tool' } },
      { id: 'reply-2', role: 'assistant', content: 'Second reply' },
      { id: 'child-reply', role: 'assistant', content: 'Child reply', agentMeta: { parentUuid: 'subagent-tool' } },
      { id: 'phone-input', clientId: 'phone-1', role: 'user', content: 'Phone input' },
      { id: 'phone-reply', role: 'assistant', content: 'Phone reply' },
    ];
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledWith('proxy-1', { status: 'done', finalText: 'Second reply' });
    expect(deps.saveReport).toHaveBeenCalledWith('worker-1', null, 'reply-2');
  });

  it.each([
    { progress: true, leadDelivery: 'turn', status: 'done' },
    { progress: false, leadDelivery: 'steer', status: 'done' },
    { progress: false, leadDelivery: 'turn', status: 'error' },
  ] as const)('keeps the reply after a local steer ($leadDelivery, $status)', async ({ progress, leadDelivery, status }) => {
    const { runtime, deps, state } = setup({ history: [] });
    await runtime.dispatch({ proxySessionId: ref.proxySessionId, rawContent: 'Lead task', clientId: 'lead' });
    state.receipts.lead = 'accepted';
    state.history = [
      { id: 'request', clientId: 'lead', role: 'user', content: 'Lead task', agentMeta: { delivery: leadDelivery } },
    ];
    if (progress) state.history.push({ id: 'draft', role: 'assistant', content: 'Still working' });
    state.history.push(
      { id: 'steer', clientId: 'local', role: 'user', content: 'Include totals', agentMeta: { delivery: 'steer' } },
      { id: 'final', role: 'assistant', content: 'Total: 42' },
    );
    if (status === 'done') state.history.push(
      { id: 'next', clientId: 'phone', role: 'user', content: 'Another task', agentMeta: { delivery: 'turn' } },
      { id: 'other', role: 'assistant', content: 'Unrelated reply' },
    );
    state.terminalError = true;
    for (let i = 0; i < 16; i += 1) await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledExactlyOnceWith(ref.proxySessionId, { status, finalText: 'Total: 42' });
    expect(deps.saveReport).toHaveBeenCalledWith(ref.workerId, null, 'final');
    expect(state.enqueued).toHaveLength(1);
  });

  it('reports the reply after an automatic continue (usage reset or provider group switch) as the Lead result', async () => {
    const { runtime, deps, state } = setup({ history: [] });
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'Lead task', clientId: 'c-1' });
    state.receipts['c-1'] = 'accepted';
    state.history = [
      { id: 'lead-input', clientId: 'c-1', role: 'user', content: 'Lead task' },
      { id: 'partial', role: 'assistant', content: 'Half done' },
      { id: 'continue', clientId: 'auto-1', role: 'user', content: 'Continue', agentMeta: { autoResume: true } },
      { id: 'final', role: 'assistant', content: 'Finished on another computer' },
    ];
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledWith('proxy-1', { status: 'done', finalText: 'Finished on another computer' });
    expect(deps.saveReport).toHaveBeenCalledWith('worker-1', null, 'final');
  });

  const recoveryInfo = { attempt: 1, maxAttempts: 5, sessionTotal: 1 };
  const recoveringProjections: Array<{ phase: string; projection: Partial<AgentInputProjection> }> = [
    { phase: 'backoff', projection: { autoResumePending: recoveryInfo } },
    { phase: 'queued continuation', projection: { pendingQueue: [{
      clientId: 'continue-1', autoResume: true, retrySourceClientId: 'c-1',
    } as AgentInputProjection['pendingQueue'][number]] } },
    { phase: 'dispatch preparation', projection: { autoResumePending: recoveryInfo, turnInProgress: true } },
    { phase: 'vendor running after the idle snapshot', projection: { turnInProgress: true } },
    { phase: 'usage reset wait', projection: { usageLimitWait: { resumeAt: 1_900_000_000_000 } } },
    { phase: 'queued retry waiting for usage reset', projection: {
      usageLimitWait: { resumeAt: 1_900_000_000_000 },
      recovery: { kind: 'queue-head', clientId: 'retry-1' },
      pendingQueue: [{ clientId: 'retry-1', retrySourceClientId: 'c-1' } as AgentInputProjection['pendingQueue'][number]],
    } },
  ];
  it.each(recoveringProjections)('holds the dispatch during $phase and reports its recovered final once', async ({ projection }) => {
    const { runtime, deps, state } = setup({ history: [] });
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'Lead task', clientId: 'c-1' });
    state.receipts['c-1'] = 'accepted';
    state.history = [
      { id: 'lead-input', clientId: 'c-1', role: 'user', content: 'Lead task' },
      { id: 'partial', role: 'assistant', content: 'Progress before capacity error' },
    ];
    state.inputProjection = projection;
    state.terminalError = true;
    for (let i = 0; i < 16; i += 1) await runtime.pollNow();
    expect(deps.onTurnEnded).not.toHaveBeenCalled();
    expect(runtime.hasPendingReport('proxy-1')).toBe(true);
    state.inputProjection = { turnInProgress: false };
    state.terminalError = false;
    state.history.push(
      { id: 'continue', role: 'user', content: 'Continue', agentMeta: { autoResume: true } },
      { id: 'final', role: 'assistant', content: 'Recovered final' },
    );
    await runtime.pollNow();
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledExactlyOnceWith('proxy-1', { status: 'done', finalText: 'Recovered final' });
    expect(deps.saveReport).toHaveBeenLastCalledWith('worker-1', null, 'final');
  });

  it('reports a surfaced recovery failure once when the execution host gives up', async () => {
    const { runtime, deps, state } = setup({ inputProjection: { autoResumePending: recoveryInfo } });
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'Lead task', clientId: 'c-1' });
    state.receipts['c-1'] = 'accepted';
    state.terminalError = true;
    await runtime.pollNow();
    expect(deps.onTurnEnded).not.toHaveBeenCalled();
    state.inputProjection = { turnInProgress: false };
    await runtime.pollNow();
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledOnce();
    expect(deps.onTurnEnded).toHaveBeenCalledWith('proxy-1', expect.objectContaining({ status: 'error' }));
    expect(runtime.hasPendingReport('proxy-1')).toBe(false);
  });

  it.each([false, true])('discards the old history candidate when recovery starts during the history read (paged=%s)', async paged => {
    const { runtime, deps, state, invoke } = setup();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'Lead task', clientId: 'c-1' });
    state.receipts['c-1'] = 'accepted';
    state.assistant = { id: 'partial', content: 'Progress before capacity error' };
    if (paged) state.history = [
      { id: 'lead-input', clientId: 'c-1', role: 'user', content: 'Lead task' },
      ...Array.from({ length: 2001 }, (_, i): FakeHistoryMessage => ({ id: `partial-${i}`, role: 'assistant', content: 'Progress' })),
    ];
    const original = invoke.getMockImplementation()!;
    let inject = true;
    invoke.mockImplementation(async (deviceId, channel, args) => {
      const result = await original(deviceId, channel, args);
      if (inject && channel === 'local-db:history:messages' && (args[0] as { roles: string[] }).roles.includes('user')) {
        inject = false;
        state.inputProjection = { autoResumePending: recoveryInfo };
      }
      return result;
    });
    await runtime.pollNow();
    expect(deps.onTurnEnded).not.toHaveBeenCalled();
    state.inputProjection = {};
    state.assistant = { id: 'final', content: 'Recovered final' };
    state.history?.push({ id: 'final', role: 'assistant', content: 'Recovered final' });
    await runtime.pollNow();
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledExactlyOnceWith('proxy-1', { status: 'done', finalText: 'Recovered final' });
  });

  it('keeps a no-output recovery pending beyond the missing-reply budget', async () => {
    const { runtime, deps, state } = setup({ assistant: null });
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'Lead task', clientId: 'c-1' });
    state.receipts['c-1'] = 'accepted';
    state.inputProjection = { autoResumePending: recoveryInfo };
    for (let i = 0; i < 16; i += 1) await runtime.pollNow();
    expect(deps.onTurnEnded).not.toHaveBeenCalled();
    state.inputProjection = {};
    state.assistant = { id: 'final', content: 'Recovered first reply' };
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledExactlyOnceWith('proxy-1', { status: 'done', finalText: 'Recovered first reply' });
  });

  it('keeps another Worker on the same execution device reporting while one is recovering', async () => {
    const { runtime, deps, state, invoke } = setup();
    const pendingReport = { clientIds: ['c-1'], baselineMessageId: null };
    runtime.untrack('proxy-1');
    runtime.track({ ...ref, pendingReport });
    runtime.track({ ...ref, workerId: 'worker-2', proxySessionId: 'proxy-2', remoteSessionId: 'remote-2', pendingReport });
    state.receipts['c-1'] = 'accepted';
    state.assistant = { id: 'final', content: 'Other Worker result' };
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (deviceId, channel, args) => {
      const value = await original(deviceId, channel, args);
      return channel === 'maker:input:get-projection' && args[0] === 'remote-1'
        ? { ...(value as object), autoResumePending: recoveryInfo } : value;
    });
    await runtime.pollNow();
    expect(runtime.hasPendingReport('proxy-1')).toBe(true);
    expect(runtime.hasPendingReport('proxy-2')).toBe(false);
    expect(deps.onTurnEnded).toHaveBeenCalledExactlyOnceWith('proxy-2', { status: 'done', finalText: 'Other Worker result' });
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:list-active')).toHaveLength(1);
    expect(invoke.mock.calls.some(([, channel]) => channel === 'maker:abort-session' || channel === 'maker:input:enqueue')).toBe(false);
  });

  it('does not hold an older completed Lead reply for a later phone input waiting to recover', async () => {
    const { runtime, deps, state } = setup({ history: [] });
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'Lead task', clientId: 'c-1' });
    state.receipts['c-1'] = 'accepted';
    state.history = [
      { id: 'lead-input', clientId: 'c-1', role: 'user', content: 'Lead task' },
      { id: 'lead-final', role: 'assistant', content: 'Lead final' },
      { id: 'phone-input', clientId: 'phone-1', role: 'user', content: 'Phone task' },
    ];
    state.inputProjection = {
      autoResumePending: recoveryInfo,
      recovery: { kind: 'active-turn', item: { clientId: 'phone-1' } as AgentInputProjection['pendingQueue'][number] },
      pendingQueue: [{ clientId: 'phone-continue', autoResume: true, retrySourceClientId: 'phone-1' } as AgentInputProjection['pendingQueue'][number]],
    };
    state.terminalError = true;
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledExactlyOnceWith('proxy-1', { status: 'done', finalText: 'Lead final' });
  });

  it.each([false, true])('reports a completed Lead reply while an unrelated queue head waits for quota (continuation=%s)', async continuation => {
    const { runtime, deps, state } = setup({ history: [] });
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'Lead task', clientId: 'c-1' });
    state.receipts['c-1'] = 'accepted';
    state.history = [
      { id: 'lead-input', clientId: 'c-1', role: 'user', content: 'Lead task' },
      { id: 'lead-final', role: 'assistant', content: 'Lead final' },
      ...(continuation ? [{ id: 'phone-input', clientId: 'phone-1', role: 'user' as const, content: 'Phone task' }] : []),
    ];
    const queued = continuation
      ? { clientId: 'phone-continue', autoResume: true, retrySourceClientId: 'phone-1' }
      : { clientId: 'phone-1' };
    state.inputProjection = {
      usageLimitWait: { resumeAt: 1_900_000_000_000 },
      recovery: { kind: 'queue-head', clientId: queued.clientId },
      pendingQueue: [queued as AgentInputProjection['pendingQueue'][number]],
    };
    await runtime.pollNow();
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledExactlyOnceWith('proxy-1', { status: 'done', finalText: 'Lead final' });
    expect(deps.saveReport).toHaveBeenLastCalledWith('worker-1', null, 'lead-final');
    expect(runtime.hasPendingReport('proxy-1')).toBe(false);
  });

  it('retains a new dispatch accepted while reading the previous reply', async () => {
    const { runtime, deps, state, invoke } = setup();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'First task', clientId: 'c-1' });
    state.receipts['c-1'] = 'accepted';
    state.assistant = { id: 'reply-1', content: 'First reply' };
    const originalInvoke = invoke.getMockImplementation()!;
    let injected = false;
    invoke.mockImplementation(async (deviceId, channel, args) => {
      if (!injected && channel === 'local-db:history:messages'
        && (args[0] as { roles: string[] }).roles.includes('user')) {
        injected = true;
        await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'Second task', clientId: 'c-2' });
      }
      return originalInvoke(deviceId, channel, args);
    });
    await runtime.pollNow();
    expect(deps.onTurnEnded).not.toHaveBeenCalled();
    expect(runtime.hasPendingReport('proxy-1')).toBe(true);
    state.receipts['c-2'] = 'accepted';
    state.assistant = { id: 'reply-2', content: 'Second reply' };
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledWith('proxy-1', { status: 'done', finalText: 'Second reply' });
  });

  it('marks the device unreachable without failing the worker, then recovers and still reports', async () => {
    const { runtime, deps, state } = setup();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: '转写', clientId: 'c-1' });
    state.offline = true;
    await runtime.pollNow();
    expect(runtime.isReachable('proxy-1')).toBe(false);
    expect(deps.onWorkerStateChanged).toHaveBeenCalledWith('lead-1');
    expect(deps.onTurnEnded).not.toHaveBeenCalled();

    state.offline = false;
    state.receipts['c-1'] = 'accepted';
    state.assistant = { id: 'msg-1', content: '断线期间完成' };
    await runtime.pollNow();
    expect(runtime.isReachable('proxy-1')).toBe(true);
    expect(deps.onTurnEnded).toHaveBeenCalledWith('proxy-1', {
      status: 'done',
      finalText: '断线期间完成',
    });
  });

  it('fails a dispatch to an offline device instead of queueing it', async () => {
    const { runtime, state } = setup({ offline: true });
    const result = await runtime.dispatch({
      proxySessionId: 'proxy-1',
      rawContent: 'x',
      clientId: 'c-1',
    });
    expect(result).toMatchObject({ ok: false, code: 'DEVICE_UNREACHABLE' });
    expect(state.enqueued).toHaveLength(0);
    expect(runtime.hasPendingReport('proxy-1')).toBe(false);
  });

  it.each(['cc', 'codex', 'pi', 'acp'])('does not claim Agent %s accepted when the enqueue reply is lost and delivery is pending', async (agentKind) => {
    const lost = Object.assign(new Error('[INVOKE_TIMEOUT] no reply'), { inFlight: true });
    const { runtime, state, invoke } = setup({ agentKind, enqueueError: lost, receipts: { 'c-1': 'pending' } });
    await expect(
      runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'x', clientId: 'c-1' }),
    ).resolves.toEqual({ ok: true, mode: 'queued', agentKind: agentKind === 'cc' ? 'claude-code' : agentKind });
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:input:enqueue')).toHaveLength(1);
    expect(state.enqueued).toHaveLength(0);
    expect(runtime.hasPendingReport('proxy-1')).toBe(true);
  });

  it('keeps the plugin engine kind when the Lead hands work to a plugin engine Worker on another computer', async () => {
    const { runtime, state, invoke } = setup({ agentKind: 'acp' });
    await expect(runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'x', clientId: 'c-1' }))
      .resolves.toMatchObject({ ok: true, agentKind: 'acp' });
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:input:enqueue')).toHaveLength(1);
    expect(state.enqueued[0]).toMatchObject({ createOpts: { agentKind: 'acp' } });
  });

  const kinds = ['cc', 'codex', 'pi'] as const;
  it.each(kinds.flatMap(from => kinds.filter(to => to !== from).map(to => ({ from, to }))))(
    'reports the accepted input Agent after a pending $from → $to switch, even if the task switches again', async ({ from, to }) => {
      const { runtime, state, invoke } = setup({ agentKind: from });
      const original = invoke.getMockImplementation()!;
      invoke.mockImplementation(async (deviceId, channel, args) => {
        const result = await original(deviceId, channel, args);
        if (channel === 'maker:input:enqueue') {
          state.acceptedAgents['c-1'] = to;
          state.receipts['c-1'] = 'accepted';
          state.agentKind = from;
        }
        return result;
      });
      await expect(runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'task', clientId: 'c-1' }))
        .resolves.toMatchObject({ ok: true, mode: 'dispatched', agentKind: to === 'cc' ? 'claude-code' : to });
      expect(state.enqueued[0]).toMatchObject({ createOpts: { agentKind: from === 'cc' ? 'claude-code' : from } });
      expect(invoke).toHaveBeenCalledWith('mac-mini', 'local-db:messages:around-client-id',
        ['remote-1', 'c-1', { radius: 0, contentCharLimit: 1 }]);
    },
  );

  it.each(['read-failed', 'old-peer', 'wrong-client', 'wrong-role'])('keeps delivered input queued when accepted-Agent evidence is %s', async reason => {
    const { runtime, state, invoke } = setup();
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (deviceId, channel, args) => {
      if (channel === 'local-db:messages:around-client-id') {
        if (reason === 'read-failed') throw new Error('[INVOKE_TIMEOUT] no reply');
        return [{ clientId: reason === 'wrong-client' ? 'other' : 'c-1',
          role: reason === 'wrong-role' ? 'assistant' : 'user',
          ...(reason === 'old-peer' ? {} : { agentKind: 'pi' }) }];
      }
      return original(deviceId, channel, args);
    });
    await expect(runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'task', clientId: 'c-1' }))
      .resolves.toMatchObject({ ok: true, mode: 'queued' });
    expect(state.enqueued).toHaveLength(1);
    expect(runtime.hasPendingReport('proxy-1')).toBe(true);
    expect(runtime.isReachable('proxy-1')).toBe(true);
  });

  it.each(['unknown', 'old-peer', 'read-error'])('reconciles the original input after %s', async reason => {
    const { runtime, state, deps, invoke } = setup({ enqueueError: Object.assign(new Error('lost'), { inFlight: true }) });
    const original = invoke.getMockImplementation()!;
    let awaitingReceipt = true;
    invoke.mockImplementation(async (device, channel, args) => {
      if (awaitingReceipt && channel === 'maker:input:get-projection') {
        if (reason === 'read-error') throw new Error('unavailable');
        if (reason === 'old-peer') return {};
      }
      return original(device, channel, args);
    });
    await expect(runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'work', clientId: 'c-1', initialTask: true }))
      .resolves.toMatchObject({ mode: 'unknown' });
    expect(runtime.hasPendingReport('proxy-1')).toBe(true);
    awaitingReceipt = false;
    state.receipts['c-1'] = 'accepted';
    state.running = true;
    await runtime.pollNow();
    expect(deps.onTurnStarted).toHaveBeenCalledOnce();
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:input:enqueue')).toHaveLength(1);
  });

  it('recovers the accepting Agent after a lost enqueue acknowledgement without resending', async () => {
    const lost = Object.assign(new Error('[INVOKE_TIMEOUT] no reply'), { inFlight: true });
    const { runtime, invoke } = setup({ agentKind: 'cc', enqueueError: lost,
      receipts: { 'c-1': 'accepted' }, acceptedAgents: { 'c-1': 'pi' } });
    await expect(runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'task', clientId: 'c-1' }))
      .resolves.toMatchObject({ ok: true, mode: 'dispatched', agentKind: 'pi' });
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'maker:input:enqueue')).toHaveLength(1);
  });

  it('does not re-report an already bridged reply and ends with an error when no new reply appears', async () => {
    const { runtime, deps, state } = setup({ assistant: { id: 'msg-0', content: '旧回复' } });
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'x', clientId: 'c-1' });
    state.receipts['c-1'] = 'accepted';
    for (let i = 0; i < 14; i += 1) await runtime.pollNow();
    expect(deps.onTurnEnded).not.toHaveBeenCalled();
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledWith(
      'proxy-1',
      expect.objectContaining({ status: 'error' }),
    );
    expect(deps.onTurnReport).toHaveBeenCalledExactlyOnceWith({
      proxySessionId: 'proxy-1', inputClientIds: ['c-1'], senderMessageClientId: 'c-1',
    });
  });

  it.each([
    { input: { id: 'input', clientId: 'c-1', role: 'user' as const, content: 'Lead task' }, polls: 1, anchor: 'c-1' },
    { input: { id: 'hidden', clientId: 'c-1', role: 'user' as const, content: '[UI_ACTION_TRIGGER] hidden' }, polls: 1 },
    { input: { id: 'other', clientId: 'other-turn', role: 'user' as const, content: 'Other task' }, polls: 15 },
  ])('reports a failed terminal with a source only for a visible matching input ($input.id)', async ({ input, polls, anchor }) => {
    const { runtime, deps, state } = setup();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'x', clientId: 'c-1' });
    state.receipts['c-1'] = 'accepted';
    state.terminalError = true;
    state.history = [input];
    for (let poll = 0; poll < polls; poll += 1) await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledWith(
      'proxy-1',
      expect.objectContaining({ status: 'error' }),
    );
    expect(deps.onTurnReport).toHaveBeenCalledExactlyOnceWith({
      proxySessionId: 'proxy-1', inputClientIds: ['c-1'], ...(anchor ? { senderMessageClientId: anchor } : {}),
    });
  });

  it.each([1, 2])('retires a restored report when projection %i confirms its session is gone', async missingAt => {
    const { runtime, deps, invoke, state } = setup({
      receipts: { a: 'accepted' }, assistant: { id: 'reply-a', content: 'Unverified candidate' },
    });
    runtime.stop();
    const original = invoke.getMockImplementation()!;
    let projections = 0;
    invoke.mockImplementation(async (device, channel, args) => {
      if (channel === 'maker:list-active') return { sessions: [] };
      if (channel === 'maker:input:get-projection' && ++projections === missingAt) {
        throw new Error('[NOT_FOUND] Session remote-1 not found');
      }
      return original(device, channel, args);
    });
    const restored = createOrcaRemoteWorkerRuntime(deps);
    restored.track({ ...ref, pendingReport: { clientIds: ['a'], baselineMessageId: null } });
    const scheduled = vi.mocked(deps.setTimeout).mock.lastCall!;
    expect(scheduled[1]).toBe(2_000);
    scheduled[0]();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(deps.setTimeout).toHaveBeenLastCalledWith(expect.any(Function), 15_000);
    expect(deps.onTurnEnded).toHaveBeenCalledExactlyOnceWith('proxy-1', {
      status: 'error', finalText: '', diagnostic: expect.stringContaining('无法确认'),
    });
    expect(deps.onTurnReport).toHaveBeenCalledWith({ proxySessionId: 'proxy-1', inputClientIds: ['a'] });
    expect(deps.saveReport).toHaveBeenCalledExactlyOnceWith('worker-1', null, undefined);
    expect(restored.hasPendingReport('proxy-1')).toBe(false);
    expect(restored.isRemote('proxy-1')).toBe(true);
    await restored.pollNow();
    restored.stop();
    const restarted = createOrcaRemoteWorkerRuntime(deps);
    restarted.track({ ...ref, pendingReport: vi.mocked(deps.saveReport).mock.lastCall![1] });
    await restarted.pollNow();
    expect(restarted.hasPendingReport('proxy-1')).toBe(false);
    expect(projections).toBe(missingAt);
    expect(deps.onTurnEnded).toHaveBeenCalledOnce();
    expect(deps.log.warn).not.toHaveBeenCalled();
    expect(state.enqueued).toHaveLength(0);
    restarted.stop();
  });

  it('keeps a matching history error retryable while a missing peer on the same device settles', async () => {
    const { runtime, deps, invoke, state } = setup({ receipts: { a: 'accepted' } });
    const pendingReport = { clientIds: ['a'], baselineMessageId: null };
    runtime.untrack('proxy-1');
    runtime.track({ ...ref, pendingReport });
    runtime.track({ ...ref, workerId: 'worker-2', proxySessionId: 'proxy-2', remoteSessionId: 'remote-2', pendingReport });
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (device, channel, args) => {
      if (channel === 'maker:input:get-projection' && args[0] === 'remote-1') {
        throw new Error('[NOT_FOUND] Session remote-1 not found');
      }
      if (channel === 'local-db:history:messages') throw new Error('[NOT_FOUND] Session remote-2 not found');
      return original(device, channel, args);
    });
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledExactlyOnceWith('proxy-1', expect.objectContaining({ status: 'error' }));
    expect(runtime.hasPendingReport('proxy-2')).toBe(true);
    expect(runtime.isReachable('proxy-2')).toBe(true);
    invoke.mockImplementation(original);
    state.assistant = { id: 'reply', content: 'Recovered' };
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenLastCalledWith('proxy-2', { status: 'done', finalText: 'Recovered' });
    expect(runtime.hasPendingReport('proxy-2')).toBe(false);
  });

  it.each([
    '[NOT_FOUND] Session other not found',
    '[NOT_FOUND] Session does not exist',
    '[NOT_FOUND] Channel maker:input:get-projection not found',
    '[PERMISSION_DENIED] Session remote-1 not found',
    '[INTERNAL] Session remote-1 not found',
    '[DEVICE_OFFLINE] target offline',
  ])('keeps the pending input and recovers after a projection error: %s', async message => {
    const { runtime, deps, invoke, state } = setup();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'A', clientId: 'a' });
    invoke.mockResolvedValueOnce({ sessions: [] }).mockRejectedValueOnce(new Error(message));
    await runtime.pollNow();
    expect(runtime.hasPendingReport('proxy-1')).toBe(true);
    expect(deps.onTurnEnded).not.toHaveBeenCalled();
    state.receipts.a = 'accepted';
    state.assistant = { id: 'reply', content: 'Recovered' };
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledExactlyOnceWith('proxy-1', { status: 'done', finalText: 'Recovered' });
    expect(state.enqueued).toHaveLength(1);
  });

  it.each(['dispatch', 'owner', 'target', 'handoff'])('ignores a late missing session after a change of %s', async change => {
    const { runtime, deps, invoke } = setup();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'A', clientId: 'a' });
    invoke.mockResolvedValueOnce({ sessions: [] }).mockImplementationOnce(async () => {
      if (change === 'dispatch') await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'B', clientId: 'b' });
      if (change === 'owner') runtime.reset();
      if (change === 'target') runtime.track({ ...ref, deviceId: 'other-device' });
      if (change === 'handoff') await runtime.runReportDelivery('proxy-1', ['a'], async () => false, Boolean);
      throw new Error('[NOT_FOUND] Session remote-1 not found');
    });
    await runtime.pollNow();
    expect(deps.onTurnEnded).not.toHaveBeenCalled();
    expect(runtime.hasPendingReport('proxy-1')).toBe(change !== 'owner');
    expect(vi.mocked(deps.saveReport).mock.lastCall![1]?.clientIds).toEqual(change === 'dispatch' ? ['a', 'b'] : ['a']);
  });

  it('does not replace an unconfirmed report when the session for a later input disappears', async () => {
    const { runtime, deps, invoke } = setup();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'A', clientId: 'a' });
    await runtime.runReportDelivery('proxy-1', ['a'], async () => false, Boolean);
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'B', clientId: 'b' });
    invoke.mockResolvedValueOnce({ sessions: [] }).mockRejectedValueOnce(new Error('[NOT_FOUND] Session remote-1 not found'));
    await runtime.pollNow();
    expect(deps.onTurnEnded).not.toHaveBeenCalled();
    expect(vi.mocked(deps.saveReport).mock.lastCall![1]).toMatchObject({
      clientIds: ['a', 'b'], delivery: { inputClientIds: ['a'] },
    });
  });

  it('reports an error when the message was withdrawn on the device', async () => {
    const { runtime, deps, state } = setup();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'x', clientId: 'c-1' });
    state.receipts['c-1'] = 'removed';
    state.history = [{ id: 'input', clientId: 'c-1', role: 'user', content: 'Stale lead input' }];
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledWith(
      'proxy-1',
      expect.objectContaining({ status: 'error' }),
    );
    expect(deps.onTurnReport).toHaveBeenCalledExactlyOnceWith({ proxySessionId: 'proxy-1', inputClientIds: ['c-1'] });
  });

  it('aborts and releases through the device and treats an already-deleted task as released', async () => {
    const { runtime, state, invoke } = setup();
    await expect(runtime.abort('proxy-1')).resolves.toBe(true);
    expect(state.aborted).toBe(1);
    await expect(runtime.release(ref)).resolves.toBe(true);
    expect(state.released).toBe(1);
    invoke.mockRejectedValueOnce(new Error('[NOT_FOUND] gone'));
    await expect(runtime.release(ref)).resolves.toBe(true);
    state.offline = true;
    await expect(runtime.release(ref)).resolves.toBe(false);
  });

  it('learns the working directory on the device once for display', async () => {
    const { runtime, deps, invoke } = setup();
    expect(runtime.workingDir('proxy-1')).toBeNull();
    await runtime.pollNow();
    expect(runtime.workingDir('proxy-1')).toBe('/Users/demo/Interviews');
    expect(deps.onWorkerStateChanged).toHaveBeenCalledWith('lead-1');
    await runtime.pollNow();
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'local-db:sessions:get')).toHaveLength(1);
    runtime.track({ ...ref, proxySessionId: 'proxy-2' }, { workingDir: 'D:\\work' });
    expect(runtime.workingDir('proxy-2')).toBe('D:\\work');
  });

  it('polls slowly when idle and quickly while a report is pending', async () => {
    const { runtime, deps } = setup();
    expect(deps.setTimeout).toHaveBeenLastCalledWith(expect.any(Function), 15_000);
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'x', clientId: 'c-1' });
    expect(deps.setTimeout).toHaveBeenLastCalledWith(expect.any(Function), 2_000);
    runtime.untrack('proxy-1');
    expect(runtime.isRemote('proxy-1')).toBe(false);
  });

  it('persists the input identity before enqueue and restores its report without resending', async () => {
    const { runtime, deps, state, invoke } = setup();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'task', clientId: 'c-1' });
    expect(vi.mocked(deps.saveReport).mock.invocationCallOrder[0]).toBeLessThan(
      invoke.mock.invocationCallOrder[invoke.mock.calls.findIndex(([, channel]) => channel === 'maker:input:enqueue')]!,
    );
    const pendingReport = vi.mocked(deps.saveReport).mock.calls[0]![1];
    runtime.stop();
    const restored = createOrcaRemoteWorkerRuntime(deps);
    restored.track({ ...ref, pendingReport });
    state.receipts['c-1'] = 'accepted';
    state.assistant = { id: 'restored-reply', content: 'Recovered result' };
    await restored.pollNow();
    await restored.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledOnce();
    expect(deps.onTurnEnded).toHaveBeenCalledWith('proxy-1', { status: 'done', finalText: 'Recovered result' });
    expect(state.enqueued).toHaveLength(1);
    expect(restored.hasPendingReport('proxy-1')).toBe(false);
  });

  it('keeps retrying a rejected report and advances the cursor only after acceptance', async () => {
    const { runtime, deps, state } = setup();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'task', clientId: 'c-1' });
    state.receipts['c-1'] = 'accepted';
    state.assistant = { id: 'reply-1', content: 'Result' };
    deps.onTurnEnded.mockResolvedValueOnce(false);
    await runtime.pollNow();
    expect(runtime.hasPendingReport('proxy-1')).toBe(true);
    expect(runtime.get('proxy-1')?.lastBridgedMessageId).toBeNull();
    expect(deps.saveReport).not.toHaveBeenCalledWith('worker-1', null, 'reply-1');
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledTimes(2);
    expect(runtime.hasPendingReport('proxy-1')).toBe(false);
    expect(runtime.get('proxy-1')?.lastBridgedMessageId).toBe('reply-1');
  });

  it('retains pending bookkeeping when completion persistence fails, then retries it', async () => {
    const { runtime, deps, state } = setup();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'task', clientId: 'c-1' });
    state.receipts['c-1'] = 'accepted';
    state.assistant = { id: 'reply-1', content: 'Result' };
    vi.mocked(deps.saveReport).mockRejectedValueOnce(new Error('database busy'));
    await runtime.pollNow();
    expect(runtime.hasPendingReport('proxy-1')).toBe(true);
    expect(runtime.get('proxy-1')?.lastBridgedMessageId).toBeNull();
    await runtime.pollNow();
    expect(runtime.hasPendingReport('proxy-1')).toBe(false);
  });

  it('does not erase a newer dispatch while saving an older completion', async () => {
    const { runtime, deps, state } = setup();
    await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'first', clientId: 'c-1' });
    state.receipts['c-1'] = 'accepted';
    state.assistant = { id: 'reply-1', content: 'First result' };
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const writing = new Promise<void>((resolve) => { entered = resolve; });
    vi.mocked(deps.saveReport).mockImplementationOnce(async () => { entered(); await gate; });
    const poll = runtime.pollNow();
    await writing;
    const dispatch = runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'second', clientId: 'c-2' });
    await vi.waitFor(() => expect(deps.saveReport).toHaveBeenCalledTimes(2));
    release();
    await Promise.all([poll, dispatch]);
    expect(runtime.hasPendingReport('proxy-1')).toBe(true);
    expect(deps.saveReport).toHaveBeenLastCalledWith('worker-1', expect.objectContaining({ clientIds: ['c-1', 'c-2'] }), undefined);
    state.receipts['c-2'] = 'accepted';
    state.assistant = { id: 'reply-2', content: 'Second result' };
    await runtime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenLastCalledWith('proxy-1', { status: 'done', finalText: 'Second result' });
  });

  it.each([true, false])('reconciles unknown receipts with history and bounds missing execution (history=%s)', async (hasHistory) => {
    const { coreRuntime, deps, state } = setup({ history: hasHistory ? [
      { id: 'input-1', clientId: 'c-1', role: 'user', content: 'Lead input' },
      { id: 'reply-1', role: 'assistant', content: 'Recovered result' },
    ] : [] });
    coreRuntime.untrack('proxy-1');
    coreRuntime.track({ ...ref, pendingReport: { clientIds: ['c-1'], baselineMessageId: null } });
    for (let i = 0; i < 15; i++) await coreRuntime.pollNow();
    expect(deps.onTurnEnded).toHaveBeenCalledOnce();
    expect(deps.onTurnEnded).toHaveBeenCalledWith('proxy-1', expect.objectContaining({ status: hasHistory ? 'done' : 'error' }));
    expect(coreRuntime.hasPendingReport('proxy-1')).toBe(false);
    expect(state.enqueued).toHaveLength(0);
  });

  it('does not send if pending identity cannot be persisted', async () => {
    const { runtime, deps, state } = setup();
    vi.mocked(deps.saveReport).mockRejectedValueOnce(new Error('database unavailable'));
    await expect(runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'task', clientId: 'c-1' })).resolves.toMatchObject({ ok: false });
    expect(state.enqueued).toHaveLength(0);
    expect(runtime.hasPendingReport('proxy-1')).toBe(false);
  });

  it('ignores a late poll after tracking has been reset for another account', async () => {
    const { runtime, deps, invoke } = setup();
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (deviceId, channel, args) => {
      if (channel === 'maker:list-active') {
        runtime.reset();
        runtime.track({ ...ref, proxySessionId: 'new-proxy' });
      }
      return original(deviceId, channel, args);
    });
    await runtime.pollNow();
    expect(runtime.workingDir('new-proxy')).toBeNull();
    expect(deps.onTurnEnded).not.toHaveBeenCalled();
    expect(deps.saveReport).not.toHaveBeenCalled();
  });

  it('keeps another peer reporting while one execution device is offline', async () => {
    const { runtime, deps, invoke, state } = setup();
    runtime.untrack('proxy-1');
    const pendingReport = { clientIds: ['c-1'], baselineMessageId: null };
    runtime.track({ ...ref, pendingReport });
    runtime.track({ ...ref, workerId: 'worker-2', proxySessionId: 'proxy-2', deviceId: 'other-pc',
      remoteSessionId: 'remote-2', pendingReport });
    state.receipts['c-1'] = 'accepted';
    state.assistant = { id: 'reply-1', content: 'Other peer result' };
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (deviceId, channel, args) => {
      if (deviceId === 'mac-mini') throw new Error('[DEVICE_OFFLINE] disconnected');
      return original(deviceId, channel, args);
    });
    await runtime.pollNow();
    expect(runtime.isReachable('proxy-1')).toBe(false);
    expect(runtime.hasPendingReport('proxy-1')).toBe(true);
    expect(runtime.isReachable('proxy-2')).toBe(true);
    expect(runtime.hasPendingReport('proxy-2')).toBe(false);
    expect(deps.onTurnEnded).toHaveBeenCalledOnce();
    expect(deps.onTurnEnded).toHaveBeenCalledWith('proxy-2', { status: 'done', finalText: 'Other peer result' });
  });

  it('backs off an offline device per device without letting an online awaiting device pull it back to 2s', async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      const { deps, invoke } = setup();
      const pendingReport = { clientIds: ['c-1'], baselineMessageId: null };
      const polledDevices: Array<{ deviceId: string; at: number }> = [];
      invoke.mockImplementation(async (deviceId, channel) => {
        if (channel === 'maker:list-active') {
          polledDevices.push({ deviceId, at: Date.now() });
          if (deviceId === 'offline-pc') throw new Error('[DEVICE_OFFLINE] target offline');
          return { sessions: [{ sessionId: 'remote-2', isTurnRunning: true }] };
        }
        return { workingDir: '/work' };
      });
      const runtime = createOrcaRemoteWorkerRuntime({
        ...deps,
        now: Date.now,
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
      });
      runtime.track({ ...ref, deviceId: 'offline-pc', pendingReport });
      runtime.track({
        ...ref,
        workerId: 'worker-2',
        proxySessionId: 'proxy-2',
        deviceId: 'online-pc',
        remoteSessionId: 'remote-2',
        pendingReport,
      });

      await vi.advanceTimersByTimeAsync(32_000);
      const offlineTimes = polledDevices
        .filter((entry) => entry.deviceId === 'offline-pc')
        .map((entry) => entry.at);
      const onlineTimes = polledDevices
        .filter((entry) => entry.deviceId === 'online-pc')
        .map((entry) => entry.at);
      expect(offlineTimes).toEqual([2_000, 6_000, 14_000, 29_000]);
      expect(onlineTimes.slice(0, 6)).toEqual([2_000, 4_000, 6_000, 8_000, 10_000, 12_000]);
      runtime.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('backs off an idle offline device up to 60s and does not let a hung device block another device', async () => {
    let nowMs = Date.parse('2026-10-09T10:24:00Z');
    let nextTimer: { at: number; fn: () => void } | null = null;
    const { deps, invoke } = setup();
    let releaseHung!: () => void;
    const hungGate = new Promise<void>((resolve) => { releaseHung = resolve; });
    let hungStarted = false;
    const fastPolls: number[] = [];
    const idleOfflinePolls: number[] = [];
    invoke.mockImplementation(async (deviceId, channel) => {
      if (channel === 'maker:list-active') {
        if (deviceId === 'hung-pc') {
          hungStarted = true;
          await hungGate;
          throw new Error('[INVOKE_TIMEOUT] timed out');
        }
        if (deviceId === 'idle-offline-pc') {
          idleOfflinePolls.push(nowMs);
          throw new Error('[DEVICE_OFFLINE] target offline');
        }
        fastPolls.push(nowMs);
        return { sessions: [{ sessionId: 'remote-fast', isTurnRunning: true }] };
      }
      return { workingDir: '/work' };
    });
    const runtime = createOrcaRemoteWorkerRuntime({
      ...deps,
      now: () => nowMs,
      monotonicNow: () => nowMs,
      setTimeout: vi.fn((fn: () => void, ms: number) => {
        const handle = { at: nowMs + ms, fn };
        nextTimer = handle;
        return handle;
      }),
      clearTimeout: vi.fn((handle: unknown) => {
        if (nextTimer === handle) nextTimer = null;
      }),
    });
    const start = nowMs;
    runtime.track({
      ...ref,
      workerId: 'worker-hung',
      proxySessionId: 'proxy-hung',
      deviceId: 'hung-pc',
      remoteSessionId: 'remote-hung',
      pendingReport: { clientIds: ['c-1'], baselineMessageId: null },
    });
    runtime.track({
      ...ref,
      workerId: 'worker-fast',
      proxySessionId: 'proxy-fast',
      deviceId: 'fast-pc',
      remoteSessionId: 'remote-fast',
      pendingReport: { clientIds: ['c-2'], baselineMessageId: null },
    });

    const tickToNext = async () => {
      const currentTimer = nextTimer!;
      expect(currentTimer).not.toBeNull();
      nowMs = currentTimer.at;
      nextTimer = null;
      currentTimer.fn();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
    };

    await tickToNext();
    expect(hungStarted).toBe(true);
    await tickToNext();
    await tickToNext();
    expect(fastPolls.map((t) => t - start)).toEqual([2_000, 4_000, 6_000]);
    releaseHung();
    await new Promise<void>((resolve) => setImmediate(resolve));
    runtime.stop();

    nowMs = Date.parse('2026-10-09T11:00:00Z');
    nextTimer = null;
    const idleStart = nowMs;
    const idleRuntime = createOrcaRemoteWorkerRuntime({
      ...deps,
      now: () => nowMs,
      monotonicNow: () => nowMs,
      setTimeout: vi.fn((fn: () => void, ms: number) => {
        const handle = { at: nowMs + ms, fn };
        nextTimer = handle;
        return handle;
      }),
      clearTimeout: vi.fn((handle: unknown) => {
        if (nextTimer === handle) nextTimer = null;
      }),
    });
    idleRuntime.track({ ...ref, deviceId: 'idle-offline-pc' });
    while (nowMs - idleStart < 130_000) {
      await tickToNext();
    }
    expect(idleOfflinePolls.map((t) => t - idleStart)).toEqual([15_000, 30_000, 60_000, 120_000, 180_000]);
    idleRuntime.stop();
  });

  it('throttles repeated identical poll-failed warnings by controlled code per stage without leaking raw RPC text and resets on recovery', async () => {
    let nowMs = Date.parse('2026-10-09T10:24:00Z');
    const { deps, invoke } = setup();
    let mode: 'offline' | 'timeout' | 'dynamic' | 'online' = 'offline';
    let dynamicSeq = 0;
    invoke.mockImplementation(async (_deviceId, channel) => {
      if (channel === 'maker:list-active') {
        if (mode === 'offline') throw new Error('[DEVICE_OFFLINE] secret-token-123 disconnected');
        if (mode === 'timeout') throw new Error('[INVOKE_TIMEOUT] timed out');
        if (mode === 'dynamic') throw new Error(`transient body ${++dynamicSeq}`);
        return { sessions: [] };
      }
      return { workingDir: '/work' };
    });
    const warn = vi.fn();
    const runtime = createOrcaRemoteWorkerRuntime({
      ...deps,
      now: () => nowMs,
      log: { info: vi.fn(), warn },
    });
    runtime.track({ ...ref, pendingReport: { clientIds: ['c-1'], baselineMessageId: null } });

    await runtime.pollNow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenLastCalledWith('orca remote worker: poll failed', {
      deviceId: 'mac-mini',
      stage: 'list-active',
      code: 'DEVICE_OFFLINE',
    });

    nowMs += 30_000;
    await runtime.pollNow();
    nowMs += 30_000;
    await runtime.pollNow();
    expect(warn).toHaveBeenCalledTimes(1);

    mode = 'timeout';
    nowMs += 15_000;
    await runtime.pollNow();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenLastCalledWith('orca remote worker: poll failed', {
      deviceId: 'mac-mini',
      stage: 'list-active',
      code: 'INVOKE_TIMEOUT',
    });

    mode = 'offline';
    nowMs += 15_000;
    await runtime.pollNow();
    mode = 'timeout';
    nowMs += 15_000;
    await runtime.pollNow();
    expect(warn).toHaveBeenCalledTimes(2);

    mode = 'dynamic';
    nowMs += 15_000;
    await runtime.pollNow();
    nowMs += 15_000;
    await runtime.pollNow();
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenLastCalledWith('orca remote worker: poll failed', {
      deviceId: 'mac-mini',
      stage: 'list-active',
      code: 'UNKNOWN',
    });

    mode = 'offline';
    nowMs += 5 * 60_000;
    await runtime.pollNow();
    expect(warn).toHaveBeenCalledTimes(4);
    expect(warn).toHaveBeenLastCalledWith('orca remote worker: poll failed', {
      deviceId: 'mac-mini',
      stage: 'list-active',
      code: 'DEVICE_OFFLINE',
      suppressed: 3,
    });

    mode = 'online';
    nowMs += 15_000;
    await runtime.pollNow();
    mode = 'offline';
    nowMs += 15_000;
    await runtime.pollNow();
    expect(warn).toHaveBeenCalledTimes(5);
    expect(warn).toHaveBeenLastCalledWith('orca remote worker: poll failed', {
      deviceId: 'mac-mini',
      stage: 'list-active',
      code: 'DEVICE_OFFLINE',
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-token-123');
    runtime.stop();
  });

  it('keeps single-flight per device across untrack and immediate retrack while a poll is in flight', async () => {
    let nowMs = Date.parse('2026-10-09T10:24:00Z');
    let nextTimer: { at: number; fn: () => void } | null = null;
    const { deps, invoke } = setup();
    let inFlight = 0;
    let peakInFlight = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let listCalls = 0;
    invoke.mockImplementation(async (_deviceId, channel) => {
      if (channel === 'maker:list-active') {
        listCalls += 1;
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        try {
          if (listCalls === 1) await firstGate;
          return { sessions: [] };
        } finally {
          inFlight -= 1;
        }
      }
      return { workingDir: '/work' };
    });
    const runtime = createOrcaRemoteWorkerRuntime({
      ...deps,
      now: () => nowMs,
      monotonicNow: () => nowMs,
      setTimeout: vi.fn((fn: () => void, ms: number) => {
        const handle = { at: nowMs + ms, fn };
        nextTimer = handle;
        return handle;
      }),
      clearTimeout: vi.fn((handle: unknown) => {
        if (nextTimer === handle) nextTimer = null;
      }),
    });
    runtime.track(ref);
    const firstTimer = nextTimer!;
    nowMs = firstTimer.at;
    nextTimer = null;
    firstTimer.fn();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(inFlight).toBe(1);

    runtime.untrack('proxy-1');
    runtime.track({
      ...ref,
      workerId: 'worker-2',
      proxySessionId: 'proxy-2',
      remoteSessionId: 'remote-2',
      pendingReport: { clientIds: ['c-2'], baselineMessageId: null },
    });
    expect(nextTimer).toBeNull();
    nowMs += 2_000;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(listCalls).toBe(1);
    expect(peakInFlight).toBe(1);

    releaseFirst();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(nextTimer).not.toBeNull();
    runtime.stop();
  });

  it('backs off without flapping when list-active succeeds but projection repeatedly times out, and preserves unknown dispatch backoff', async () => {
    let nowMs = Date.parse('2026-10-09T10:24:00Z');
    let nextTimer: { at: number; fn: () => void } | null = null;
    const { deps, invoke } = setup();
    const reachChanges: Array<{ reachable: boolean }> = [];
    const info = vi.fn((msg: string, fields?: Record<string, unknown>) => {
      if (msg === 'orca remote worker device reachability changed') {
        reachChanges.push({ reachable: Boolean(fields?.reachable) });
      }
    });
    const listTimes: number[] = [];
    let projectionFails = true;
    invoke.mockImplementation(async (_deviceId, channel) => {
      if (channel === 'maker:list-active') {
        listTimes.push(nowMs);
        return { sessions: [] };
      }
      if (channel === 'maker:input:get-projection') {
        if (projectionFails) throw new Error('[INVOKE_TIMEOUT] projection timed out');
        return { deliveryReceipts: [{ clientId: 'c-1', state: 'pending' }] };
      }
      if (channel === 'maker:input:enqueue') {
        throw Object.assign(new Error('[INVOKE_TIMEOUT] lost'), { inFlight: true });
      }
      return { id: 'remote-1', status: 'active', agentKind: 'cc', workingDir: '/work', model: 'm' };
    });
    const runtime = createOrcaRemoteWorkerRuntime({
      ...deps,
      now: () => nowMs,
      monotonicNow: () => nowMs,
      setTimeout: vi.fn((fn: () => void, ms: number) => {
        const handle = { at: nowMs + ms, fn };
        nextTimer = handle;
        return handle;
      }),
      clearTimeout: vi.fn((handle: unknown) => {
        if (nextTimer === handle) nextTimer = null;
      }),
      log: { info, warn: vi.fn() },
    });
    const start = nowMs;
    runtime.track({ ...ref, pendingReport: { clientIds: ['c-1'], baselineMessageId: null } });

    const tickToNext = async () => {
      const currentTimer = nextTimer!;
      expect(currentTimer).not.toBeNull();
      nowMs = currentTimer.at;
      nextTimer = null;
      currentTimer.fn();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
    };

    while (nowMs - start < 30_000) {
      await tickToNext();
    }
    expect(listTimes.map((t) => t - start)).toEqual([2_000, 6_000, 14_000, 29_000, 44_000]);
    expect(reachChanges).toEqual([{ reachable: false }]);
    expect(runtime.isReachable('proxy-1')).toBe(false);

    const unknownResult = await runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'hi', clientId: 'c-2' });
    expect(unknownResult).toMatchObject({ ok: true, mode: 'unknown' });
    runtime.confirmDispatchAccepted('proxy-1', 'c-2');
    expect(runtime.isReachable('proxy-1')).toBe(false);

    projectionFails = false;
    await runtime.pollNow();
    expect(runtime.isReachable('proxy-1')).toBe(true);
    expect(reachChanges).toEqual([{ reachable: false }, { reachable: true }]);

    nowMs -= 3_600_000;
    runtime.track({ ...ref, workerId: 'worker-2', proxySessionId: 'proxy-2', remoteSessionId: 'remote-2' });
    expect(nextTimer!.at - nowMs).toBeLessThanOrEqual(2_000);

    projectionFails = true;
    await runtime.pollNow();
    expect(runtime.isReachable('proxy-1')).toBe(false);
    runtime.untrack('proxy-1');
    runtime.untrack('proxy-2');
    runtime.track({ ...ref, proxySessionId: 'proxy-fresh' });
    expect(runtime.isReachable('proxy-fresh')).toBe(true);
    runtime.stop();
  });

  it('keeps delivering a healthy sibling worker report on the same device when an earlier worker repeatedly times out', async () => {
    let nowMs = Date.parse('2026-10-09T10:24:00Z');
    let nextTimer: { at: number; fn: () => void } | null = null;
    const { deps, invoke, state } = setup();
    state.receipts['c-2'] = 'accepted';
    state.assistant = { id: 'sibling-reply', content: 'Sibling done' };
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (deviceId, channel, args) => {
      if (channel === 'maker:input:get-projection' && args[0] === 'remote-1') {
        throw new Error('[INVOKE_TIMEOUT] worker-1 projection timed out');
      }
      return original(deviceId, channel, args);
    });
    const listTimes: number[] = [];
    const wrappedInvoke = vi.fn(async (deviceId: string, channel: string, args: unknown[]) => {
      if (channel === 'maker:list-active') listTimes.push(nowMs);
      return invoke(deviceId, channel, args);
    });
    const runtime = createOrcaRemoteWorkerRuntime({
      ...deps,
      invoke: wrappedInvoke,
      now: () => nowMs,
      monotonicNow: () => nowMs,
      setTimeout: vi.fn((fn: () => void, ms: number) => {
        const handle = { at: nowMs + ms, fn };
        nextTimer = handle;
        return handle;
      }),
      clearTimeout: vi.fn((handle: unknown) => {
        if (nextTimer === handle) nextTimer = null;
      }),
    });
    const start = nowMs;
    runtime.track({ ...ref, pendingReport: { clientIds: ['c-1'], baselineMessageId: null } });
    runtime.track({
      ...ref,
      workerId: 'worker-2',
      proxySessionId: 'proxy-2',
      remoteSessionId: 'remote-2',
      pendingReport: { clientIds: ['c-2'], baselineMessageId: null },
    });

    const tickToNext = async () => {
      const currentTimer = nextTimer!;
      expect(currentTimer).not.toBeNull();
      nowMs = currentTimer.at;
      nextTimer = null;
      currentTimer.fn();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
    };

    await tickToNext();
    expect(deps.onTurnEnded).toHaveBeenCalledExactlyOnceWith('proxy-2', {
      status: 'done',
      finalText: 'Sibling done',
    });
    expect(runtime.hasPendingReport('proxy-2')).toBe(false);
    expect(runtime.hasPendingReport('proxy-1')).toBe(true);
    await tickToNext();
    await tickToNext();
    expect(listTimes.map((t) => t - start)).toEqual([2_000, 6_000, 14_000]);
    runtime.stop();
  });

  it('notifies worker state and model identity changes even when projection checks keep timing out', async () => {
    const h = setup({
      running: false,
      modelIdentity: { agentKind: 'codex', model: 'gpt-5', effort: 'high', providerId: 'openai' },
    });
    let worker2Running = true;
    const original = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation(async (deviceId, channel, args) => {
      if (channel === 'maker:list-active') {
        return {
          format: 'active-sessions-v2',
          sessions: [
            { sessionId: 'remote-1', isTurnRunning: h.state.running, workerModelIdentity: h.state.modelIdentity },
            { sessionId: 'remote-2', isTurnRunning: worker2Running },
          ],
        };
      }
      if (channel === 'maker:input:get-projection') {
        throw new Error('[INVOKE_TIMEOUT] projection timed out');
      }
      return original(deviceId, channel, args);
    });
    const runtime = createOrcaRemoteWorkerRuntime(h.deps);
    runtime.track({ ...ref, pendingReport: { clientIds: ['c-1'], baselineMessageId: null } }, { workingDir: '/repo' });
    runtime.track(
      {
        ...ref,
        workerId: 'worker-2',
        proxySessionId: 'proxy-2',
        remoteSessionId: 'remote-2',
        leadSessionId: 'lead-2',
        pendingReport: { clientIds: ['c-2'], baselineMessageId: null },
      },
      { workingDir: '/repo' },
    );

    await runtime.pollNow();
    expect(runtime.isReachable('proxy-1')).toBe(false);
    expect(runtime.isTurnRunning('proxy-2')).toBe(true);

    vi.mocked(h.deps.onWorkerStateChanged).mockClear();
    h.state.modelIdentity = {
      agentKind: 'codex',
      model: 'gpt-5',
      effort: 'medium',
      providerId: 'openai',
    };
    worker2Running = false;
    await runtime.pollNow();
    expect(runtime.isReachable('proxy-1')).toBe(false);
    expect(runtime.modelIdentity('proxy-1')).toMatchObject({ effort: 'medium' });
    expect(runtime.isTurnRunning('proxy-2')).toBe(false);
    expect(h.deps.onWorkerStateChanged).toHaveBeenCalledWith('lead-1');
    expect(h.deps.onWorkerStateChanged).toHaveBeenCalledWith('lead-2');
    expect(h.deps.onWorkerStateChanged).toHaveBeenCalledTimes(2);
    runtime.stop();
  });
});
