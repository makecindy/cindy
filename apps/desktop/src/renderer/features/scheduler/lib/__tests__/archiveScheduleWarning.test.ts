/**
 * archiveScheduleWarning — 归档前的自动化提醒:只算 active 绑定,本机与远程分别取数。
 *
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';

import type { TFunction } from 'i18next';

const mocks = vi.hoisted(() => ({
  ensure: vi.fn(),
  getSnapshot: vi.fn(),
  getError: vi.fn(),
  pendingRefresh: vi.fn(),
  getSessionScheduleBindings: vi.fn(),
  getVisibleMergedRemoteSessions: vi.fn(),
  getSessionDeviceId: vi.fn(),
  getByFilter: vi.fn(),
  listRetainedWorkerProjections: vi.fn(),
  invoke: vi.fn(),
  listWorkersByLead: vi.fn(),
}));

vi.mock('../schedulesStore', () => ({
  schedulesStore: {
    ensure: mocks.ensure,
    getSnapshot: mocks.getSnapshot,
    getError: mocks.getError,
    pendingRefresh: mocks.pendingRefresh,
  },
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  remoteProjectsStore: {
    getSessionScheduleBindings: mocks.getSessionScheduleBindings,
    getVisibleMergedRemoteSessions: mocks.getVisibleMergedRemoteSessions,
    getSessionDeviceId: mocks.getSessionDeviceId,
  },
}));
vi.mock('@/lib/sessionsStore', () => ({
  sessionsStore: {
    getByFilter: mocks.getByFilter,
  },
}));
vi.mock('@/features/cc-agent/hooks/workerProjectionStore', () => ({
  listRetainedWorkerProjections: mocks.listRetainedWorkerProjections,
}));

import { setCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  ArchiveScheduleStateError,
  archiveWithBoundSchedules,
  archiveConfirmDescription,
  archiveDeleteScheduleWarning,
  archiveScheduleWarningMany,
  COLD_SCHEDULE_LOAD_WAIT_MS,
  loadActiveBoundScheduleNames,
  loadActiveBoundSchedules,
  loadConfirmedActiveBoundScheduleNames,
} from '../archiveScheduleWarning';
import { __resetBindingMemoForTest } from '../scheduleBindingIndex';

const t = ((key: string, options?: Record<string, unknown>) =>
  options ? `${key}${JSON.stringify(options)}` : key) as unknown as TFunction;

describe('loadActiveBoundScheduleNames', () => {
  beforeEach(() => {
    __resetBindingMemoForTest();
    setCurrentAuthDeviceId(null);
    mocks.ensure.mockReset();
    mocks.getSnapshot.mockReset();
    mocks.getError.mockReset().mockReturnValue(null);
    mocks.pendingRefresh.mockReset().mockReturnValue(null);
    mocks.getSessionScheduleBindings.mockReset().mockReturnValue([]);
    mocks.getVisibleMergedRemoteSessions.mockReset().mockReturnValue([]);
    mocks.getSessionDeviceId.mockReset().mockReturnValue(undefined);
    mocks.getByFilter.mockReset().mockReturnValue([]);
    mocks.listRetainedWorkerProjections.mockReset().mockReturnValue([]);
    mocks.invoke.mockReset().mockResolvedValue([]);
    mocks.listWorkersByLead.mockReset().mockResolvedValue([]);
    vi.stubGlobal('window', {
      electronAPI: {
        deviceLink: { invoke: mocks.invoke },
        localDb: { orcaWorkflows: { listWorkersByLead: mocks.listWorkersByLead } },
      },
    });
  });

  it('只返回本机任务绑定的 active 自动化', async () => {
    mocks.ensure.mockResolvedValue([
      { id: 'a', name: 'Daily', status: 'active', targetSessionId: 'task' },
      { id: 'b', name: 'Paused', status: 'paused', targetSessionId: 'task' },
      { id: 'c', name: 'Other', status: 'active', targetSessionId: 'other' },
    ]);

    const result = await loadActiveBoundScheduleNames([{ id: 'task' }, { id: 'plain' }]);

    expect([...result]).toEqual([['task', ['Daily']]]);
  });

  it('远程任务总是直取最新绑定,每台设备一次,不信任本地镜像', async () => {
    mocks.invoke.mockResolvedValue([
      { id: 'r', name: 'Remote', status: 'active', targetSessionId: 'a', cronExpr: '* * * * *' },
    ]);

    const result = await loadActiveBoundScheduleNames([
      { id: 'a', deviceLinkDeviceId: 'mac-2' },
      { id: 'b', deviceLinkDeviceId: 'mac-2' },
    ]);

    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(mocks.invoke).toHaveBeenCalledWith('mac-2', 'maker:schedule:list', [
      null,
      { sessionBindings: true },
    ]);
    expect(mocks.getSessionScheduleBindings).not.toHaveBeenCalled();
    expect(mocks.ensure).not.toHaveBeenCalled();
    expect([...result]).toEqual([['a', ['Remote']]]);
  });

  it('共享任务访客不向房主直取绑定,直接用镜像里已有的快照', async () => {
    const peer = sharedTaskHostPeer('shared-task', 'host-device');
    mocks.getSessionScheduleBindings.mockReturnValue([
      { id: 'm', name: 'Mirrored', status: 'active', targetSessionId: 'a' },
    ]);

    const result = await loadActiveBoundScheduleNames([{ id: 'a', deviceLinkDeviceId: peer }]);

    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.ensure).not.toHaveBeenCalled();
    expect(result.get('a')).toEqual(['Mirrored']);
  });

  it('远程直取失败或超时时退回镜像里已有的快照', async () => {
    vi.useFakeTimers();
    try {
      mocks.invoke.mockReturnValue(new Promise(() => {}));
      mocks.getSessionScheduleBindings.mockReturnValue([
        { id: 'm', name: 'Mirrored', status: 'active', targetSessionId: 'a' },
      ]);

      const pending = loadActiveBoundScheduleNames([{ id: 'a', deviceLinkDeviceId: 'mac-2' }]);
      await vi.advanceTimersByTimeAsync(COLD_SCHEDULE_LOAD_WAIT_MS);

      expect((await pending).get('a')).toEqual(['Mirrored']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('持续任务与普通绑定任务都会恢复原任务，均提示', async () => {
    mocks.ensure.mockResolvedValue([
      {
        id: 'p',
        name: 'Persistent',
        status: 'active',
        targetSessionId: 'task',
        persistentSession: true,
      },
      { id: 'h', name: 'Heartbeat', status: 'active', targetSessionId: 'task' },
    ]);

    const result = await loadActiveBoundScheduleNames([{ id: 'task' }]);

    expect(result.get('task')).toEqual(['Persistent', 'Heartbeat']);
  });

  it('有缓存时直接使用,不等列表请求', async () => {
    mocks.getSnapshot.mockReturnValue([
      { id: 'a', name: 'Cached', status: 'active', targetSessionId: 'task' },
    ]);
    mocks.ensure.mockReturnValue(new Promise(() => {}));

    const result = await loadActiveBoundScheduleNames([{ id: 'task' }]);

    expect(result.get('task')).toEqual(['Cached']);
    expect(mocks.ensure).not.toHaveBeenCalled();
  });

  it('刷新在途时缓存可能过期,等那次请求而不是直接用旧缓存', async () => {
    mocks.getSnapshot.mockReturnValue([]);
    mocks.pendingRefresh.mockReturnValue(
      Promise.resolve([{ id: 'n', name: 'Fresh', status: 'active', targetSessionId: 'task' }]),
    );

    const result = await loadActiveBoundScheduleNames([{ id: 'task' }]);

    expect(result.get('task')).toEqual(['Fresh']);
  });

  it('刷新迟迟不返回时超时退回已有缓存', async () => {
    vi.useFakeTimers();
    try {
      mocks.getSnapshot.mockReturnValue([
        { id: 'a', name: 'Cached', status: 'active', targetSessionId: 'task' },
      ]);
      mocks.pendingRefresh.mockReturnValue(new Promise(() => {}));

      const pending = loadActiveBoundScheduleNames([{ id: 'task' }]);
      await vi.advanceTimersByTimeAsync(COLD_SCHEDULE_LOAD_WAIT_MS);

      expect((await pending).get('task')).toEqual(['Cached']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('严格读取:上次刷新失败后留下的旧缓存不算读到', async () => {
    mocks.getSnapshot.mockReturnValue([{ id: 'a', name: 'Cached', status: 'active', targetSessionId: 'task' }]);
    mocks.getError.mockReturnValue('list failed');
    expect(await loadConfirmedActiveBoundScheduleNames([{ id: 'other' }])).toBeNull();
    expect((await loadActiveBoundScheduleNames([{ id: 'task' }])).get('task')).toEqual(['Cached']);
  });

  it('严格读取:读到了才给结果,超时、失败或只有可能过期的缓存时给 null', async () => {
    mocks.getSnapshot.mockReturnValue([{ id: 'a', name: 'Cached', status: 'active', targetSessionId: 'task' }]);
    expect((await loadConfirmedActiveBoundScheduleNames([{ id: 'task' }]))?.get('task')).toEqual(['Cached']);
    expect((await loadConfirmedActiveBoundScheduleNames([{ id: 'other' }]))?.size).toBe(0);

    vi.useFakeTimers();
    try {
      mocks.pendingRefresh.mockReturnValue(new Promise(() => {}));
      const stalled = loadConfirmedActiveBoundScheduleNames([{ id: 'task' }]);
      await vi.advanceTimersByTimeAsync(COLD_SCHEDULE_LOAD_WAIT_MS);
      expect(await stalled).toBeNull();

      mocks.pendingRefresh.mockReturnValue(null);
      mocks.invoke.mockReturnValue(new Promise(() => {}));
      mocks.getSessionScheduleBindings.mockReturnValue([]);
      const remote = loadConfirmedActiveBoundScheduleNames([{ id: 'a', deviceLinkDeviceId: 'mac-2' }]);
      await vi.advanceTimersByTimeAsync(COLD_SCHEDULE_LOAD_WAIT_MS);
      expect(await remote).toBeNull();
    } finally {
      vi.useRealTimers();
    }
    mocks.invoke.mockReset().mockRejectedValue(new Error('offline'));
    expect(await loadConfirmedActiveBoundScheduleNames([{ id: 'a', deviceLinkDeviceId: 'mac-2' }])).toBeNull();
  });

  it('本机与冷远程设备同时读取,共用一个等待窗口', async () => {
    vi.useFakeTimers();
    try {
      mocks.getSnapshot.mockReturnValue(null);
      mocks.ensure.mockReturnValue(new Promise(() => {}));
      mocks.invoke.mockReturnValue(new Promise(() => {}));

      const pending = loadActiveBoundScheduleNames([
        { id: 'local-task' },
        { id: 'remote-task', deviceLinkDeviceId: 'mac-2' },
      ]);
      await vi.advanceTimersByTimeAsync(COLD_SCHEDULE_LOAD_WAIT_MS);

      expect((await pending).size).toBe(0);
      expect(mocks.invoke).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('冷启动时最多等待一小段时间,超时按无绑定处理', async () => {
    vi.useFakeTimers();
    try {
      mocks.getSnapshot.mockReturnValue(null);
      mocks.ensure.mockReturnValue(new Promise(() => {}));

      const pending = loadActiveBoundScheduleNames([{ id: 'task' }]);
      await vi.advanceTimersByTimeAsync(COLD_SCHEDULE_LOAD_WAIT_MS);

      expect((await pending).size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('批量提示按绑定了自动化的任务数计数', async () => {
    mocks.ensure.mockResolvedValue([
      { id: 'a', name: 'A', status: 'active', targetSessionId: 't1' },
      { id: 'b', name: 'B', status: 'active', targetSessionId: 't1' },
      { id: 'c', name: 'C', status: 'active', targetSessionId: 't2' },
    ]);

    await expect(
      archiveScheduleWarningMany(t, [{ id: 't1' }, { id: 't2' }, { id: 't3' }]),
    ).resolves.toBe('ccAgent.sidebar.confirmArchive.scheduleWarningMany{"count":2}');
    mocks.ensure.mockResolvedValue([]);
    await expect(archiveScheduleWarningMany(t, [{ id: 't3' }])).resolves.toBe('');
  });

  it('Orca Lead 汇总同机与跨设备活跃 Worker 绑定的自动化，忽略已释放或非 Lead 会话', async () => {
    setCurrentAuthDeviceId('laptop');
    mocks.getByFilter.mockReturnValue([
      { id: 'lead-local', status: 'active', orcaRole: 'lead' },
      { id: 'worker-local', status: 'active', orcaRole: 'worker', orcaLeadSessionId: 'lead-local' },
      { id: 'worker-archived', status: 'archived', orcaRole: 'worker', orcaLeadSessionId: 'lead-ended' },
      { id: 'lead-ended', status: 'active', orcaRole: null },
      {
        id: 'worker-on-laptop-for-mini',
        status: 'active',
        orcaRemoteLead: { leadDeviceId: 'mac-mini', leadSessionId: 'lead-mini', workerLabel: 'w1' },
      },
    ]);
    mocks.getVisibleMergedRemoteSessions.mockReturnValue([
      { id: 'lead-mini', status: 'active', orcaRole: 'lead', deviceLinkDeviceId: 'mac-mini' },
      {
        id: 'worker-on-mini',
        status: 'active',
        orcaRole: 'worker',
        orcaLeadSessionId: 'lead-mini',
        deviceLinkDeviceId: 'mac-mini',
      },
      {
        id: 'worker-remote-for-local',
        status: 'active',
        deviceLinkDeviceId: 'mac-mini',
        orcaRemoteLead: { leadDeviceId: 'laptop', leadSessionId: 'lead-local', workerLabel: 'relay' },
      },
      {
        id: 'worker-released',
        status: 'active',
        deviceLinkDeviceId: 'mac-mini',
        orcaRemoteLead: {
          leadDeviceId: 'laptop',
          leadSessionId: 'lead-ended',
          workerLabel: 'old',
          releasedAt: 1700000000000,
        },
      },
    ]);
    mocks.getSnapshot.mockReturnValue([
      { id: 's-local-w', name: 'Local PR Watch', status: 'active', targetSessionId: 'worker-local' },
      { id: 's-laptop-remote-w', name: 'Cross Watch', status: 'active', targetSessionId: 'worker-on-laptop-for-mini' },
      { id: 's-archived-w', name: 'Archived Watch', status: 'active', targetSessionId: 'worker-archived' },
    ]);
    mocks.invoke.mockImplementation(async (_device: string, channel: string) => {
      if (channel === 'local-db:orca-workflows:list-workers-by-lead') {
        return [
          { id: 'w-hidden', sessionId: 'worker-outside-window', role: 'developer', status: 'idle' },
        ];
      }
      return [
        { id: 's-mini-w', name: 'Mini Worker PR #11923', status: 'active', targetSessionId: 'worker-on-mini', cronExpr: '*/10 * * * *' },
        { id: 's-mini-hidden', name: 'Window Outside Watch', status: 'active', targetSessionId: 'worker-outside-window', cronExpr: '*/10 * * * *' },
        { id: 's-mini-remote-w', name: 'Remote Relay Follow', status: 'active', targetSessionId: 'worker-remote-for-local', cronExpr: '*/10 * * * *' },
        { id: 's-released', name: 'Released Watch', status: 'active', targetSessionId: 'worker-released', cronExpr: '*/10 * * * *' },
      ];
    });

    const result = await loadActiveBoundScheduleNames([
      { id: 'lead-local', orcaRole: 'lead' },
      { id: 'lead-mini', deviceLinkDeviceId: 'mac-mini', orcaRole: 'lead' },
      { id: 'lead-ended' },
    ]);

    expect(result.get('lead-local')).toEqual(['Local PR Watch', 'Remote Relay Follow']);
    expect(new Set(result.get('lead-mini'))).toEqual(
      new Set(['Mini Worker PR #11923', 'Cross Watch', 'Window Outside Watch']),
    );
    expect(result.has('lead-ended')).toBe(false);
    expect(
      mocks.invoke.mock.calls.filter(([, channel]) => channel === 'maker:schedule:list'),
    ).toHaveLength(1);
  });

  it('严格读取:Orca Lead 的跨设备 Worker 或远端 Worker 列表不可达时返回 null，不静默归档', async () => {
    setCurrentAuthDeviceId('laptop');
    mocks.getByFilter.mockReturnValue([{ id: 'lead-local', status: 'active', orcaRole: 'lead' }]);
    mocks.listWorkersByLead.mockResolvedValue([
      {
        id: 'w-1',
        sessionId: 'proxy-1',
        executionDevice: { deviceId: 'mac-mini', remoteSessionId: 'remote-w-1' },
      },
    ]);
    mocks.getSnapshot.mockReturnValue([]);
    mocks.invoke.mockRejectedValue(new Error('offline'));

    await expect(
      loadConfirmedActiveBoundScheduleNames([{ id: 'lead-local', orcaRole: 'lead' }]),
    ).resolves.toBeNull();
    await expect(
      loadConfirmedActiveBoundScheduleNames([{ id: 'lead-mini', deviceLinkDeviceId: 'mac-mini', orcaRole: 'lead' }]),
    ).resolves.toBeNull();
  });
});

