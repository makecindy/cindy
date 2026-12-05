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
  expect(nextSnapshotMs).toBeLessThanOrEqual(leadAMsgTime);
  expect(nextSnapshotMs).not.toBe(firstSnapshotMs);

  // 模拟用户点进 Worker 后返回 Lead（SessionScreen 卸载重挂）：模块级记录与安全窗口分散确保不撞宿主机旧去重键。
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

  // 3. 派单遇断链（NOT_CONNECTED）或 DELIVERY_UNKNOWN 时保留同一 snapshotBeforeMs 供重试命中去重；
  //    明确业务拒绝（WORKER_NOT_FOUND）时清空待重试键，下次重试换新键。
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
  // 断链后重试 -> 复用同一 snapshotBeforeMs，再遇 DELIVERY_UNKNOWN 仍保留。
  await act(async () => { await collab!.submitDispatchWorker(); });
  expect(dispatchUiAssignment.mock.calls[callBase + 1]?.[3]).toBe(disconnectSnap);
  // 再次重试成功 -> 命中同一个 snapshotBeforeMs。
  await act(async () => { await collab!.submitDispatchWorker(); });
  expect(dispatchUiAssignment.mock.calls[callBase + 2]?.[3]).toBe(disconnectSnap);

  // 明确业务拒绝 -> 下次重试必须换新 snapshotBeforeMs，且切回主视图时错误提示自动清空。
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

  // 4. 编辑页点「+」切入自定义角色输入空串时不立即弹红字错误（仅禁用保存），输入纯空格时提示错误；
  //    离开子视图返回列表时自动清理报错。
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

  // 在途编辑保存期间用户已点返回到主视图，旧保存完成后不得把用户强拉回 collab。
  act(() => { collab!.updateEditDraft({ customRoleMode: false, role: 'reviewer', label: 'beta-v2' }); });
  await act(async () => root.render(<CollabProbe sid={leadB} view="collab-edit" />));
  let resolveEditInFlight!: () => void;
  updateWorker.mockImplementationOnce(() => new Promise<void>((resolve) => { resolveEditInFlight = resolve; }));
  const updateCallsBefore = updateWorker.mock.calls.length;
  let editPromise!: Promise<void>;
  act(() => { editPromise = collab!.submitEditWorker(); });
  // 同帧双点必须被 busyRef 拦住，只发一次 updateWorker。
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
