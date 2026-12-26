// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';

const pushListeners = new Set<(deviceId: string, leadSessionId: string) => void>();

vi.mock('react-native', () => ({ Alert: { alert: vi.fn() } }));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  subscribeRemoteOrcaWorkerChanged: (listener: (deviceId: string, leadSessionId: string) => void) => {
    pushListeners.add(listener);
    return () => pushListeners.delete(listener);
  },
  subscribeRemotePluginEngineCatalogChanged: () => () => undefined,
  useDeviceLink: () => ({ invoke: vi.fn() }),
}));
vi.mock('@/session/ContextSheetCollabView', () => ({ canSubmitOrcaWorkerForm: () => true }));
vi.mock('@/session/fullAccessConfirmation', () => ({ confirmFullAccessChange: async () => true }));

const { useOrcaTeam, useSessionOrcaCollab } = await import('@/session/useSessionOrcaCollab');
const { remoteSessionStore, sessionPendingWrites } = await import('@/session/remoteSessionStore');

let root: Root;
let host: HTMLDivElement;
let latest: ReturnType<typeof useOrcaTeam> | null = null;

function Probe(props: { maker: MobileMakerTransport; leadSessionId: string | null }) {
  latest = useOrcaTeam({ maker: props.maker, deviceId: 'dev-1', leadSessionId: props.leadSessionId });
  return null;
}