describe('archiveConfirmDescription', () => {
  it('无自动化、无改动时只有基础说明', () => {
    expect(archiveConfirmDescription(t, { dirtyWorktree: false, scheduleNames: [] })).toBe(
      'ccAgent.sidebar.confirmArchive.description',
    );
  });

  it('追加 worktree 警告与自动化提醒', () => {
    const text = archiveConfirmDescription(t, { dirtyWorktree: true, scheduleNames: ['Daily'] });
    expect(
      text.startsWith(
        'ccAgent.sidebar.confirmArchive.description ccAgent.sidebar.confirmArchive.dirtyWorktreeWarning ',
      ),
    ).toBe(true);
    expect(text).toContain('ccAgent.sidebar.confirmArchive.scheduleWarning{"count":1');
  });
});

describe('loadActiveBoundSchedules and archiveWithBoundSchedules', () => {
  const deleteLocal = vi.fn();
  const getLocal = vi.fn();
  const pauseLocal = vi.fn();
  const resumeLocal = vi.fn();
  const selected = { id: 'local-1', name: 'Local 1', targetSessionId: 'task', deviceId: null, deletable: true };
  const active = { ...selected, source: 'user', status: 'active', createdAt: 10, updatedAt: 10 };
  const paused = { ...active, status: 'paused', updatedAt: 20 };

  beforeEach(() => {
    __resetBindingMemoForTest();
    setCurrentAuthDeviceId(null);
    mocks.ensure.mockReset();
    mocks.getSnapshot.mockReset();
    mocks.getError.mockReset().mockReturnValue(null);
    mocks.pendingRefresh.mockReset().mockReturnValue(null);
    mocks.getSessionScheduleBindings.mockReset().mockReturnValue([]);
    mocks.getVisibleMergedRemoteSessions.mockReset().mockReturnValue([]);
    mocks.getSessionDeviceId.mockReset().mockReturnValue(undefined);
    mocks.getByFilter.mockReset().mockReturnValue([]);
    mocks.listRetainedWorkerProjections.mockReset().mockReturnValue([]);
    mocks.invoke.mockReset().mockResolvedValue([]);
    mocks.listWorkersByLead.mockReset().mockResolvedValue([]);
    deleteLocal.mockReset().mockResolvedValue(undefined);
    getLocal.mockReset().mockResolvedValueOnce(active).mockResolvedValue(paused);
    pauseLocal.mockReset().mockResolvedValue(paused);
    resumeLocal.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal('window', {
      electronAPI: {
        deviceLink: { invoke: mocks.invoke },
        localDb: { orcaWorkflows: { listWorkersByLead: mocks.listWorkersByLead } },
        maker: { schedule: { get: getLocal, pause: pauseLocal, resume: resumeLocal, delete: deleteLocal } },
      },
    });
  });

  it('区分可删除的用户自动化与不可从归档框删除的 project/bot/缺失来源自动化', async () => {
    mocks.getSnapshot.mockReturnValue([
      { id: 'u1', name: 'PR #1', status: 'active', source: 'user', targetSessionId: 'task' },
      { id: 'p1', name: 'Repo Lint', status: 'active', source: 'project', targetSessionId: 'task' },
      { id: 'b1', name: 'Bot Check', status: 'active', source: 'bot', targetSessionId: 'task' },
      { id: 'x1', name: 'Unknown Local', status: 'active', targetSessionId: 'task' },
    ]);

    const result = await loadActiveBoundSchedules([{ id: 'task' }]);

    expect(result.get('task')).toEqual([
      { id: 'u1', name: 'PR #1', deviceId: null, targetSessionId: 'task', deletable: true },
      { id: 'p1', name: 'Repo Lint', deviceId: null, targetSessionId: 'task', deletable: false },
      { id: 'b1', name: 'Bot Check', deviceId: null, targetSessionId: 'task', deletable: false },
      { id: 'x1', name: 'Unknown Local', deviceId: null, targetSessionId: 'task', deletable: false },
    ]);
  });

  it('远程自动化保留 source 区分 user/project，且旧端未提供 source 时默认禁止删除', async () => {
    mocks.invoke.mockResolvedValueOnce([
      { id: 'ru', name: 'Remote PR', status: 'active', source: 'user', targetSessionId: 'r-task', cronExpr: '* * * * *' },
      { id: 'rp', name: 'Remote Repo', status: 'active', source: 'project', targetSessionId: 'r-task', cronExpr: '* * * * *' },
      { id: 'rl', name: 'Legacy Remote', status: 'active', targetSessionId: 'r-task', cronExpr: '* * * * *' },
    ]);

    const fresh = await loadActiveBoundSchedules([{ id: 'r-task', deviceLinkDeviceId: 'mac-2' }]);
    expect(fresh.get('r-task')).toEqual([
      { id: 'ru', name: 'Remote PR', deviceId: 'mac-2', targetSessionId: 'r-task', deletable: true },
      { id: 'rp', name: 'Remote Repo', deviceId: 'mac-2', targetSessionId: 'r-task', deletable: false },
      { id: 'rl', name: 'Legacy Remote', deviceId: 'mac-2', targetSessionId: 'r-task', deletable: false },
    ]);

    mocks.invoke.mockRejectedValueOnce(new Error('offline'));
    mocks.getSessionScheduleBindings.mockReturnValueOnce([
      { id: 'mu', name: 'Mirrored User', status: 'active', source: 'user', targetSessionId: 'r-task', cronExpr: '* * * * *', manual: false },
      { id: 'mp', name: 'Mirrored Project', status: 'active', source: 'project', targetSessionId: 'r-task', cronExpr: '* * * * *', manual: false },
      { id: 'ml', name: 'Mirrored Legacy', status: 'active', targetSessionId: 'r-task', cronExpr: '* * * * *', manual: false },
    ]);

    const mirrored = await loadActiveBoundSchedules([{ id: 'r-task', deviceLinkDeviceId: 'mac-2' }]);
    expect(mirrored.get('r-task')).toEqual([
      { id: 'mu', name: 'Mirrored User', deviceId: 'mac-2', targetSessionId: 'r-task', deletable: true },
      { id: 'mp', name: 'Mirrored Project', deviceId: 'mac-2', targetSessionId: 'r-task', deletable: false },
      { id: 'ml', name: 'Mirrored Legacy', deviceId: 'mac-2', targetSessionId: 'r-task', deletable: false },
    ]);
  });

  it('按本机/远程归属删除勾选自动化，跳过 project 项，幂等忽略已不存在，并汇总失败项', async () => {
    const remote = { ...selected, id: 'remote-1', deviceId: 'mac-2', targetSessionId: 'worker' };
    const missing = { ...selected, id: 'local-gone' };
    const remoteFail = { ...remote, id: 'remote-fail' };
    getLocal.mockResolvedValueOnce({ ...active, ...missing })
      .mockResolvedValueOnce(paused).mockResolvedValueOnce({ ...paused, ...missing });
    pauseLocal.mockResolvedValueOnce(paused).mockResolvedValueOnce({ ...paused, ...missing });
    deleteLocal.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Schedule not found: local-gone'));
    const remotePaused = new Set<string>();
    mocks.invoke.mockImplementation(async (_deviceId: string, channel: string, [id]: [string]) => {
      if (channel === 'maker:schedule:pause') remotePaused.add(id);
      if (channel === 'maker:schedule:delete' && id === remoteFail.id) throw new Error('device offline');
      return { ...(remotePaused.has(id) ? paused : active), ...remote, id };
    });
    const outcome = await archiveWithBoundSchedules([
      selected, selected, missing,
      { id: 'proj-1', name: 'Repo Config', deviceId: null, deletable: false },
      remote, remoteFail,
    ], getDataOwnerGeneration(), async () => 'archived');

    expect(pauseLocal).toHaveBeenCalledTimes(2);
    expect(deleteLocal).toHaveBeenCalledTimes(2);
    expect(deleteLocal).toHaveBeenNthCalledWith(1, 'local-1');
    expect(deleteLocal).toHaveBeenNthCalledWith(2, 'local-gone');
    expect(mocks.invoke.mock.calls.filter(([, channel]) => channel === 'maker:schedule:delete')).toEqual([
      ['mac-2', 'maker:schedule:delete', ['remote-1']],
      ['mac-2', 'maker:schedule:delete', ['remote-fail']],
    ]);
    expect(outcome).toEqual({ value: 'archived', failed: [remoteFail] });
    expect(resumeLocal).not.toHaveBeenCalled();
  });

  it('另一台设备无法暂停时，不写归档，按原先暂停的版本恢复已暂停项', async () => {
    const write = vi.fn();
    mocks.invoke.mockResolvedValueOnce(active).mockRejectedValueOnce(new Error('offline'));
    await expect(archiveWithBoundSchedules(
      [selected, { ...selected, deviceId: 'mac-2' }], getDataOwnerGeneration(), write,
    )).rejects.toBeInstanceOf(ArchiveScheduleStateError);
    expect(write).not.toHaveBeenCalled();
    expect(resumeLocal).toHaveBeenCalledWith(selected.id, paused);
    expect(deleteLocal).not.toHaveBeenCalled();
  });

  it.each([{ status: 'paused' }, { targetSessionId: 'another' }, { source: 'project' }])(
    '确认期间自动化已改变时不暂停或删除 %o', async change => {
      getLocal.mockReset().mockResolvedValue({ ...active, ...change });
      const write = vi.fn();
      await expect(archiveWithBoundSchedules([selected], getDataOwnerGeneration(), write))
        .rejects.toBeInstanceOf(ArchiveScheduleStateError);
      expect(write).not.toHaveBeenCalled();
      expect(pauseLocal).not.toHaveBeenCalled();
      expect(deleteLocal).not.toHaveBeenCalled();
    },
  );

  it.each([{ status: 'active' }, { updatedAt: 21 }, { targetSessionId: 'another' }])(
    '归档写入期间用户已改动的自动化不再删除 %o', async change => {
      getLocal.mockResolvedValueOnce({ ...paused, ...change });
      const outcome = await archiveWithBoundSchedules([selected], getDataOwnerGeneration(), async () => 'ok');
      expect(outcome).toEqual({ value: 'ok', failed: [selected] });
      expect(deleteLocal).not.toHaveBeenCalled();
      expect(resumeLocal).not.toHaveBeenCalled();
    },
  );

  it('账号切换后不在新账号下执行暂停、归档或删除', async () => {
    const write = vi.fn();
    getLocal.mockReset().mockImplementationOnce(async () => {
      setDataOwnerGeneration(null);
      return active;
    });
    await expect(archiveWithBoundSchedules([selected], getDataOwnerGeneration(), write))
      .rejects.toBeInstanceOf(ArchiveScheduleStateError);
    expect(pauseLocal).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(deleteLocal).not.toHaveBeenCalled();
  });

  it('归档失败后受保护的恢复失败时，不再强行恢复', async () => {
    resumeLocal.mockRejectedValueOnce(new Error('Schedule changed'));
    await expect(archiveWithBoundSchedules([selected], getDataOwnerGeneration(), async () => {
      throw new Error('archive failed');
    })).rejects.toBeInstanceOf(ArchiveScheduleStateError);
    expect(resumeLocal).toHaveBeenCalledExactlyOnceWith(selected.id, paused);
    expect(deleteLocal).not.toHaveBeenCalled();
  });

  it('archiveDeleteScheduleWarning 在空列表返回空串，非空时格式化自动化名称', () => {
    expect(archiveDeleteScheduleWarning(t, [])).toBe('');
    expect(archiveDeleteScheduleWarning(t, ['PR #13076'])).toContain(
      'ccAgent.sidebar.confirmArchive.deleteScheduleWarning{"count":1',
    );
  });
});
