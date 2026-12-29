// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { __resetStickySessionOriginForTest } from '@/features/device-link/stickySessionOrigin';

const mocks = vi.hoisted(() => ({
  listWorkersByLead: vi.fn(),
  listWorkersByLeads: vi.fn(),
  getCollaborationSettings: vi.fn(),
  subscribeOrcaWorkerChanged: vi.fn(),
  isRemoteSessionSticky: vi.fn(),
}));

vi.mock('@/lib/makerTransport', () => ({
  isRemoteSessionSticky: (leadSessionId: string) => mocks.isRemoteSessionSticky(leadSessionId),
  orcaWorkflowsFor: (leadSessionId: string) => ({
    listWorkersByLead: (...args: unknown[]) => mocks.listWorkersByLead(leadSessionId, ...args),
    getCollaborationSettings: () => mocks.getCollaborationSettings(leadSessionId),
  }),
  orcaWorkflowsForDevice: (deviceId: string) => ({
    listWorkersByLead: (...args: unknown[]) => mocks.listWorkersByLead(deviceId, ...args),
    getCollaborationSettings: () => mocks.getCollaborationSettings(deviceId),
  }),
  subscribeOrcaWorkerChanged: mocks.subscribeOrcaWorkerChanged,
}));

import type { Session } from '@/lib/ccAgent.types';
import { useOrcaLeadWorkerMap } from '../useOrcaLeadWorkerMap';
import {
  useOrcaWorkerAttentionByLeadIds,
  useOrcaWorkerAttentionWatcher,
} from '../useOrcaWorkerAttentionWatcher';
import { clearWorkersCache, useWorkers } from '../useWorkers';
import {
  __getWorkerProjectionOwnerCountForTest,
  __setWorkerProjectionCoalesceMsForTest,
  SETTINGS_DENIAL_COOLDOWN_MS,
  getAllWorkerProjectionVersion,
  getWorkerProjectionSnapshot,
  listRetainedWorkerProjections,
  readCollaborationSettingsForDevice,
  refreshWorkerCreationState,
  retainWorkerProjection,
  revalidateActiveWorkerSettings,
  revalidateActiveWorkersProjection,
  revalidateWorkersProjection,
  subscribeAllWorkerProjections,
  subscribeWorkerProjections,
} from '../workerProjectionStore';
import {
  __getWorkerAttentionSnapshotForTest,
  __resetWorkerAttentionStoreForTest,
} from '../../lib/workerAttentionStore';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function workerRecord(
  workerId: string,
  sessionId: string,
  focused = false,
  status: 'idle' | 'running' | 'done' | 'error' = 'idle',
) {
  return {
    id: workerId,
    sessionId,
    role: 'developer',
    label: null,
    status,
    focused,
    idleSince: null,
    session: {
      agentKind: 'codex',
      model: 'gpt-5.4',
      effort: 'high',
    },
  };
}

function leadSession(id: string): Session {
  return { id, orcaRole: 'lead' } as Session;
}