function fakeMaker(listWorkers: ReturnType<typeof vi.fn>): MobileMakerTransport {
  return {
    orca: {
      listWorkers,
      getCollaborationSettings: vi.fn(async () => ({ workerSoftLimit: 2, workerHardLimit: 4 })),
    },
  } as unknown as MobileMakerTransport;
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  pushListeners.clear();
  latest = null;
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

it('loads the Lead team and refreshes only on worker-changed pushes for that Lead and device', async () => {
  const listWorkers = vi.fn(async () => [{ id: 'w-1', sessionId: 's-1', status: 'running' }]);
  const maker = fakeMaker(listWorkers);
  await act(async () => root.render(<Probe maker={maker} leadSessionId="lead-1" />));
  expect(listWorkers).toHaveBeenCalledTimes(1);
  expect(latest?.workers.map((worker) => worker.workerId)).toEqual(['w-1']);
  expect(latest?.settings?.workerHardLimit).toBe(4);

  await act(async () => {
    for (const listener of pushListeners) listener('dev-1', 'other-lead');
    for (const listener of pushListeners) listener('dev-2', 'lead-1');
  });
  expect(listWorkers).toHaveBeenCalledTimes(1);

  await act(async () => {
    for (const listener of pushListeners) listener('dev-1', 'lead-1');
  });
  expect(listWorkers).toHaveBeenCalledTimes(2);
});

it('does not load or subscribe for non-Lead tasks', async () => {
  const listWorkers = vi.fn(async () => []);
  await act(async () => root.render(<Probe maker={fakeMaker(listWorkers)} leadSessionId={null} />));
  expect(listWorkers).not.toHaveBeenCalled();
  expect(pushListeners.size).toBe(0);
  expect(latest?.workers).toEqual([]);
});

it('surfaces load failures without dropping the last known list', async () => {
  const listWorkers = vi.fn()
    .mockResolvedValueOnce([{ id: 'w-1', sessionId: 's-1' }])
    .mockRejectedValueOnce(new Error('[NOT_CONNECTED] offline'));
  await act(async () => root.render(<Probe maker={fakeMaker(listWorkers)} leadSessionId="lead-1" />));
  await act(async () => { await latest?.refresh(); });
  expect(latest?.workers.map((worker) => worker.workerId)).toEqual(['w-1']);
  expect(latest?.error).toBeTruthy();
});

it('looks up the Worker Lead again after reconnecting when the first lookup failed', async () => {
  const { useOrcaWorkerLeadSessionId } = await import('@/session/useSessionOrcaCollab');
  const getTeamByWorkerSession = vi.fn()
    .mockRejectedValueOnce(new Error('[DEVICE_OFFLINE] offline'))
    .mockResolvedValueOnce({ leadSessionId: 'lead-9' });
  const maker = { orca: { getTeamByWorkerSession } } as unknown as MobileMakerTransport;
  let lead: string | null = null;
  function WorkerProbe({ epoch }: { epoch: number }) {
    lead = useOrcaWorkerLeadSessionId({ maker, workerSessionId: 'worker-1', connectionEpoch: epoch });
    return null;
  }
  await act(async () => root.render(<WorkerProbe epoch={1} />));
  expect(lead).toBeNull();
  await act(async () => root.render(<WorkerProbe epoch={2} />));
  expect(lead).toBe('lead-9');
  expect(getTeamByWorkerSession).toHaveBeenCalledTimes(2);
});

it('reloads the team after reconnecting, since pushes may have been missed', async () => {
  const listWorkers = vi.fn(async () => []);
  const maker = fakeMaker(listWorkers);
  function EpochProbe({ epoch }: { epoch: number }) {
    latest = useOrcaTeam({ maker, deviceId: 'dev-1', leadSessionId: 'lead-1', connectionEpoch: epoch });
    return null;
  }
  await act(async () => root.render(<EpochProbe epoch={1} />));
  expect(listWorkers).toHaveBeenCalledTimes(1);
  await act(async () => root.render(<EpochProbe epoch={1} />));
  expect(listWorkers).toHaveBeenCalledTimes(1);
  await act(async () => root.render(<EpochProbe epoch={2} />));
  expect(listWorkers).toHaveBeenCalledTimes(2);
});

it('keeps the last collaboration limits when a later settings read fails', async () => {
  const listWorkers = vi.fn(async () => []);
  const getCollaborationSettings = vi.fn()
    .mockResolvedValueOnce({ workerSoftLimit: 6, workerHardLimit: 10 })
    .mockRejectedValueOnce(new Error('[INVOKE_TIMEOUT] timed out'));
  const maker = { orca: { listWorkers, getCollaborationSettings } } as unknown as MobileMakerTransport;
  await act(async () => root.render(<Probe maker={maker} leadSessionId="lead-1" />));
  expect(latest?.settings?.workerHardLimit).toBe(10);
  await act(async () => { await latest!.refresh(); });
  expect(latest?.settings?.workerHardLimit).toBe(10);
});

it('leaves limits unknown instead of assuming defaults when they were never read', async () => {
  const maker = {
    orca: {
      listWorkers: vi.fn(async () => []),
      getCollaborationSettings: vi.fn(async () => { throw new Error('[INVOKE_TIMEOUT] timed out'); }),
    },
  } as unknown as MobileMakerTransport;
  await act(async () => root.render(<Probe maker={maker} leadSessionId="lead-1" />));
  expect(latest?.settings).toBeNull();
});

it('hides a Worker whose archive is in flight, even when a refresh brings it back', async () => {
  const listWorkers = vi.fn(async () => [
    { id: 'w-1', sessionId: 's-1', status: 'idle' },
    { id: 'w-2', sessionId: 's-2', status: 'idle' },
  ]);
  await act(async () => root.render(<Probe maker={fakeMaker(listWorkers)} leadSessionId="lead-1" />));
  const release = sessionPendingWrites.track('s-1', ['status']);
  try {
    await act(async () => { await latest!.refresh(); });
    expect(latest?.workers.map((worker) => worker.workerId)).toEqual(['w-2']);
  } finally {
    release();
  }
  await act(async () => { await latest!.refresh(); });
  expect(latest?.workers.map((worker) => worker.workerId)).toEqual(['w-1', 'w-2']);
});

it('drops a Worker locally and restores it at its original position', async () => {
  const listWorkers = vi.fn(async () => [
    { id: 'w-1', sessionId: 's-1' },
    { id: 'w-2', sessionId: 's-2' },
  ]);
  await act(async () => root.render(<Probe maker={fakeMaker(listWorkers)} leadSessionId="lead-1" />));
  const target = latest!.workers[0]!;
  let restore: () => void = () => undefined;
  act(() => { restore = latest!.dropWorker(target); });
  expect(latest?.workers.map((worker) => worker.workerId)).toEqual(['w-2']);
  act(() => restore());
  expect(latest?.workers.map((worker) => worker.workerId)).toEqual(['w-1', 'w-2']);
});

it('reuses a context-covering snapshotBeforeMs across timed-out dispatch retries and isolates stale saves across session switches', async () => {
  const leadA = 'lead-dispatch-a';
  const leadB = 'lead-dispatch-b';
  const leadAMsgTime = 1_700_000_000_000;
  remoteSessionStore.setMessages(leadA, [
    {
      id: 'm-1',
      clientId: 'client-m-1',
      sessionId: leadA,
      role: 'user',
      content: 'Fix mobile collab dispatch',
      toolUseId: null,
      agentMeta: null,
      createdAt: new Date(leadAMsgTime).toISOString(),
    },
  ]);

  let resolveLeadAUpdate!: () => void;
  const dispatchUiAssignment = vi.fn()
    .mockRejectedValueOnce(new Error('[INVOKE_TIMEOUT] timed out'))
    .mockResolvedValueOnce({ ok: true })
    .mockResolvedValueOnce({ ok: true });
  const updateWorker = vi.fn(() => new Promise<void>((resolve) => {
    resolveLeadAUpdate = resolve;
  }));
  const listWorkers = vi.fn(async (sid: string) => (
    sid === leadA
      ? [{ id: 'w-a', sessionId: 'ws-a', role: 'developer', label: 'alpha', status: 'idle' }]
      : [{ id: 'w-b', sessionId: 'ws-b', role: 'reviewer', label: 'beta', status: 'idle' }]
  ));
  const maker = {
    listAvailableAgents: vi.fn(async () => ['codex', 'claude-code']),
    getCapabilities: vi.fn(async () => ({ supportsOrcaWorkerUpdate: true })),
    getPluginSettings: vi.fn(async () => ({})),
    orca: {
      listWorkers,
      listExecutionDevices: vi.fn(async () => []),
      getCollaborationSettings: vi.fn(async () => ({ workerSoftLimit: 2, workerHardLimit: 4 })),
      getWorkerRoles: vi.fn(async () => ({ roles: ['developer', 'reviewer'] })),
      getWorkerPermissionPreference: vi.fn(async () => ({ mode: 'auto' })),
      dispatchUiAssignment,
      updateWorker,
    },
  } as unknown as MobileMakerTransport;

  let collab: ReturnType<typeof useSessionOrcaCollab> | null = null;
  let sheetView: 'main' | 'collab' | 'collab-create' | 'collab-worker' | 'collab-dispatch' | 'collab-edit' = 'collab';
  const setSheetView = vi.fn((next: typeof sheetView) => { sheetView = next; });
  const setSheetOpen = vi.fn();
  const makeSession = (id: string) => ({
    id,
    orcaRole: 'lead',
    agentKind: 'codex',
    createdAt: new Date(leadAMsgTime - 5_000).toISOString(),
    updatedAt: new Date(leadAMsgTime).toISOString(),
    userSendAt: new Date(leadAMsgTime).toISOString(),
  }) as any;

  function CollabProbe({ sid, view }: { sid: string; view: typeof sheetView }) {
    collab = useSessionOrcaCollab({
      maker,
      deviceId: 'dev-1',
      sessionId: sid,
      session: makeSession(sid),
      prefsScope: null,
      connectionEpoch: 1,
      enabled: true,
      sheetView: view === 'main' ? null : view,
      sheetOpen: true,
      setSheetView,
      setSheetOpen,
      openSession: vi.fn(),
      canUpdateWorker: true,
    });
    return null;
  }

  await act(async () => root.render(<CollabProbe sid={leadA} view="collab" />));
  const workerA = collab!.team.workers[0]!;

  act(() => {
    collab!.openDispatchWorker(workerA);
    collab!.setDispatchTask('Verify Lead context');
  });
  await act(async () => root.render(<CollabProbe sid={leadA} view="collab-dispatch" />));
  await act(async () => { await collab!.submitDispatchWorker(); });
  expect(dispatchUiAssignment).toHaveBeenCalledTimes(1);
  const firstSnapshotMs = dispatchUiAssignment.mock.calls[0]?.[3] as number;
  expect(firstSnapshotMs).toBeLessThanOrEqual(leadAMsgTime);
  expect(collab!.dispatchTask).toBe('Verify Lead context');

  await act(async () => { await collab!.submitDispatchWorker(); });
  expect(dispatchUiAssignment).toHaveBeenCalledTimes(2);
  expect(dispatchUiAssignment.mock.calls[1]?.[3]).toBe(firstSnapshotMs);
  expect(collab!.dispatchTask).toBe('');

  act(() => {
    collab!.openDispatchWorker(workerA);
    collab!.setDispatchTask('Verify Lead context');
  });
  await act(async () => root.render(<CollabProbe sid={leadA} view="collab-dispatch" />));
  await act(async () => { await collab!.submitDispatchWorker(); });
  expect(dispatchUiAssignment).toHaveBeenCalledTimes(3);
  const nextSnapshotMs = dispatchUiAssignment.mock.calls[2]?.[3] as number;
  expect(nextSnapshotMs).toBeLessThanOrEqual(leadAMsgTime);
  expect(nextSnapshotMs).not.toBe(firstSnapshotMs);

  await act(async () => root.render(null));
  await act(async () => root.render(<CollabProbe sid={leadA} view="collab" />));
  const remountedWorkerA = collab!.team.workers[0]!;
  act(() => {
    collab!.openDispatchWorker(remountedWorkerA);
    collab!.setDispatchTask('Second task after remount');
  });
  await act(async () => root.render(<CollabProbe sid={leadA} view="collab-dispatch" />));
  await act(async () => { await collab!.submitDispatchWorker(); });
  expect(dispatchUiAssignment).toHaveBeenCalledTimes(4);
  const remountSnapshotMs = dispatchUiAssignment.mock.calls[3]?.[3] as number;
  expect(remountSnapshotMs).toBeLessThanOrEqual(leadAMsgTime);
  expect(remountSnapshotMs).not.toBe(firstSnapshotMs);
  expect(remountSnapshotMs).not.toBe(nextSnapshotMs);

  act(() => {
    collab!.openEditWorker(workerA);
  });
  await act(async () => root.render(<CollabProbe sid={leadA} view="collab-edit" />));
  act(() => { collab!.updateEditDraft({ label: 'alpha-v2' }); });
  await act(async () => root.render(<CollabProbe sid={leadA} view="collab-edit" />));

  let inFlightEdit!: Promise<void>;
  act(() => { inFlightEdit = collab!.submitEditWorker(); });

  await act(async () => root.render(<CollabProbe sid={leadB} view="collab" />));
  const workerB = collab!.team.workers[0]!;
  act(() => { collab!.openEditWorker(workerB); });
  await act(async () => root.render(<CollabProbe sid={leadB} view="collab-edit" />));
  act(() => { collab!.updateEditDraft({ label: 'beta-draft' }); });
  await act(async () => root.render(<CollabProbe sid={leadB} view="collab-edit" />));
  setSheetView.mockClear();

  await act(async () => {
    resolveLeadAUpdate();
    await inFlightEdit;
  });
  expect(collab!.editDraft?.label).toBe('beta-draft');
  expect(setSheetView).not.toHaveBeenCalledWith('collab');

  dispatchUiAssignment
    .mockRejectedValueOnce(new Error('[NOT_CONNECTED] tunnel dropped'))
    .mockRejectedValueOnce(new Error('[DELIVERY_UNKNOWN] state uncertain'))
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error('[WORKER_NOT_FOUND] gone'))
    .mockResolvedValueOnce(undefined);
  act(() => {
    collab!.openDispatchWorker(workerB);
    collab!.setDispatchTask('Handle flaky link');
  });
  await act(async () => root.render(<CollabProbe sid={leadB} view="collab-dispatch" />));
  const callBase = dispatchUiAssignment.mock.calls.length;
  await act(async () => { await collab!.submitDispatchWorker(); });
  const disconnectSnap = dispatchUiAssignment.mock.calls[callBase]?.[3] as number;
  expect(collab!.error).toBeTruthy();
  await act(async () => { await collab!.submitDispatchWorker(); });
  expect(dispatchUiAssignment.mock.calls[callBase + 1]?.[3]).toBe(disconnectSnap);
  await act(async () => { await collab!.submitDispatchWorker(); });
  expect(dispatchUiAssignment.mock.calls[callBase + 2]?.[3]).toBe(disconnectSnap);

  act(() => {
    collab!.openDispatchWorker(workerB);
    collab!.setDispatchTask('Rejected then retried');
  });
  await act(async () => root.render(<CollabProbe sid={leadB} view="collab-dispatch" />));
  await act(async () => { await collab!.submitDispatchWorker(); });
  const rejectedSnap = dispatchUiAssignment.mock.calls[callBase + 3]?.[3] as number;
  expect(collab!.error).toBeTruthy();
  await act(async () => { await collab!.submitDispatchWorker(); });
  const afterRejectRetrySnap = dispatchUiAssignment.mock.calls[callBase + 4]?.[3] as number;
  expect(afterRejectRetrySnap).not.toBe(rejectedSnap);

  act(() => { collab!.openEditWorker(workerB); });
  await act(async () => root.render(<CollabProbe sid={leadB} view="collab-edit" />));
  act(() => { collab!.updateEditDraft({ customRoleMode: true, role: '' }); });
  await act(async () => root.render(<CollabProbe sid={leadB} view="collab-edit" />));
  expect(collab!.editValidation.valid).toBe(false);
  expect(collab!.editValidation.roleError).toBeNull();
  act(() => { collab!.updateEditDraft({ role: '   ' }); });
  await act(async () => root.render(<CollabProbe sid={leadB} view="collab-edit" />));
  expect(collab!.editValidation.valid).toBe(false);
  expect(collab!.editValidation.roleError).toBeTruthy();

  act(() => { collab!.updateEditDraft({ customRoleMode: false, role: 'reviewer', label: 'beta-v2' }); });
  await act(async () => root.render(<CollabProbe sid={leadB} view="collab-edit" />));
  let resolveEditInFlight!: () => void;
  updateWorker.mockImplementationOnce(() => new Promise<void>((resolve) => { resolveEditInFlight = resolve; }));
  const updateCallsBefore = updateWorker.mock.calls.length;
  let editPromise!: Promise<void>;
  act(() => { editPromise = collab!.submitEditWorker(); });
  act(() => { void collab!.submitEditWorker(); });
  await act(async () => root.render(<CollabProbe sid={leadB} view="main" />));
  setSheetView.mockClear();
  await act(async () => {
    resolveEditInFlight();
    await editPromise;
  });
  expect(updateWorker.mock.calls.length - updateCallsBefore).toBe(1);
  expect(setSheetView).not.toHaveBeenCalledWith('collab');
  expect(collab!.error).toBeNull();
});

