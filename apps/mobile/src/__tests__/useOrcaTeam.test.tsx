// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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
  // 不用默认 5/8 冒充被控端的权威上限。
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
    // 在途期间的整表重拉(被控端还没处理归档)不得把它带回来。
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

// 依据：PR #14544 评审发现 3 处缺陷：派单传提交时刻 Date.now() 导致 Worker 读不到提交前的 Lead 上文、超时后重试重新生成时间绕过宿主机去重、切换会话后旧编辑请求回包清掉新草稿；
// 缺口：此前无真实 useSessionOrcaCollab 回归测试覆盖派单重试复用稳定 snapshotBeforeMs 与跨会话代次隔离；
// 最小失败输入：1 条 Lead 历史消息 + 1 次超时后重试的派单，以及 Lead A 保存未返回时切换到 Lead B 打开新编辑草稿；tier: unit。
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

  // 1. 派单首包超时 → snapshotBeforeMs 覆盖 Lead 历史（<= leadAMsgTime）；重试时必须复用完全相同的 snapshotBeforeMs。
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

  // 重试同一任务：复用同一 snapshotBeforeMs 命中宿主机去重。
  await act(async () => { await collab!.submitDispatchWorker(); });
  expect(dispatchUiAssignment).toHaveBeenCalledTimes(2);
  expect(dispatchUiAssignment.mock.calls[1]?.[3]).toBe(firstSnapshotMs);
  expect(collab!.dispatchTask).toBe('');

  // 成功后再次打开派发同一文案：必须分配新的不同 snapshotBeforeMs 避免被旧去重键吞掉。
  act(() => {
    collab!.openDispatchWorker(workerA);
    collab!.setDispatchTask('Verify Lead context');
  });
  await act(async () => root.render(<CollabProbe sid={leadA} view="collab-dispatch" />));
  await act(async () => { await collab!.submitDispatchWorker(); });
  expect(dispatchUiAssignment).toHaveBeenCalledTimes(3);
  const nextSnapshotMs = dispatchUiAssignment.mock.calls[2]?.[3] as number;
  expect(nextSnapshotMs).toBeLessThan(firstSnapshotMs);

  // 2. 在 Lead A 提交编辑保存尚未返回时切到 Lead B 并打开新草稿，旧保存返回不得清空 Lead B 草稿或触发跳转。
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
});