describe('useWorkers / worker projection store', () => {
  let callbacks: Map<string, (current?: () => boolean) => void>;

  beforeEach(() => {
    clearWorkersCache();
    vi.clearAllMocks();
    mocks.getCollaborationSettings.mockReset();
    vi.useRealTimers();
    __setWorkerProjectionCoalesceMsForTest(100);
    __resetWorkerAttentionStoreForTest();
    callbacks = new Map();
    mocks.isRemoteSessionSticky.mockReturnValue(false);
    mocks.listWorkersByLead.mockResolvedValue([workerRecord('worker-a', 'session-a', true)]);
    mocks.listWorkersByLeads.mockImplementation(async (leadSessionIds: string[]) =>
      Object.fromEntries(
        leadSessionIds.map((leadSessionId) => [
          leadSessionId,
          [workerRecord(`worker-${leadSessionId}`, `session-${leadSessionId}`, true)],
        ]),
      ),
    );
    mocks.getCollaborationSettings.mockResolvedValue({
      workerSoftLimit: 3,
      workerHardLimit: 6,
    });
    mocks.subscribeOrcaWorkerChanged.mockImplementation((leadSessionId: string, cb: () => void) => {
      callbacks.set(leadSessionId, cb);
      return () => callbacks.delete(leadSessionId);
    });
    (window as unknown as {
      electronAPI: {
        localDb: {
          orcaWorkflows: {
            listWorkersByLead: typeof mocks.listWorkersByLead;
            listWorkersByLeads: typeof mocks.listWorkersByLeads;
          };
        };
      };
    }).electronAPI = {
      localDb: {
        orcaWorkflows: {
          listWorkersByLead: mocks.listWorkersByLead,
          listWorkersByLeads: mocks.listWorkersByLeads,
        },
      },
    };
  });

  afterEach(() => {
    cleanup();
    act(() => clearWorkersCache());
    __resetWorkerAttentionStoreForTest();
    vi.useRealTimers();
  });

  it('projects the execution device of a worker running on another computer', async () => {
    mocks.listWorkersByLeads.mockResolvedValue({
      'lead-1': [
        {
          ...workerRecord('worker-a', 'proxy-a', true, 'running'),
          executionDevice: {
            deviceId: 'mac-mini',
            remoteSessionId: 'remote-a',
            deviceName: 'Mac mini',
            reachable: false,
            workingDir: '/Users/demo/Interviews',
          },
        },
        { ...workerRecord('worker-b', 'session-b'), executionDevice: { deviceId: 'x' } },
      ],
    });
    const hook = renderHook(() => useWorkers('lead-1'));
    await waitFor(() => expect(hook.result.current.workers).toHaveLength(2));
    expect(hook.result.current.workers[0]!.executionDevice).toEqual({
      deviceId: 'mac-mini',
      remoteSessionId: 'remote-a',
      deviceName: 'Mac mini',
      reachable: false,
      workingDir: '/Users/demo/Interviews',
    });
    expect(hook.result.current.workers[1]).not.toHaveProperty('executionDevice');
  });

  it('projects missing route models without changing the fallback for legacy workers', async () => {
    const { session, ...worker } = workerRecord('worker-a', 'session-a');
    const sessionWithoutModel = { ...session, model: undefined };
    mocks.listWorkersByLeads.mockResolvedValue({
      'lead-1': [
        { ...worker, session: { ...sessionWithoutModel, modelGroupRouteName: 'OpenAI' } },
        { ...worker, id: 'worker-b', modelIdentity: { ...session, model: '', modelGroupRouteName: 'Expert' } },
        { ...worker, id: 'worker-c', session: sessionWithoutModel },
      ],
    });
    const hook = renderHook(() => useWorkers('lead-1'));
    await waitFor(() => expect(hook.result.current.workers.map(({ model, modelGroupRouteName }) => [model, modelGroupRouteName])).toEqual([
      [undefined, 'OpenAI'],
      [undefined, 'Expert'],
      ['claude-sonnet-4-6', undefined],
    ]));
  });

  it('hydrates local N lead projections through one batch IPC', async () => {
    const sessions = [leadSession('lead-1'), leadSession('lead-2')];
    const hook = renderHook(() => useOrcaLeadWorkerMap(sessions));

    await waitFor(() => {
      expect(Array.from(hook.result.current.get('lead-1') ?? [])).toEqual(['session-lead-1']);
      expect(Array.from(hook.result.current.get('lead-2') ?? [])).toEqual(['session-lead-2']);
    });

    expect(mocks.listWorkersByLeads).toHaveBeenCalledTimes(1);
    expect(mocks.listWorkersByLeads).toHaveBeenCalledWith(['lead-1', 'lead-2']);
    expect(mocks.listWorkersByLead).not.toHaveBeenCalled();
  });

  it('rechecks the pending member notification after coalescing and after scheduling the SQL batch', async () => {
    vi.useFakeTimers();
    const release = retainWorkerProjection('changing-lead');
    await vi.runAllTimersAsync();
    mocks.listWorkersByLeads.mockClear();
    let current = true;
    callbacks.get('changing-lead')!(() => current);
    current = false;
    await vi.runAllTimersAsync();
    expect(mocks.listWorkersByLeads).not.toHaveBeenCalled();
    current = true;
    callbacks.get('changing-lead')!(() => current);
    await vi.advanceTimersToNextTimerAsync();
    current = false;
    await vi.runAllTimersAsync();
    expect(mocks.listWorkersByLeads).not.toHaveBeenCalled();
    current = true;
    callbacks.get('changing-lead')!(() => current);
    release();
    await vi.runAllTimersAsync();
    expect(mocks.listWorkersByLeads).not.toHaveBeenCalled();
  });

  it('lists only retained lead projections and broadcasts when the last owner releases', async () => {
    const release = retainWorkerProjection('lead-retained');
    await waitFor(() => {
      expect(listRetainedWorkerProjections().map(([leadSessionId, snapshot]) => [
        leadSessionId,
        snapshot.workers.map((worker) => worker.sessionId),
      ])).toEqual([['lead-retained', ['session-lead-retained']]]);
    });
    const versionBeforeRelease = getAllWorkerProjectionVersion();
    act(() => release());
    expect(listRetainedWorkerProjections()).toEqual([]);
    expect(getAllWorkerProjectionVersion()).toBeGreaterThan(versionBeforeRelease);
  });

  it('tells all-lead subscribers about member changes but not about read status alone', async () => {
    mocks.isRemoteSessionSticky.mockReturnValue(true);
    mocks.listWorkersByLead.mockRejectedValueOnce(new Error('DEVICE_OFFLINE'));
    const leadListener = vi.fn();
    const allLeadsListener = vi.fn();
    const offLead = subscribeWorkerProjections(['lead-remote'], leadListener);
    const offAll = subscribeAllWorkerProjections(allLeadsListener);
    const release = retainWorkerProjection('lead-remote');

    await waitFor(() => expect(getWorkerProjectionSnapshot('lead-remote').workerStatus).toBe('failed'));
    expect(leadListener).toHaveBeenCalledTimes(1);
    expect(allLeadsListener).not.toHaveBeenCalled();

    mocks.listWorkersByLead.mockResolvedValueOnce([workerRecord('worker-1', 'session-1', false, 'running')]);
    await revalidateActiveWorkersProjection('lead-remote');
    expect(leadListener).toHaveBeenCalledTimes(2);
    expect(allLeadsListener).toHaveBeenCalledTimes(1);

    mocks.listWorkersByLead.mockResolvedValueOnce([]);
    await revalidateWorkersProjection('lead-remote');
    expect(allLeadsListener).toHaveBeenCalledTimes(2);

    offLead();
    offAll();
    release();
  });

  it('tells all-lead subscribers when a lead with known members is retained again', async () => {
    mocks.isRemoteSessionSticky.mockReturnValue(true);
    const members = [workerRecord('worker-1', 'session-1', false, 'running')];
    mocks.listWorkersByLead.mockResolvedValueOnce(members);
    const release = retainWorkerProjection('lead-returning');
    await waitFor(() => expect(getWorkerProjectionSnapshot('lead-returning').workerStatus).toBe('applied'));
    mocks.listWorkersByLead.mockRejectedValueOnce(new Error('DEVICE_OFFLINE'));
    await revalidateWorkersProjection('lead-returning');
    expect(getWorkerProjectionSnapshot('lead-returning').workerStatus).toBe('failed');
    release();

    const retainedLeads: string[][] = [];
    const offAll = subscribeAllWorkerProjections(() => {
      retainedLeads.push(listRetainedWorkerProjections().map(([leadSessionId]) => leadSessionId));
    });
    mocks.listWorkersByLead.mockResolvedValueOnce(members);
    const releaseAgain = retainWorkerProjection('lead-returning');
    await waitFor(() => expect(getWorkerProjectionSnapshot('lead-returning').workerStatus).toBe('applied'));
    expect(retainedLeads).toEqual([['lead-returning']]);

    offAll();
    releaseAgain();
  });

  it('keeps projection owners when the lead collection is only reordered', async () => {
    vi.useFakeTimers();
    const hook = renderHook(({ sessions }) => useOrcaLeadWorkerMap(sessions), {
      initialProps: { sessions: [leadSession('lead-1'), leadSession('lead-2')] },
    });
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    expect(hook.result.current.get('lead-1')?.has('session-lead-1')).toBe(true);
    expect(hook.result.current.get('lead-2')?.has('session-lead-2')).toBe(true);
    expect(__getWorkerProjectionOwnerCountForTest('lead-1')).toBe(1);
    expect(__getWorkerProjectionOwnerCountForTest('lead-2')).toBe(1);

    mocks.listWorkersByLeads.mockClear();
    mocks.subscribeOrcaWorkerChanged.mockClear();
    hook.rerender({ sessions: [leadSession('lead-2'), leadSession('lead-1')] });
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });

    expect(mocks.listWorkersByLeads).not.toHaveBeenCalled();
    expect(mocks.subscribeOrcaWorkerChanged).not.toHaveBeenCalled();
    expect(__getWorkerProjectionOwnerCountForTest('lead-1')).toBe(1);
    expect(__getWorkerProjectionOwnerCountForTest('lead-2')).toBe(1);
  });

  it('retains and releases only lead owner diffs when the lead collection changes', async () => {
    vi.useFakeTimers();
    const hook = renderHook(({ sessions }) => useOrcaLeadWorkerMap(sessions), {
      initialProps: { sessions: [leadSession('lead-1'), leadSession('lead-2')] },
    });
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    expect(callbacks.has('lead-1')).toBe(true);
    expect(callbacks.has('lead-2')).toBe(true);

    mocks.listWorkersByLeads.mockClear();
    mocks.subscribeOrcaWorkerChanged.mockClear();
    hook.rerender({ sessions: [leadSession('lead-2'), leadSession('lead-3')] });
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });

    expect(mocks.listWorkersByLeads).toHaveBeenCalledOnce();
    expect(mocks.listWorkersByLeads).toHaveBeenCalledWith(['lead-3']);
    expect(mocks.subscribeOrcaWorkerChanged).toHaveBeenCalledOnce();
    expect(mocks.subscribeOrcaWorkerChanged).toHaveBeenCalledWith('lead-3', expect.any(Function), expect.any(Function));
    expect(callbacks.has('lead-1')).toBe(false);
    expect(callbacks.has('lead-2')).toBe(true);
    expect(callbacks.has('lead-3')).toBe(true);
    expect(__getWorkerProjectionOwnerCountForTest('lead-1')).toBe(0);
    expect(__getWorkerProjectionOwnerCountForTest('lead-2')).toBe(1);
    expect(__getWorkerProjectionOwnerCountForTest('lead-3')).toBe(1);
  });

  it('chunks local projection hydration at the main IPC batch limit', async () => {
    const releases = Array.from({ length: 201 }, (_, index) =>
      retainWorkerProjection(`large-lead-${index}`),
    );

    await waitFor(() => expect(mocks.listWorkersByLeads).toHaveBeenCalledTimes(2));
    expect(mocks.listWorkersByLeads.mock.calls.map(([ids]) => ids.length)).toEqual([200, 1]);
    expect(mocks.listWorkersByLead).not.toHaveBeenCalled();

    for (const release of releases) release();
  });

  it('keeps one query and one subscription for multiple consumers of the same lead', async () => {
    renderHook(() => {
      useWorkers('lead-1');
      useWorkers('lead-1');
      return null;
    });

    await waitFor(() => expect(mocks.listWorkersByLeads).toHaveBeenCalledTimes(1));
    expect(mocks.subscribeOrcaWorkerChanged).toHaveBeenCalledTimes(1);
    expect(__getWorkerProjectionOwnerCountForTest('lead-1')).toBe(2);
  });

  it('does not fetch collaboration settings on mount and reads them for creation refresh', async () => {
    const hook = renderHook(() => useWorkers('lead-1'));

    await waitFor(() => {
      expect(hook.result.current.workers.map((worker) => worker.sessionId)).toEqual([
        'session-lead-1',
      ]);
    });
    expect(mocks.getCollaborationSettings).not.toHaveBeenCalled();

    await act(async () => {
      await revalidateActiveWorkerSettings('lead-1');
    });
    expect(mocks.getCollaborationSettings).toHaveBeenCalledOnce();
    expect(hook.result.current.softLimit).toBe(3);
    expect(hook.result.current.hardLimit).toBe(6);

    let result!: Awaited<ReturnType<typeof hook.result.current.refreshCreationState>>;
    await act(async () => {
      result = await hook.result.current.refreshCreationState();
    });

    expect(mocks.getCollaborationSettings).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ status: 'applied', hardLimit: 6 });
    expect(hook.result.current.hardLimit).toBe(6);
  });

  it('joins the initial in-flight request when the tab becomes active', async () => {
    vi.useFakeTimers();
    const first = deferred<Record<string, unknown[]>>();
    mocks.listWorkersByLeads.mockReturnValueOnce(first.promise);
    renderHook(() => useWorkers('lead-1'));
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    expect(mocks.listWorkersByLeads).toHaveBeenCalledOnce();

    const activeRefresh = revalidateActiveWorkersProjection('lead-1');
    first.resolve({ 'lead-1': [workerRecord('worker-a', 'session-a', true)] });
    await act(async () => {
      await activeRefresh;
      await vi.advanceTimersByTimeAsync(101);
    });

    expect(mocks.listWorkersByLeads).toHaveBeenCalledOnce();
  });

  it('refreshes only the changed lead and coalesces a burst of worker events', async () => {
    vi.useFakeTimers();
    __setWorkerProjectionCoalesceMsForTest(100);
    const hook = renderHook(() => useOrcaLeadWorkerMap([
      leadSession('lead-1'),
      leadSession('lead-2'),
    ]));
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    expect(hook.result.current.get('lead-1')?.has('session-lead-1')).toBe(true);
    mocks.listWorkersByLeads.mockClear();
    mocks.listWorkersByLeads.mockResolvedValueOnce({
      'lead-1': [workerRecord('worker-new', 'session-new', true)],
    });

    act(() => {
      callbacks.get('lead-1')?.();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60);
    });
    act(() => {
      callbacks.get('lead-1')?.();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(99);
    });
    expect(mocks.listWorkersByLeads).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await vi.runOnlyPendingTimersAsync();
    });
    expect(hook.result.current.get('lead-1')?.has('session-new')).toBe(true);

    expect(mocks.listWorkersByLeads).toHaveBeenCalledTimes(1);
    expect(mocks.listWorkersByLeads).toHaveBeenCalledWith(['lead-1']);
  });

  it('single-flights active settings refreshes for one lead', async () => {
    const settings = deferred<unknown>();
    mocks.getCollaborationSettings.mockReturnValueOnce(settings.promise);

    const first = revalidateActiveWorkerSettings('lead-1');
    const second = revalidateActiveWorkerSettings('lead-1');
    expect(first).toBe(second);
    expect(mocks.getCollaborationSettings).toHaveBeenCalledOnce();

    settings.resolve({ workerSoftLimit: 4, workerHardLimit: 7 });
    await expect(first).resolves.toEqual({ status: 'applied', hardLimit: 7, softLimit: 4 });
  });

  it('makes an authoritative refresh wait for the final trailing request', async () => {
    const first = deferred<Record<string, unknown[]>>();
    const second = deferred<Record<string, unknown[]>>();
    mocks.listWorkersByLeads.mockReturnValueOnce(first.promise);
    const hook = renderHook(() => useWorkers('lead-1'));
    await waitFor(() => expect(mocks.listWorkersByLeads).toHaveBeenCalledTimes(1));

    let refreshPromise!: ReturnType<typeof hook.result.current.refresh>;
    act(() => {
      refreshPromise = hook.result.current.refresh();
      callbacks.get('lead-1')?.();
    });
    expect(mocks.listWorkersByLeads).toHaveBeenCalledTimes(1);

    mocks.listWorkersByLeads.mockReturnValueOnce(second.promise);
    let refreshSettled = false;
    void refreshPromise.then(() => {
      refreshSettled = true;
    });
    await act(async () => {
      first.resolve({ 'lead-1': [workerRecord('worker-a', 'session-a', true)] });
    });
    await waitFor(() => expect(mocks.listWorkersByLeads).toHaveBeenCalledTimes(2));
    expect(refreshSettled).toBe(false);

    let result!: Awaited<typeof refreshPromise>;
    await act(async () => {
      second.resolve({ 'lead-1': [workerRecord('worker-b', 'session-b', true)] });
      result = await refreshPromise;
    });
    expect(result?.workers.map((worker) => worker.sessionId)).toEqual(['session-b']);
    expect(hook.result.current.workers.map((worker) => worker.sessionId)).toEqual(['session-b']);
  });

  it('routes remote leads through per-lead listWorkersByLead without the local batch channel', async () => {
    mocks.isRemoteSessionSticky.mockImplementation((leadSessionId: string) => leadSessionId === 'remote-lead');
    const hook = renderHook(() => useWorkers('remote-lead'));

    await waitFor(() => {
      expect(hook.result.current.workers.map((worker) => worker.sessionId)).toEqual(['session-a']);
    });

    expect(mocks.listWorkersByLead).toHaveBeenCalledWith('remote-lead', 'remote-lead');
    expect(mocks.listWorkersByLeads).not.toHaveBeenCalled();
  });

  it('keeps remote projection reads on the sticky device during a relay mapping gap', async () => {
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    remoteProjectsStore.setDeviceSessions('dev-sticky', 'Mac', [leadSession('remote-sticky')]);
    mocks.isRemoteSessionSticky.mockReturnValue(true);

    const hook = renderHook(() => useWorkers('remote-sticky'));
    await waitFor(() => expect(hook.result.current.workers).toHaveLength(1));

    remoteProjectsStore.setDeviceSessions('dev-sticky', 'Mac', []);
    mocks.listWorkersByLead.mockClear();
    await act(async () => {
      await hook.result.current.refresh();
    });
    expect(mocks.listWorkersByLead).toHaveBeenCalledWith('dev-sticky', 'remote-sticky');
    expect(mocks.listWorkersByLeads).not.toHaveBeenCalled();
    expect(getWorkerProjectionSnapshot('remote-sticky').leadDeviceId).toBe('dev-sticky');
  });

  it('keeps a shared-task host lead unavailable without asking the host or this computer for its workers', async () => {
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    const peer = sharedTaskHostPeer('shared-task', 'host-device');
    remoteProjectsStore.setDeviceSessions(peer, 'Host', [leadSession('shared-lead')]);
    mocks.isRemoteSessionSticky.mockReturnValue(true);

    const hook = renderHook(() => useWorkers('shared-lead'));
    let result: Awaited<ReturnType<typeof hook.result.current.refresh>> | undefined;
    await act(async () => {
      result = await hook.result.current.refresh();
      callbacks.get('shared-lead')?.();
      await revalidateActiveWorkersProjection('shared-lead');
    });

    expect(result).toMatchObject({ status: 'failed', workers: [] });
    expect(getWorkerProjectionSnapshot('shared-lead')).toMatchObject({ workerStatus: 'failed', workers: [] });
    expect(hook.result.current.workers).toEqual([]);
    expect(mocks.listWorkersByLead).not.toHaveBeenCalled();
    expect(mocks.listWorkersByLeads).not.toHaveBeenCalled();
    remoteProjectsStore.setDeviceSessions(peer, 'Host', []);
  });

  it('keeps old attention when a changed lead refresh fails', async () => {
    vi.useFakeTimers();
    mocks.listWorkersByLeads.mockResolvedValueOnce({
      'lead-1': [workerRecord('worker-done', 'session-done', false, 'done')],
    });
    renderHook(() => useOrcaWorkerAttentionWatcher([leadSession('lead-1')], undefined));
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });

    expect(__getWorkerAttentionSnapshotForTest().has('worker-done')).toBe(true);

    mocks.listWorkersByLeads.mockRejectedValueOnce(new Error('db busy'));
    act(() => callbacks.get('lead-1')?.());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
      await vi.runOnlyPendingTimersAsync();
    });

    expect(mocks.listWorkersByLeads).toHaveBeenCalledTimes(2);
    expect(__getWorkerAttentionSnapshotForTest().has('worker-done')).toBe(true);
  });

  it('applies a legal empty batch entry but keeps old workers and attention when a lead entry is missing', async () => {
    vi.useFakeTimers();
    mocks.listWorkersByLeads.mockResolvedValueOnce({
      'lead-1': [workerRecord('worker-done', 'session-done', false, 'done')],
    });
    const hook = renderHook(() => {
      useOrcaWorkerAttentionWatcher([leadSession('lead-1')], undefined);
      return useWorkers('lead-1');
    });
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    expect(hook.result.current.workers.map((worker) => worker.sessionId)).toEqual([
      'session-done',
    ]);
    expect(__getWorkerAttentionSnapshotForTest().has('worker-done')).toBe(true);

    mocks.listWorkersByLeads.mockResolvedValueOnce({ 'lead-1': [] });
    let emptyResult!: Awaited<ReturnType<typeof hook.result.current.refresh>>;
    await act(async () => {
      const refresh = hook.result.current.refresh();
      await vi.runOnlyPendingTimersAsync();
      emptyResult = await refresh;
    });
    expect(emptyResult).toMatchObject({ status: 'applied', workers: [] });
    expect(hook.result.current.workers).toEqual([]);
    expect(__getWorkerAttentionSnapshotForTest().has('worker-done')).toBe(false);

    mocks.listWorkersByLeads.mockResolvedValueOnce({
      'lead-1': [workerRecord('worker-done', 'session-done', false, 'done')],
    });
    await act(async () => {
      const refresh = hook.result.current.refresh();
      await vi.runOnlyPendingTimersAsync();
      await refresh;
    });
    expect(hook.result.current.workers.map((worker) => worker.sessionId)).toEqual([
      'session-done',
    ]);
    expect(__getWorkerAttentionSnapshotForTest().has('worker-done')).toBe(true);

    mocks.listWorkersByLeads.mockResolvedValueOnce({});
    let missingResult!: Awaited<ReturnType<typeof hook.result.current.refresh>>;
    await act(async () => {
      const refresh = hook.result.current.refresh();
      await vi.runOnlyPendingTimersAsync();
      missingResult = await refresh;
    });
    expect(missingResult).toMatchObject({ status: 'failed' });
    expect(missingResult?.workers.map((worker) => worker.sessionId)).toEqual(['session-done']);
    expect(hook.result.current.workers.map((worker) => worker.sessionId)).toEqual([
      'session-done',
    ]);
    expect(__getWorkerAttentionSnapshotForTest().has('worker-done')).toBe(true);

    mocks.listWorkersByLeads.mockResolvedValueOnce({ 'lead-1': null });
    let malformedResult!: Awaited<ReturnType<typeof hook.result.current.refresh>>;
    await act(async () => {
      const refresh = hook.result.current.refresh();
      await vi.runOnlyPendingTimersAsync();
      malformedResult = await refresh;
    });
    expect(malformedResult).toMatchObject({ status: 'failed' });
    expect(malformedResult?.workers.map((worker) => worker.sessionId)).toEqual(['session-done']);
    expect(__getWorkerAttentionSnapshotForTest().has('worker-done')).toBe(true);
  });

  it('lets a detached renderer derive attention from its owned lead projection', async () => {
    mocks.listWorkersByLeads.mockResolvedValueOnce({
      'lead-1': [workerRecord('worker-done', 'session-done', false, 'done')],
    });
    renderHook(() => useOrcaWorkerAttentionByLeadIds(['lead-1'], undefined));

    await waitFor(() => {
      expect(__getWorkerAttentionSnapshotForTest().has('worker-done')).toBe(true);
    });
  });

  it('keeps mounted consumers live after clearing an in-flight projection', async () => {
    vi.useFakeTimers();
    const stale = deferred<Record<string, unknown[]>>();
    mocks.listWorkersByLeads
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce({
        'lead-1': [workerRecord('worker-new', 'session-new', true)],
      });
    const hook = renderHook(() => useWorkers('lead-1'));
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });

    const refresh = hook.result.current.refresh();
    act(() => clearWorkersCache('lead-1'));
    await expect(refresh).resolves.toMatchObject({ status: 'failed' });
    await act(async () => {
      await vi.runAllTimersAsync();
      await Promise.resolve();
    });
    expect(hook.result.current.workers.map((worker) => worker.sessionId)).toEqual(['session-new']);

    await act(async () => {
      stale.resolve({ 'lead-1': [workerRecord('worker-stale', 'session-stale', true)] });
      await Promise.resolve();
    });
    expect(hook.result.current.workers.map((worker) => worker.sessionId)).toEqual(['session-new']);
  });

  it('does not render the previous lead projection on the first frame after a lead switch', async () => {
    const lead2 = deferred<Record<string, unknown[]>>();
    mocks.listWorkersByLeads.mockImplementation((leadSessionIds: string[]) => {
      if (leadSessionIds.includes('lead-2')) return lead2.promise;
      return Promise.resolve({
        'lead-1': [workerRecord('worker-a', 'session-a', true)],
      });
    });
    const hook = renderHook(({ lead }) => useWorkers(lead), {
      initialProps: { lead: 'lead-1' },
    });
    await waitFor(() => {
      expect(hook.result.current.workers.map((worker) => worker.sessionId)).toEqual(['session-a']);
    });

    hook.rerender({ lead: 'lead-2' });
    expect(hook.result.current.workers).toEqual([]);
    lead2.resolve({ 'lead-2': [workerRecord('worker-b', 'session-b', true)] });
  });

  it('isolates useOrcaLeadWorkerMap and scoped subscribers from unrelated lead updates and status-only churn', async () => {
    vi.useFakeTimers();
    let mapRenders = 0;
    const mapHook = renderHook(
      ({ sessions }) => {
        mapRenders += 1;
        return useOrcaLeadWorkerMap(sessions);
      },
      { initialProps: { sessions: [leadSession('lead-1'), leadSession('lead-2')] } },
    );
    const otherLeadHook = renderHook(() => useWorkers('lead-3'));
    const scopedListener = vi.fn();
    const unsubScoped = subscribeWorkerProjections(['lead-1', 'lead-2'], scopedListener);

    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });

    expect(mapHook.result.current.get('lead-1')?.has('session-lead-1')).toBe(true);
    expect(otherLeadHook.result.current.workers.map((w) => w.sessionId)).toEqual(['session-lead-3']);

    const baselineMap = mapHook.result.current;
    const baselineMapRenders = mapRenders;
    scopedListener.mockClear();

    mocks.listWorkersByLeads.mockResolvedValueOnce({
      'lead-3': [workerRecord('worker-lead-3-new', 'session-lead-3-new', true, 'running')],
    });
    act(() => {
      callbacks.get('lead-3')?.();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(101);
      await vi.runOnlyPendingTimersAsync();
    });

    expect(otherLeadHook.result.current.workers.map((w) => w.sessionId)).toEqual([
      'session-lead-3-new',
    ]);
    expect(scopedListener).not.toHaveBeenCalled();
    expect(mapRenders).toBe(baselineMapRenders);
    expect(mapHook.result.current).toBe(baselineMap);

    mocks.listWorkersByLeads.mockResolvedValueOnce({
      'lead-1': [workerRecord('worker-lead-1', 'session-lead-1', true, 'running')],
    });
    act(() => {
      callbacks.get('lead-1')?.();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(101);
      await vi.runOnlyPendingTimersAsync();
    });

    expect(scopedListener).toHaveBeenCalledTimes(1);
    expect(mapRenders).toBe(baselineMapRenders);
    expect(mapHook.result.current).toBe(baselineMap);

    unsubScoped();
  });

  it('skips emitting when refreshed workers or collaboration settings are structurally unchanged', async () => {
    vi.useFakeTimers();
    let renders = 0;
    const hook = renderHook(() => {
      renders += 1;
      return useWorkers('lead-1');
    });

    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    expect(hook.result.current.workers.map((w) => w.sessionId)).toEqual(['session-lead-1']);
    await act(async () => {
      await revalidateActiveWorkerSettings('lead-1');
    });
    expect(hook.result.current.hardLimit).toBe(6);

    const baselineRenders = renders;
    const baselineWorkers = hook.result.current.workers;

    await act(async () => {
      const refreshPromise = hook.result.current.refresh();
      await vi.runOnlyPendingTimersAsync();
      await refreshPromise;
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_100);
      await revalidateActiveWorkerSettings('lead-1');
    });

    expect(renders).toBe(baselineRenders);
    expect(hook.result.current.workers).toBe(baselineWorkers);
  });

  it('skips collaboration settings reads for shared-task host leads without hitting the host or local IPC', async () => {
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    const peer = sharedTaskHostPeer('shared-settings', 'host-device');
    remoteProjectsStore.setDeviceSessions(peer, 'Host', [leadSession('shared-settings-lead')]);
    mocks.isRemoteSessionSticky.mockReturnValue(true);

    try {
      const first = await revalidateActiveWorkerSettings('shared-settings-lead');
      const second = await revalidateActiveWorkerSettings('shared-settings-lead');
      const creation = await refreshWorkerCreationState('shared-settings-lead');

      expect(first).toEqual({ status: 'failed', hardLimit: null });
      expect(second).toEqual({ status: 'failed', hardLimit: null });
      expect(creation).toMatchObject({ status: 'failed', hardLimit: null, workers: [] });
      expect(mocks.getCollaborationSettings).not.toHaveBeenCalled();
    } finally {
      remoteProjectsStore.setDeviceSessions(peer, 'Host', []);
      __resetStickySessionOriginForTest();
    }
  });

  it('cools down passive permission denials with 5-minute TTL, lets active creation refresh bypass and clear cooldown after access restoration, and retries transient failures', async () => {
    vi.useFakeTimers();
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    const reopenListeners = new Set<(payload: { deviceId: string }) => void>();
    const controlListeners = new Set<(payload: { deviceId: string; enabled: boolean; disabledControlDeviceIds: string[] }) => void>();
    Object.assign((window as unknown as { electronAPI: Record<string, unknown> }).electronAPI, {
      deviceLink: {
        onPeerLinkReopened: (cb: (payload: { deviceId: string }) => void) => {
          reopenListeners.add(cb);
          return () => reopenListeners.delete(cb);
        },
        onControlTargetChanged: (cb: (payload: { deviceId: string; enabled: boolean; disabledControlDeviceIds: string[] }) => void) => {
          controlListeners.add(cb);
          return () => controlListeners.delete(cb);
        },
      },
    });
    remoteProjectsStore.setDeviceSessions('dev-denied', 'Denied Mac', [leadSession('remote-denied-lead')]);
    remoteProjectsStore.setDeviceSessions('dev-ttl', 'TTL Mac', [leadSession('remote-ttl-lead')]);
    remoteProjectsStore.setDeviceSessions('dev-transient', 'Flaky Mac', [leadSession('remote-flaky-lead')]);
    mocks.isRemoteSessionSticky.mockReturnValue(true);

    try {
      mocks.getCollaborationSettings
        .mockRejectedValueOnce(new Error('[DEVICE_LINK_ACCESS_REVOKED] access revoked'))
        .mockResolvedValueOnce({ workerSoftLimit: 4, workerHardLimit: 9 })
        .mockResolvedValueOnce({ workerSoftLimit: 4, workerHardLimit: 10 })
        .mockRejectedValueOnce(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel not allowed remotely'))
        .mockResolvedValueOnce({ workerSoftLimit: 5, workerHardLimit: 11 })
        .mockRejectedValueOnce(new Error('[PERMISSION_DENIED] denied'))
        .mockResolvedValueOnce({ workerSoftLimit: 6, workerHardLimit: 12 });

      expect(await revalidateActiveWorkerSettings('remote-denied-lead')).toEqual({ status: 'failed', hardLimit: null });
      expect(await revalidateActiveWorkerSettings('remote-denied-lead')).toEqual({ status: 'failed', hardLimit: null });
      expect(mocks.getCollaborationSettings).toHaveBeenCalledTimes(1);

      expect(await refreshWorkerCreationState('remote-denied-lead')).toMatchObject({
        status: 'applied',
        hardLimit: 9,
        softLimit: 4,
      });
      expect(mocks.getCollaborationSettings).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(1_100);
      expect(await revalidateActiveWorkerSettings('remote-denied-lead')).toEqual({
        status: 'applied',
        hardLimit: 10,
        softLimit: 4,
      });
      expect(mocks.getCollaborationSettings).toHaveBeenCalledTimes(3);

      await vi.advanceTimersByTimeAsync(1_100);
      expect(await revalidateActiveWorkerSettings('remote-denied-lead')).toEqual({ status: 'failed', hardLimit: null });
      expect(await revalidateActiveWorkerSettings('remote-denied-lead')).toEqual({ status: 'failed', hardLimit: null });
      expect(mocks.getCollaborationSettings).toHaveBeenCalledTimes(4);

      for (const cb of controlListeners) {
        cb({ deviceId: 'dev-denied', enabled: true, disabledControlDeviceIds: [] });
      }
      expect(await revalidateActiveWorkerSettings('remote-denied-lead')).toEqual({
        status: 'applied',
        hardLimit: 11,
        softLimit: 5,
      });
      expect(mocks.getCollaborationSettings).toHaveBeenCalledTimes(5);

      await vi.advanceTimersByTimeAsync(1_100);
      expect(await revalidateActiveWorkerSettings('remote-denied-lead')).toEqual({ status: 'failed', hardLimit: null });
      expect(await revalidateActiveWorkerSettings('remote-denied-lead')).toEqual({ status: 'failed', hardLimit: null });
      expect(mocks.getCollaborationSettings).toHaveBeenCalledTimes(6);

      setDataOwnerGeneration('next-owner');
      expect(await revalidateActiveWorkerSettings('remote-denied-lead')).toEqual({
        status: 'applied',
        hardLimit: 12,
        softLimit: 6,
      });
      expect(mocks.getCollaborationSettings).toHaveBeenCalledTimes(7);

      mocks.getCollaborationSettings.mockReset();
      mocks.getCollaborationSettings
        .mockRejectedValueOnce(new Error('[PERMISSION_DENIED] temporary revoke'))
        .mockResolvedValueOnce({ workerSoftLimit: 3, workerHardLimit: 8 });

      expect(await revalidateActiveWorkerSettings('remote-ttl-lead')).toEqual({ status: 'failed', hardLimit: null });
      await vi.advanceTimersByTimeAsync(SETTINGS_DENIAL_COOLDOWN_MS - 1);
      expect(await revalidateActiveWorkerSettings('remote-ttl-lead')).toEqual({ status: 'failed', hardLimit: null });
      expect(mocks.getCollaborationSettings).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(await revalidateActiveWorkerSettings('remote-ttl-lead')).toEqual({
        status: 'applied',
        hardLimit: 8,
        softLimit: 3,
      });
      expect(mocks.getCollaborationSettings).toHaveBeenCalledTimes(2);

      mocks.getCollaborationSettings.mockReset();
      mocks.getCollaborationSettings
        .mockRejectedValueOnce(new Error('[INVOKE_TIMEOUT] timed out'))
        .mockResolvedValueOnce({ workerSoftLimit: 2, workerHardLimit: 7 });

      expect(await revalidateActiveWorkerSettings('remote-flaky-lead')).toEqual({ status: 'failed', hardLimit: null });
      expect(await revalidateActiveWorkerSettings('remote-flaky-lead')).toEqual({
        status: 'applied',
        hardLimit: 7,
        softLimit: 2,
      });
      expect(mocks.getCollaborationSettings).toHaveBeenCalledTimes(2);
    } finally {
      remoteProjectsStore.setDeviceSessions('dev-denied', 'Denied Mac', []);
      remoteProjectsStore.setDeviceSessions('dev-ttl', 'TTL Mac', []);
      remoteProjectsStore.setDeviceSessions('dev-transient', 'Flaky Mac', []);
      __resetStickySessionOriginForTest();
      vi.useRealTimers();
    }
  });

  it('ignores a late permission denial after a newer settings read on the same peer succeeded', async () => {
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    const reopenListeners = new Set<(payload: { deviceId: string }) => void>();
    Object.assign((window as unknown as { electronAPI: Record<string, unknown> }).electronAPI, {
      deviceLink: {
        onPeerLinkReopened: (cb: (payload: { deviceId: string }) => void) => {
          reopenListeners.add(cb);
          return () => reopenListeners.delete(cb);
        },
      },
    });
    remoteProjectsStore.setDeviceSessions('dev-race', 'Race Mac', [
      leadSession('race-lead-a'),
      leadSession('race-lead-b'),
    ]);
    mocks.isRemoteSessionSticky.mockReturnValue(true);

    try {
      let rejectOld!: (error: Error) => void;
      const oldRequest = new Promise<unknown>((_resolve, reject) => {
        rejectOld = reject;
      });
      mocks.getCollaborationSettings
        .mockReturnValueOnce(oldRequest)
        .mockResolvedValueOnce({ workerSoftLimit: 3, workerHardLimit: 8 })
        .mockResolvedValueOnce({ workerSoftLimit: 3, workerHardLimit: 8 });

      const firstPromise = revalidateActiveWorkerSettings('race-lead-a');
      const secondResult = await revalidateActiveWorkerSettings('race-lead-b');
      expect(secondResult).toEqual({ status: 'applied', hardLimit: 8, softLimit: 3 });

      rejectOld(new Error('[PERMISSION_DENIED] stale denial'));
      await firstPromise;

      const thirdResult = await revalidateActiveWorkerSettings('race-lead-a');
      expect(thirdResult).toEqual({ status: 'applied', hardLimit: 8, softLimit: 3 });
      expect(mocks.getCollaborationSettings).toHaveBeenCalledTimes(3);
    } finally {
      remoteProjectsStore.setDeviceSessions('dev-race', 'Race Mac', []);
      __resetStickySessionOriginForTest();
    }
  });

  it('discards an older overlapping settings success after a newer denial and keeps the passive cooldown', async () => {
    let resolveOlder!: (value: unknown) => void;
    const olderRead = readCollaborationSettingsForDevice(
      'dev-overlap-denied',
      () => new Promise<unknown>((resolve) => { resolveOlder = resolve; }),
    );
    expect(
      await readCollaborationSettingsForDevice('dev-overlap-denied', () =>
        Promise.reject(new Error('[PERMISSION_DENIED] newer denial'))),
    ).toBeNull();

    resolveOlder({ workerSoftLimit: 3, workerHardLimit: 8 });
    expect(await olderRead).toBeNull();

    const passiveProbe = vi.fn().mockResolvedValue({ workerSoftLimit: 3, workerHardLimit: 8 });
    expect(
      await readCollaborationSettingsForDevice('dev-overlap-denied', passiveProbe, { respectDenialCooldown: true }),
    ).toBeNull();
    expect(passiveProbe).not.toHaveBeenCalled();

    const activeProbe = vi.fn().mockResolvedValue({ workerSoftLimit: 3, workerHardLimit: 8 });
    expect(await readCollaborationSettingsForDevice('dev-overlap-denied', activeProbe)).toEqual({
      workerSoftLimit: 3,
      workerHardLimit: 8,
    });
    expect(activeProbe).toHaveBeenCalledTimes(1);
  });

  it('still returns an older overlapping settings success when only a newer success settled first', async () => {
    let resolveOlder!: (value: unknown) => void;
    const olderRead = readCollaborationSettingsForDevice(
      'dev-overlap-success',
      () => new Promise<unknown>((resolve) => { resolveOlder = resolve; }),
    );
    expect(
      await readCollaborationSettingsForDevice('dev-overlap-success', async () => ({ workerHardLimit: 9 })),
    ).toEqual({ workerHardLimit: 9 });

    resolveOlder({ workerHardLimit: 8 });
    expect(await olderRead).toEqual({ workerHardLimit: 8 });
  });

  it('ignores a late settings success from an older epoch and preserves unrelated denied peers across bounded eviction', async () => {
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    const reopenListeners = new Set<(payload: { deviceId: string }) => void>();
    Object.assign((window as unknown as { electronAPI: Record<string, unknown> }).electronAPI, {
      deviceLink: {
        onPeerLinkReopened: (cb: (payload: { deviceId: string }) => void) => {
          reopenListeners.add(cb);
          return () => reopenListeners.delete(cb);
        },
      },
    });
    remoteProjectsStore.setDeviceSessions('dev-stale-ok', 'Stale OK Mac', [
      leadSession('stale-ok-lead-a'),
      leadSession('stale-ok-lead-b'),
    ]);
    remoteProjectsStore.setDeviceSessions('dev-keep-denied', 'Keep Denied Mac', [
      leadSession('keep-denied-lead'),
    ]);
    remoteProjectsStore.setDeviceSessions('dev-evicted-race', 'Evicted Race Mac', [
      leadSession('evicted-race-a'),
      leadSession('evicted-race-b'),
    ]);
    mocks.isRemoteSessionSticky.mockReturnValue(true);

    try {
      let resolveOldSuccess!: (value: unknown) => void;
      const oldSuccess = new Promise<unknown>((resolve) => {
        resolveOldSuccess = resolve;
      });
      mocks.getCollaborationSettings
        .mockReturnValueOnce(oldSuccess)
        .mockRejectedValueOnce(new Error('[PERMISSION_DENIED] denied in new epoch'));

      const oldPromise = revalidateActiveWorkerSettings('stale-ok-lead-a');
      for (const cb of reopenListeners) cb({ deviceId: 'dev-stale-ok' });
      expect(await revalidateActiveWorkerSettings('stale-ok-lead-b')).toEqual({ status: 'failed', hardLimit: null });

      resolveOldSuccess({ workerSoftLimit: 3, workerHardLimit: 8 });
      await oldPromise;

      expect(await revalidateActiveWorkerSettings('stale-ok-lead-b')).toEqual({ status: 'failed', hardLimit: null });
      expect(mocks.getCollaborationSettings).toHaveBeenCalledTimes(2);

      mocks.getCollaborationSettings.mockReset();
      mocks.getCollaborationSettings.mockRejectedValueOnce(new Error('[PERMISSION_DENIED] denied peer'));
      expect(await revalidateActiveWorkerSettings('keep-denied-lead')).toEqual({ status: 'failed', hardLimit: null });
      expect(mocks.getCollaborationSettings).toHaveBeenCalledTimes(1);

      let rejectEvictedOld!: (error: Error) => void;
      const evictedOld = new Promise<unknown>((_resolve, reject) => { rejectEvictedOld = reject; });
      mocks.getCollaborationSettings
        .mockReturnValueOnce(evictedOld)
        .mockResolvedValueOnce({ workerSoftLimit: 2, workerHardLimit: 5 })
        .mockResolvedValueOnce({ workerSoftLimit: 2, workerHardLimit: 6 });

      const evictedOldPromise = revalidateActiveWorkerSettings('evicted-race-a');
      expect(await revalidateActiveWorkerSettings('evicted-race-b')).toEqual({
        status: 'applied',
        hardLimit: 5,
        softLimit: 2,
      });

      for (let i = 0; i < 270; i += 1) {
        for (const cb of reopenListeners) cb({ deviceId: `other-peer-${i}` });
      }

      expect(await revalidateActiveWorkerSettings('keep-denied-lead')).toEqual({ status: 'failed', hardLimit: null });

      rejectEvictedOld(new Error('[PERMISSION_DENIED] stale after eviction'));
      await evictedOldPromise;

      expect(await revalidateActiveWorkerSettings('evicted-race-a')).toEqual({
        status: 'applied',
        hardLimit: 6,
        softLimit: 2,
      });
      expect(mocks.getCollaborationSettings).toHaveBeenCalledTimes(4);
    } finally {
      remoteProjectsStore.setDeviceSessions('dev-stale-ok', 'Stale OK Mac', []);
      remoteProjectsStore.setDeviceSessions('dev-keep-denied', 'Keep Denied Mac', []);
      remoteProjectsStore.setDeviceSessions('dev-evicted-race', 'Evicted Race Mac', []);
      __resetStickySessionOriginForTest();
    }
  });

  it('does not let an active creation refresh inherit an in-flight passive settings read', async () => {
    const passive = deferred<unknown>();
    mocks.getCollaborationSettings
      .mockReturnValueOnce(passive.promise)
      .mockResolvedValueOnce({ workerSoftLimit: 3, workerHardLimit: 6 });

    const passiveRead = revalidateActiveWorkerSettings('lead-1');
    const creation = await refreshWorkerCreationState('lead-1');

    expect(mocks.getCollaborationSettings).toHaveBeenCalledTimes(2);
    expect(creation).toMatchObject({ status: 'applied', hardLimit: 6, softLimit: 3 });

    passive.resolve({ workerSoftLimit: 1, workerHardLimit: 2 });
    await expect(passiveRead).resolves.toEqual({ status: 'failed', hardLimit: null });
  });

  it('keeps an earlier successful passive settings read when a newer active creation read fails transiently', async () => {
    const passive = deferred<unknown>();
    mocks.getCollaborationSettings
      .mockReturnValueOnce(passive.promise)
      .mockRejectedValueOnce(new Error('transient'));

    const passiveRead = revalidateActiveWorkerSettings('lead-1');
    const creation = await refreshWorkerCreationState('lead-1');
    expect(creation.status).toBe('failed');

    passive.resolve({ workerSoftLimit: 2, workerHardLimit: 5 });
    await expect(passiveRead).resolves.toMatchObject({ status: 'applied', hardLimit: 5, softLimit: 2 });
  });

  it('drops an earlier successful settings read when the lead has been rebound to another device meanwhile', async () => {
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    try {
      remoteProjectsStore.setDeviceSessions('dev-rebind-a', 'Mac A', [leadSession('rebind-lead')]);
      const passive = deferred<unknown>();
      mocks.getCollaborationSettings
        .mockReset()
        .mockReturnValueOnce(passive.promise)
        .mockRejectedValueOnce(new Error('transient'));

      const passiveRead = revalidateActiveWorkerSettings('rebind-lead');
      remoteProjectsStore.setDeviceSessions('dev-rebind-a', 'Mac A', []);
      remoteProjectsStore.setDeviceSessions('dev-rebind-b', 'Mac B', [leadSession('rebind-lead')]);
      expect((await refreshWorkerCreationState('rebind-lead')).status).toBe('failed');

      passive.resolve({ workerSoftLimit: 2, workerHardLimit: 5 });
      await expect(passiveRead).resolves.toEqual({ status: 'failed', hardLimit: null });
    } finally {
      remoteProjectsStore.setDeviceSessions('dev-rebind-a', 'Mac A', []);
      remoteProjectsStore.setDeviceSessions('dev-rebind-b', 'Mac B', []);
      __resetStickySessionOriginForTest();
    }
  });

  it('queries the new device instead of reusing an in-flight or fresh settings read after the lead is rebound', async () => {
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    try {
      remoteProjectsStore.setDeviceSessions('dev-reuse-a', 'Mac A', [leadSession('reuse-lead')]);
      const oldRead = deferred<unknown>();
      mocks.getCollaborationSettings
        .mockReset()
        .mockReturnValueOnce(oldRead.promise)
        .mockResolvedValueOnce({ workerSoftLimit: 3, workerHardLimit: 8 });

      const oldPassive = revalidateActiveWorkerSettings('reuse-lead');
      remoteProjectsStore.setDeviceSessions('dev-reuse-a', 'Mac A', []);
      remoteProjectsStore.setDeviceSessions('dev-reuse-b', 'Mac B', [leadSession('reuse-lead')]);

      await expect(revalidateActiveWorkerSettings('reuse-lead')).resolves.toMatchObject({
        status: 'applied',
        hardLimit: 8,
      });
      expect(mocks.getCollaborationSettings).toHaveBeenCalledTimes(2);

      oldRead.resolve({ workerSoftLimit: 1, workerHardLimit: 2 });
      await expect(oldPassive).resolves.toEqual({ status: 'failed', hardLimit: null });
    } finally {
      remoteProjectsStore.setDeviceSessions('dev-reuse-a', 'Mac A', []);
      remoteProjectsStore.setDeviceSessions('dev-reuse-b', 'Mac B', []);
      __resetStickySessionOriginForTest();
    }
  });

  it('applies a returning device settings read after a round trip rebind and never leaves the intermediate device limits in the snapshot', async () => {
    const { remoteProjectsStore } = await import('@/features/device-link/remoteProjectsStore');
    const bind = (device: 'a' | 'b') => {
      remoteProjectsStore.setDeviceSessions('dev-trip-a', 'Mac A', device === 'a' ? [leadSession('trip-lead')] : []);
      remoteProjectsStore.setDeviceSessions('dev-trip-b', 'Mac B', device === 'b' ? [leadSession('trip-lead')] : []);
    };
    try {
      bind('a');
      const firstA = deferred<unknown>();
      mocks.getCollaborationSettings
        .mockReset()
        .mockReturnValueOnce(firstA.promise)
        .mockResolvedValueOnce({ workerSoftLimit: 3, workerHardLimit: 9 })
        .mockRejectedValueOnce(new Error('transient'));

      const hook = renderHook(() => useWorkers('trip-lead'));
      const readA = revalidateActiveWorkerSettings('trip-lead');
      bind('b');
      await expect(revalidateActiveWorkerSettings('trip-lead')).resolves.toMatchObject({ status: 'applied', hardLimit: 9 });
      bind('a');
      await expect(revalidateActiveWorkerSettings('trip-lead')).resolves.toEqual({ status: 'failed', hardLimit: null });
      expect(hook.result.current.hardLimit).not.toBe(9);

      firstA.resolve({ workerSoftLimit: 2, workerHardLimit: 5 });
      await expect(readA).resolves.toMatchObject({ status: 'applied', hardLimit: 5 });
      await waitFor(() => expect(hook.result.current.hardLimit).toBe(5));
    } finally {
      remoteProjectsStore.setDeviceSessions('dev-trip-a', 'Mac A', []);
      remoteProjectsStore.setDeviceSessions('dev-trip-b', 'Mac B', []);
      __resetStickySessionOriginForTest();
    }
  });

  it('keeps an in-flight settings read of an unrelated peer valid while other peers fill the bounded settlement table', async () => {
    const reopenListeners = new Set<(payload: { deviceId: string }) => void>();
    Object.assign((window as unknown as { electronAPI: Record<string, unknown> }).electronAPI, {
      deviceLink: {
        onPeerLinkReopened: (cb: (payload: { deviceId: string }) => void) => {
          reopenListeners.add(cb);
          return () => reopenListeners.delete(cb);
        },
      },
    });
    let resolveRead!: (value: unknown) => void;
    const pending = readCollaborationSettingsForDevice(
      'dev-unrelated-inflight',
      () => new Promise<unknown>((resolve) => { resolveRead = resolve; }),
    );
    for (let i = 0; i < 300; i += 1) {
      for (const cb of reopenListeners) cb({ deviceId: `fill-peer-${i}` });
    }

    resolveRead({ workerHardLimit: 7 });
    expect(await pending).toEqual({ workerHardLimit: 7 });
  });

  describe('remote member reads rejected before this instance owns the device link', () => {
    type LinkStatus = { status: 'stopped' | 'connecting' | 'online'; directDataDeviceIds?: string[] };
    const leadsByDevice = { 'dev-one': ['standby-lead-1', 'standby-lead-2'], 'dev-two': ['standby-lead-3'] };
    const allLeads = Object.values(leadsByDevice).flat();
    const standbyError = () => new Error(
      "Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_STANDBY] device-link is owned by another instance on this machine",
    );
    let statusListeners: Set<(payload: LinkStatus) => void>;
    let ownershipListeners: Set<(payload: { standby: boolean }) => void>;
    let releases: Array<() => void>;
    let store: typeof import('@/features/device-link/remoteProjectsStore').remoteProjectsStore;

    const settle = () => vi.advanceTimersByTimeAsync(1_000);
    const pushStatus = async (payload: LinkStatus) => {
      for (const listener of statusListeners) listener(payload);
      await settle();
    };
    const requestedLeads = () => mocks.listWorkersByLead.mock.calls.map(([, leadSessionId]) => leadSessionId);

    beforeEach(async () => {
      vi.useFakeTimers();
      ({ remoteProjectsStore: store } = await import('@/features/device-link/remoteProjectsStore'));
      statusListeners = new Set();
      ownershipListeners = new Set();
      releases = [];
      Object.assign((window as unknown as { electronAPI: Record<string, unknown> }).electronAPI, {
        deviceLink: {
          onStatusChanged: (cb: (payload: LinkStatus) => void) => {
            statusListeners.add(cb);
            return () => statusListeners.delete(cb);
          },
          onOwnershipChanged: (cb: (payload: { standby: boolean }) => void) => {
            ownershipListeners.add(cb);
            return () => ownershipListeners.delete(cb);
          },
        },
      });
      for (const [deviceId, leads] of Object.entries(leadsByDevice)) {
        store.setDeviceSessions(deviceId, deviceId, leads.map(leadSession));
      }
      mocks.isRemoteSessionSticky.mockReturnValue(true);
      mocks.listWorkersByLead.mockReset();
      mocks.listWorkersByLead.mockRejectedValue(standbyError());
    });

    afterEach(() => {
      for (const release of releases) release();
      for (const deviceId of Object.keys(leadsByDevice)) store.setDeviceSessions(deviceId, deviceId, []);
      __resetStickySessionOriginForTest();
      mocks.listWorkersByLead.mockReset();
    });

    it('rereads each rejected lead exactly once when the link comes online, without an ownership push', async () => {
      releases = allLeads.map((lead) => retainWorkerProjection(lead));
      await settle();
      expect(requestedLeads()).toEqual(allLeads);
      expect(allLeads.map((lead) => getWorkerProjectionSnapshot(lead).workerStatus)).toEqual(['failed', 'failed', 'failed']);

      mocks.listWorkersByLead.mockClear();
      mocks.listWorkersByLead.mockResolvedValue([workerRecord('worker-a', 'session-a', true)]);
      await pushStatus({ status: 'connecting' });
      expect(requestedLeads()).toEqual([]);

      await pushStatus({ status: 'online' });
      expect(requestedLeads().sort()).toEqual(allLeads);
      for (const lead of allLeads) {
        expect(getWorkerProjectionSnapshot(lead)).toMatchObject({
          workerStatus: 'applied',
          workers: [{ sessionId: 'session-a' }],
        });
      }

      await pushStatus({ status: 'online' });
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(mocks.listWorkersByLead).toHaveBeenCalledTimes(allLeads.length);
    });

    it('rereads once when an ownership push precedes the online status', async () => {
      releases = [retainWorkerProjection('standby-lead-1')];
      await settle();
      mocks.listWorkersByLead.mockClear();
      mocks.listWorkersByLead.mockResolvedValue([workerRecord('worker-a', 'session-a', true)]);

      for (const listener of ownershipListeners) listener({ standby: false });
      await pushStatus({ status: 'connecting' });
      expect(requestedLeads()).toEqual([]);
      await pushStatus({ status: 'online' });
      expect(requestedLeads()).toEqual(['standby-lead-1']);
    });

    it('does not repeat an automatic reread that is rejected again until an ordinary read is rejected', async () => {
      releases = [retainWorkerProjection('standby-lead-1')];
      await settle();
      mocks.listWorkersByLead.mockClear();

      for (let push = 0; push < 5; push += 1) await pushStatus({ status: 'online' });
      expect(requestedLeads()).toEqual(['standby-lead-1']);
      expect(getWorkerProjectionSnapshot('standby-lead-1').workerStatus).toBe('failed');

      await revalidateActiveWorkersProjection('standby-lead-1');
      mocks.listWorkersByLead.mockClear();
      mocks.listWorkersByLead.mockResolvedValue([workerRecord('worker-a', 'session-a', true)]);
      for (let push = 0; push < 3; push += 1) await pushStatus({ status: 'online' });
      expect(requestedLeads()).toEqual(['standby-lead-1']);
      expect(getWorkerProjectionSnapshot('standby-lead-1').workerStatus).toBe('applied');
    });

    it('rereads only the leads whose device is reachable directly while the relay is still connecting', async () => {
      releases = allLeads.map((lead) => retainWorkerProjection(lead));
      await settle();
      mocks.listWorkersByLead.mockClear();
      mocks.listWorkersByLead.mockResolvedValue([]);

      await pushStatus({ status: 'connecting', directDataDeviceIds: ['dev-two'] });
      expect(requestedLeads()).toEqual(['standby-lead-3']);
      await pushStatus({ status: 'online', directDataDeviceIds: ['dev-two'] });
      expect(requestedLeads()).toEqual(['standby-lead-3', 'standby-lead-1', 'standby-lead-2']);
    });

    it('leaves successful, otherwise failed, already refreshed and released leads alone', async () => {
      mocks.listWorkersByLead.mockImplementation(async (_deviceId: string, lead: string) => {
        if (lead === 'standby-lead-2') throw new Error('[PERMISSION_DENIED] denied');
        if (lead === 'standby-lead-3') return [];
        throw standbyError();
      });
      releases = allLeads.map((lead) => retainWorkerProjection(lead));
      const releaseGone = retainWorkerProjection('standby-lead-1');
      await settle();
      releases[0]!();
      releaseGone();
      mocks.listWorkersByLead.mockClear();
      await pushStatus({ status: 'online' });
      expect(requestedLeads()).toEqual([]);

      releases[0] = retainWorkerProjection('standby-lead-1');
      await settle();
      mocks.listWorkersByLead.mockImplementation(async () => []);
      await revalidateActiveWorkersProjection('standby-lead-1');
      mocks.listWorkersByLead.mockClear();
      await pushStatus({ status: 'online' });
      expect(requestedLeads()).toEqual([]);
    });
  });
});