it('skips team and collaboration settings reads for shared-task peers in useOrcaTeam', async () => {
  const listWorkers = vi.fn(async () => []);
  const getCollaborationSettings = vi.fn(async () => ({ workerSoftLimit: 2, workerHardLimit: 4 }));
  const maker = { orca: { listWorkers, getCollaborationSettings } } as unknown as MobileMakerTransport;
  const peer = sharedTaskHostPeer('shared-mobile', 'host-device');
  function SharedProbe() {
    latest = useOrcaTeam({ maker, deviceId: peer, leadSessionId: 'lead-shared' });
    return null;
  }

  await act(async () => root.render(<SharedProbe />));
  await act(async () => { await latest?.refresh(); });

  expect(listWorkers).not.toHaveBeenCalled();
  expect(getCollaborationSettings).not.toHaveBeenCalled();
  expect(pushListeners.size).toBe(0);
  expect(latest?.workers).toEqual([]);
  expect(latest?.settings).toBeNull();
});

it('cools down passive push settings denials for 5 minutes, lets explicit refresh bypass and recover, and retries transient errors', async () => {
  vi.useFakeTimers();
  try {
    const listWorkers = vi.fn(async () => [{ id: 'w-1', sessionId: 's-1', status: 'running' }]);
    const getCollaborationSettings = vi.fn()
      .mockRejectedValueOnce(new Error('[PERMISSION_DENIED] Shared task request denied'))
      .mockResolvedValueOnce({ workerSoftLimit: 3, workerHardLimit: 7 })
      .mockRejectedValueOnce(new Error('[PERMISSION_DENIED] revoked again'))
      .mockResolvedValueOnce({ workerSoftLimit: 3, workerHardLimit: 8 });
    const maker = { orca: { listWorkers, getCollaborationSettings } } as unknown as MobileMakerTransport;
    function EpochProbe({ epoch, deviceId }: { epoch: number; deviceId: string }) {
      latest = useOrcaTeam({ maker, deviceId, leadSessionId: 'lead-1', connectionEpoch: epoch });
      return null;
    }

    await act(async () => root.render(<EpochProbe epoch={1} deviceId="dev-1" />));
    expect(listWorkers).toHaveBeenCalledTimes(1);
    expect(getCollaborationSettings).toHaveBeenCalledTimes(1);

    await act(async () => {
      for (const listener of pushListeners) listener('dev-1', 'lead-1');
    });
    await act(async () => {
      for (const listener of pushListeners) listener('dev-1', 'lead-1');
    });
    expect(listWorkers).toHaveBeenCalledTimes(3);
    expect(getCollaborationSettings).toHaveBeenCalledTimes(1);

    await act(async () => { await latest!.refresh(); });
    expect(getCollaborationSettings).toHaveBeenCalledTimes(2);
    expect(latest?.settings).toMatchObject({ workerSoftLimit: 3, workerHardLimit: 7 });

    await act(async () => {
      for (const listener of pushListeners) listener('dev-1', 'lead-1');
    });
    expect(getCollaborationSettings).toHaveBeenCalledTimes(3);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
      for (const listener of pushListeners) listener('dev-1', 'lead-1');
    });
    expect(getCollaborationSettings).toHaveBeenCalledTimes(3);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      for (const listener of pushListeners) listener('dev-1', 'lead-1');
    });
    expect(getCollaborationSettings).toHaveBeenCalledTimes(4);
    expect(latest?.settings).toMatchObject({ workerSoftLimit: 3, workerHardLimit: 8 });

    const transientSettings = vi.fn()
      .mockRejectedValueOnce(new Error('[INVOKE_TIMEOUT] timed out'))
      .mockResolvedValueOnce({ workerSoftLimit: 4, workerHardLimit: 9 });
    const flakyMaker = { orca: { listWorkers, getCollaborationSettings: transientSettings } } as unknown as MobileMakerTransport;
    function FlakyProbe() {
      latest = useOrcaTeam({ maker: flakyMaker, deviceId: 'dev-flaky', leadSessionId: 'lead-flaky', connectionEpoch: 1 });
      return null;
    }
    await act(async () => root.render(<FlakyProbe />));
    expect(transientSettings).toHaveBeenCalledTimes(1);
    await act(async () => {
      for (const listener of pushListeners) listener('dev-flaky', 'lead-flaky');
    });
    expect(transientSettings).toHaveBeenCalledTimes(2);
    expect(latest?.settings).toMatchObject({ workerSoftLimit: 4, workerHardLimit: 9 });
  } finally {
    vi.useRealTimers();
  }
});

it('ignores a late settings permission denial after a newer read succeeded in useOrcaTeam', async () => {
  const listWorkers = vi.fn(async () => []);
  let rejectFirst!: (error: Error) => void;
  const firstSettings = new Promise<unknown>((_resolve, reject) => { rejectFirst = reject; });
  const getCollaborationSettings = vi.fn()
    .mockReturnValueOnce(firstSettings)
    .mockResolvedValueOnce({ workerSoftLimit: 2, workerHardLimit: 5 })
    .mockResolvedValueOnce({ workerSoftLimit: 2, workerHardLimit: 6 });
  const maker = { orca: { listWorkers, getCollaborationSettings } } as unknown as MobileMakerTransport;

  await act(async () => root.render(<Probe maker={maker} leadSessionId="lead-race" />));
  await act(async () => { await latest!.refresh(); });
  expect(latest?.settings?.workerHardLimit).toBe(5);

  await act(async () => {
    rejectFirst(new Error('[PERMISSION_DENIED] stale denial'));
    await Promise.resolve();
  });

  await act(async () => {
    for (const listener of pushListeners) listener('dev-1', 'lead-race');
  });
  expect(getCollaborationSettings).toHaveBeenCalledTimes(3);
  expect(latest?.settings?.workerHardLimit).toBe(6);
});

it('keeps a newer settings denial when an older overlapping read succeeds late in useOrcaTeam', async () => {
  const listWorkers = vi.fn(async () => []);
  let resolveFirst!: (value: unknown) => void;
  const firstSettings = new Promise<unknown>((resolve) => { resolveFirst = resolve; });
  const getCollaborationSettings = vi.fn()
    .mockReturnValueOnce(firstSettings)
    .mockRejectedValueOnce(new Error('[PERMISSION_DENIED] newer denial'))
    .mockResolvedValue({ workerSoftLimit: 2, workerHardLimit: 6 });
  const maker = { orca: { listWorkers, getCollaborationSettings } } as unknown as MobileMakerTransport;

  await act(async () => root.render(<Probe maker={maker} leadSessionId="lead-overlap" />));
  await act(async () => { await latest!.refresh(); });
  expect(getCollaborationSettings).toHaveBeenCalledTimes(2);

  await act(async () => {
    resolveFirst({ workerSoftLimit: 2, workerHardLimit: 5 });
    await Promise.resolve();
  });

  await act(async () => {
    for (const listener of pushListeners) listener('dev-1', 'lead-overlap');
  });
  expect(getCollaborationSettings).toHaveBeenCalledTimes(2);
  expect(latest?.settings).toBeNull();
});

it('resets settings denial when maker transport is replaced and ignores late denials from the old maker', async () => {
  const listWorkers = vi.fn(async () => []);
  let rejectOldMaker!: (error: Error) => void;
  const oldSettings = vi.fn()
    .mockRejectedValueOnce(new Error('[PERMISSION_DENIED] old account denied'));
  const newSettings = vi.fn()
    .mockResolvedValueOnce({ workerSoftLimit: 3, workerHardLimit: 9 })
    .mockResolvedValueOnce({ workerSoftLimit: 3, workerHardLimit: 10 });
  const oldMaker = { orca: { listWorkers, getCollaborationSettings: oldSettings } } as unknown as MobileMakerTransport;
  const newMaker = { orca: { listWorkers, getCollaborationSettings: newSettings } } as unknown as MobileMakerTransport;

  await act(async () => root.render(<Probe maker={oldMaker} leadSessionId="lead-maker-swap" />));
  expect(oldSettings).toHaveBeenCalledTimes(1);
  await act(async () => {
    for (const listener of pushListeners) listener('dev-1', 'lead-maker-swap');
  });
  expect(oldSettings).toHaveBeenCalledTimes(1);

  await act(async () => root.render(<Probe maker={newMaker} leadSessionId="lead-maker-swap" />));
  await act(async () => {
    for (const listener of pushListeners) listener('dev-1', 'lead-maker-swap');
  });
  expect(newSettings).toHaveBeenCalledTimes(1);
  expect(latest?.settings?.workerHardLimit).toBe(9);

  const oldLateSettings = vi.fn(() => new Promise<unknown>((_resolve, reject) => { rejectOldMaker = reject; }));
  const lateMaker = { orca: { listWorkers, getCollaborationSettings: oldLateSettings } } as unknown as MobileMakerTransport;
  await act(async () => root.render(<Probe maker={lateMaker} leadSessionId="lead-maker-late" />));
  await act(async () => root.render(<Probe maker={newMaker} leadSessionId="lead-maker-late" />));
  await act(async () => {
    rejectOldMaker(new Error('[PERMISSION_DENIED] stale old maker'));
    await Promise.resolve();
  });
  await act(async () => {
    for (const listener of pushListeners) listener('dev-1', 'lead-maker-late');
  });
  expect(newSettings).toHaveBeenCalledTimes(2);
  expect(latest?.settings?.workerHardLimit).toBe(10);
});
