import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';
import { resolvePluginPageListActivity } from '@cindy/maker-shared/session-list';

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { refreshRemoteDeviceSessions } from '@/features/device-link/refreshRemoteSessions';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import {
  acknowledgeRemoteSessionActivity,
  applyRemoteSessionActivity,
  clearRemoteSessionActivity,
  getRemoteSessionActivity,
  getRemoteTurnInboxPolicy,
  hasRemoteSessionActivityToReconcile,
  reconcileRemoteSessionActivityWithHostPhase,
  removeRemoteSessionActivityEntry,
  snapshotRemoteSessionActivityPushSeqs,
} from '@/features/device-link/remoteSessionActivityStore';
import {
  projectSidebarSessionActivity,
  resolveSessionRowRightStatus,
} from '@/features/cc-agent/sidebar/sidebarRightStatus';

const DEVICE = 'host-device-1';

const invoke = vi.fn();

function session(id: string): Session {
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
    agentKind: 'acp',
    extraDirs: [],
    createdAt: '2026-12-07T00:00:00.000Z',
    updatedAt: '2026-12-07T00:00:00.000Z',
  } as unknown as Session;
}

function hostActiveRow(sessionId: string, activityPhase: string, activityAttention = false) {
  return {
    sessionId,
    isTurnRunning: activityPhase === 'running',
    activityPhase,
    activityAttention,
  };
}

function remoteRowRightStatus(sessionId: string): string {
  const row = { id: sessionId, source: 'user', preview: null } as unknown as Session;
  const remoteActivity = getRemoteSessionActivity(sessionId, DEVICE);
  const activity = projectSidebarSessionActivity({
    sessionId,
    title: sessionId,
    recordStatus: 'active',
    liveActivity: resolvePluginPageListActivity(row, remoteActivity),
    attentionKind: undefined,
    isUrgentFromContext: false,
    isRunning: remoteActivity?.phase === 'running',
    hasAttentionNotification: false,
  });
  return resolveSessionRowRightStatus(activity, false);
}

beforeEach(() => {
  invoke.mockReset();
  invoke.mockImplementation((_device: string, channel: string) => {
    if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
    if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
    if (channel === 'maker:list-active') {
      return Promise.resolve({ format: 'active-sessions-v2', sessions: [hostActiveRow('remote-task', 'completed')] });
    }
    return Promise.resolve([]);
  });
  vi.stubGlobal('window', {
    electronAPI: { deviceLink: { invoke: (...args: unknown[]) => invoke(...args) } },
  });
});

afterEach(() => {
  unresponsiveDevicesStore.clearAll();
  remoteProjectsStore.clear();
  clearRemoteSessionActivity();
  vi.unstubAllGlobals();
});

describe('远程活动镜像按被控端相位对账(#16374)', () => {
  it('被控端已报 completed 时删掉镜像里残留的运行中条目，侧栏行不再转圈', async () => {
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });
    expect(remoteRowRightStatus('remote-task')).toBe('running');

    await refreshRemoteDeviceSessions(DEVICE);

    expect(getRemoteSessionActivity('remote-task', DEVICE)).toBeUndefined();
    expect(remoteRowRightStatus('remote-task')).toBe('time');
  });

  it('被控端仍报 running 时保留镜像条目', async () => {
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        return Promise.resolve({ format: 'active-sessions-v2', sessions: [hostActiveRow('remote-task', 'running')] });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });

    await refreshRemoteDeviceSessions(DEVICE);

    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('running');
    expect(remoteRowRightStatus('remote-task')).toBe('running');
  });

  it('相位读不到时保留镜像条目', async () => {
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') return Promise.reject(new Error('[DEVICE_LINK_TIMEOUT]'));
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });

    await refreshRemoteDeviceSessions(DEVICE);

    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('running');
  });

  it('老被控端回数组、没提到这条会话时保留镜像条目', async () => {
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        return Promise.resolve([hostActiveRow('other-task', 'running')]);
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });

    await refreshRemoteDeviceSessions(DEVICE);

    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('running');
  });

  it('早发起的那次相位读晚返回时不覆盖后发起的那次', async () => {
    let phaseCalls = 0;
    let resolveFirstPhase: (rows: unknown) => void = () => {};
    const firstPhase = new Promise<unknown>((resolve) => {
      resolveFirstPhase = resolve;
    });
    invoke.mockImplementation((_device: string, channel: string, args?: unknown[]) => {
      if (channel === 'local-db:sessions:list') {
        const status = args?.[1] === 'archived' ? 'archived' : 'active';
        return Promise.resolve([{ ...session('remote-task'), status }]);
      }
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        phaseCalls += 1;
        if (phaseCalls === 1) return firstPhase;
        return Promise.resolve({ format: 'active-sessions-v2', sessions: [hostActiveRow('remote-task', 'running')] });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });

    const staleFirst = refreshRemoteDeviceSessions(DEVICE, undefined, { status: 'active' });
    await vi.waitFor(() => expect(phaseCalls).toBe(1));
    await refreshRemoteDeviceSessions(DEVICE, undefined, { status: 'archived' });
    expect(phaseCalls).toBe(2);
    resolveFirstPhase({ format: 'active-sessions-v2', sessions: [hostActiveRow('remote-task', 'completed')] });
    await staleFirst;

    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('running');
    expect(remoteRowRightStatus('remote-task')).toBe('running');
  });

  it('完整快照里没有这条会话时删掉残留的运行中条目', async () => {
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        return Promise.resolve({ format: 'active-sessions-v2', sessions: [] });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });

    await refreshRemoteDeviceSessions(DEVICE);

    expect(getRemoteSessionActivity('remote-task', DEVICE)).toBeUndefined();
    expect(remoteRowRightStatus('remote-task')).toBe('time');
  });

  it('完整快照里没有这条会话时保留等待交互的条目（被控端那边没有运行时的待设置任务）', async () => {
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        return Promise.resolve({
          format: 'active-sessions-v2',
          sessions: [hostActiveRow('other-task', 'running')],
        });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'needs-interaction',
      attention: false,
      compactDetail: '',
    });

    await refreshRemoteDeviceSessions(DEVICE);

    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('needs-interaction');
    expect(remoteRowRightStatus('remote-task')).toBe('awaiting');
  });

  it('补出来的错误也按报错时刻算 4 小时过期', async () => {
    const { SESSION_ERROR_ATTENTION_TTL_MS } = await import('@cindy/maker-shared/session-activity');
    const now = Date.now();
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') {
        return Promise.resolve([session('remote-task'), session('remote-fresh')]);
      }
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        return Promise.resolve({
          format: 'active-sessions-v2',
          sessions: [
            { ...hostActiveRow('remote-task', 'error', true), activityLastActivityAtMs: now - SESSION_ERROR_ATTENTION_TTL_MS - 1000 },
            { ...hostActiveRow('remote-fresh', 'error', true), activityLastActivityAtMs: now - 1000 },
          ],
        });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, { sessionId: 'remote-task', phase: 'running', attention: false, compactDetail: '' });
    applyRemoteSessionActivity(DEVICE, { sessionId: 'remote-fresh', phase: 'running', attention: false, compactDetail: '' });

    await refreshRemoteDeviceSessions(DEVICE);

    expect(getRemoteSessionActivity('remote-task', DEVICE)).toBeUndefined();
    expect(remoteRowRightStatus('remote-task')).toBe('time');
    expect(getRemoteSessionActivity('remote-fresh', DEVICE)?.phase).toBe('error');
    expect(remoteRowRightStatus('remote-fresh')).toBe('error');
  });

  it('补出来的错误遇到被控端报的新一轮报错时按新一轮重新计时', async () => {
    const { SESSION_ERROR_ATTENTION_TTL_MS } = await import('@cindy/maker-shared/session-activity');
    const now = Date.now();
    let phaseReads = 0;
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        phaseReads += 1;
        return Promise.resolve({
          format: 'active-sessions-v2',
          sessions: [{
            ...hostActiveRow('remote-task', 'error', true),
            activityLastActivityAtMs: phaseReads === 1 ? now - SESSION_ERROR_ATTENTION_TTL_MS + 5_000 : now,
            activityStartedAtMs: phaseReads === 1 ? now - SESSION_ERROR_ATTENTION_TTL_MS - 60_000 : now,
          }],
        });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, { sessionId: 'remote-task', phase: 'running', attention: false, compactDetail: '' });

    await refreshRemoteDeviceSessions(DEVICE);
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.errorAttention?.occurredAtMs)
      .toBe(now - SESSION_ERROR_ATTENTION_TTL_MS + 5_000);

    await refreshRemoteDeviceSessions(DEVICE);

    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('error');
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.errorAttention?.occurredAtMs).toBe(now);
    expect(remoteRowRightStatus('remote-task')).toBe('error');
  });

  it('新一轮报错不能被上一轮的已读意图吞掉', async () => {
    const now = Date.now();
    let phaseReads = 0;
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        phaseReads += 1;
        return Promise.resolve({
          format: 'active-sessions-v2',
          sessions: [{
            ...hostActiveRow('remote-task', 'error', true),
            activityLastActivityAtMs: phaseReads === 1 ? now - 60_000 : now,
            activityStartedAtMs: phaseReads === 1 ? now - 90_000 : now - 1_000,
          }],
        });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, { sessionId: 'remote-task', phase: 'running', attention: false, compactDetail: '' });

    await refreshRemoteDeviceSessions(DEVICE);
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('error');

    const receipt = acknowledgeRemoteSessionActivity('remote-task', DEVICE, 'explicit');
    expect(receipt).toBeDefined();
    expect(getRemoteSessionActivity('remote-task', DEVICE)).toBeUndefined();

    await refreshRemoteDeviceSessions(DEVICE);

    const activity = getRemoteSessionActivity('remote-task', DEVICE);
    expect(activity?.phase).toBe('error');
    expect(activity?.attention).toBe(true);
    expect(remoteRowRightStatus('remote-task')).toBe('error');

    receipt?.(true);
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.attention).toBe(true);
  });

  it('新一轮完成不能被上一轮的已读意图吞掉', async () => {
    const now = Date.now();
    let phaseReads = 0;
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        phaseReads += 1;
        return Promise.resolve({
          format: 'active-sessions-v2',
          sessions: [{
            ...hostActiveRow('remote-task', 'completed', true),
            activityLastActivityAtMs: phaseReads === 1 ? now - 60_000 : now,
            activityStartedAtMs: phaseReads === 1 ? now - 90_000 : now - 1_000,
          }],
        });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, { sessionId: 'remote-task', phase: 'running', attention: false, compactDetail: '' });

    await refreshRemoteDeviceSessions(DEVICE);
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('completed');

    const receipt = acknowledgeRemoteSessionActivity('remote-task', DEVICE, 'explicit');
    expect(receipt).toBeDefined();
    expect(getRemoteSessionActivity('remote-task', DEVICE)).toBeUndefined();

    await refreshRemoteDeviceSessions(DEVICE);

    const activity = getRemoteSessionActivity('remote-task', DEVICE);
    expect(activity?.phase).toBe('completed');
    expect(activity?.attention).toBe(true);

    receipt?.(true);
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.attention).toBe(true);
  });

  it('同一轮完成被重复探测时不会把已读状态闪回未读', async () => {
    const now = Date.now();
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        return Promise.resolve({
          format: 'active-sessions-v2',
          sessions: [{
            ...hostActiveRow('remote-task', 'completed', true),
            activityLastActivityAtMs: now - 60_000,
            activityStartedAtMs: now - 90_000,
          }],
        });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, { sessionId: 'remote-task', phase: 'running', attention: false, compactDetail: '' });

    await refreshRemoteDeviceSessions(DEVICE);
    acknowledgeRemoteSessionActivity('remote-task', DEVICE, 'explicit');

    await refreshRemoteDeviceSessions(DEVICE);

    expect(getRemoteSessionActivity('remote-task', DEVICE)).toBeUndefined();
  });

  it('补出来的错误改成完成后不再带旧的报错过期', async () => {
    const { SESSION_ERROR_ATTENTION_TTL_MS } = await import('@cindy/maker-shared/session-activity');
    const now = Date.now();
    let phaseReads = 0;
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        phaseReads += 1;
        return Promise.resolve({
          format: 'active-sessions-v2',
          sessions: [{
            ...hostActiveRow('remote-task', phaseReads === 1 ? 'error' : 'completed', true),
            activityLastActivityAtMs: now - SESSION_ERROR_ATTENTION_TTL_MS + 5_000,
          }],
        });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, { sessionId: 'remote-task', phase: 'running', attention: false, compactDetail: '' });

    await refreshRemoteDeviceSessions(DEVICE);
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.errorAttention).toBeDefined();

    await refreshRemoteDeviceSessions(DEVICE);

    const activity = getRemoteSessionActivity('remote-task', DEVICE);
    expect(activity?.phase).toBe('completed');
    expect(activity?.attention).toBe(true);
    expect(activity?.errorAttention).toBeUndefined();
    expect(remoteRowRightStatus('remote-task')).toBe('done');
  });

  it('未读终态不受对账影响', async () => {
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        return Promise.resolve({
          format: 'active-sessions-v2',
          sessions: [hostActiveRow('other-task', 'running'), hostActiveRow('remote-task', 'completed', true)],
        });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'other-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'completed',
      attention: true,
      compactDetail: '',
    });

    await refreshRemoteDeviceSessions(DEVICE);

    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('completed');
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.attention).toBe(true);
  });

  it('补出来的终态已读后，真实那帧晚到时不再把未读位拉回来', async () => {
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        return Promise.resolve({
          format: 'active-sessions-v2',
          sessions: [hostActiveRow('remote-task', 'completed', true)],
        });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, { sessionId: 'remote-task', phase: 'running', attention: false, compactDetail: '' });

    await refreshRemoteDeviceSessions(DEVICE);
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.recovered).toBe(true);

    const receipt = acknowledgeRemoteSessionActivity('remote-task', DEVICE, 'explicit');
    expect(receipt).toBeDefined();
    expect(getRemoteSessionActivity('remote-task', DEVICE)).toBeUndefined();

    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'completed',
      attention: true,
      compactDetail: '',
      completionToken: 'turn-1',
    });

    expect(getRemoteSessionActivity('remote-task', DEVICE)).toBeUndefined();
    expect(hasRemoteSessionActivityToReconcile(DEVICE)).toBe(true);

    receipt?.(true);
    expect(getRemoteSessionActivity('remote-task', DEVICE)).toBeUndefined();
  });

  it('新回合的完成帧不被上一回合的已读回执吞掉', () => {
    applyRemoteSessionActivity(DEVICE, { sessionId: 'remote-task', phase: 'running', attention: false, compactDetail: '' });
    reconcileRemoteSessionActivityWithHostPhase(
      DEVICE,
      new Map([['remote-task', { phase: 'completed', attention: true, startedAtMs: 1_000 }]]),
    );
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.recovered).toBe(true);

    const receipt = acknowledgeRemoteSessionActivity('remote-task', DEVICE, 'explicit');
    expect(receipt).toBeDefined();

    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'completed',
      attention: true,
      compactDetail: '新一轮的完成',
      completionToken: 'turn-2',
      turnStartedAtMs: 2_000,
    });

    expect(getRemoteSessionActivity('remote-task', DEVICE)?.attention).toBe(true);

    receipt?.(true);
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.attention).toBe(true);
  });

  it('已读结算时保留已知的收件箱策略，安静的任务不进 Inbox', () => {
    applyRemoteSessionActivity(DEVICE, { sessionId: 'remote-task', phase: 'running', attention: false, compactDetail: '' });
    reconcileRemoteSessionActivityWithHostPhase(
      DEVICE,
      new Map([['remote-task', { phase: 'completed', attention: true }]]),
    );
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.recovered).toBe(true);

    const receipt = acknowledgeRemoteSessionActivity('remote-task', DEVICE, 'explicit');
    expect(receipt).toBeDefined();

    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'completed',
      attention: true,
      compactDetail: '',
      completionToken: 'turn-1',
      turnInboxPolicy: 'silent',
    });
    expect(getRemoteTurnInboxPolicy('remote-task', DEVICE)).toBe('silent');

    receipt?.(true);

    expect(getRemoteTurnInboxPolicy('remote-task', DEVICE)).toBe('silent');
    expect(hasRemoteSessionActivityToReconcile(DEVICE)).toBe(false);
  });

  it('补出新一轮的完成时，上一轮的收件箱策略不跟着带过去', () => {
    applyRemoteSessionActivity(DEVICE, { sessionId: 'remote-task', phase: 'running', attention: false, compactDetail: '' });
    reconcileRemoteSessionActivityWithHostPhase(
      DEVICE,
      new Map([['remote-task', { phase: 'completed', attention: true, startedAtMs: 1_000 }]]),
    );
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.recovered).toBe(true);

    const receipt = acknowledgeRemoteSessionActivity('remote-task', DEVICE, 'explicit');
    expect(receipt).toBeDefined();

    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'completed',
      attention: true,
      compactDetail: '上一轮的完成',
      completionToken: 'turn-1',
      turnInboxPolicy: 'silent',
    });
    expect(getRemoteTurnInboxPolicy('remote-task', DEVICE)).toBe('silent');

    reconcileRemoteSessionActivityWithHostPhase(
      DEVICE,
      new Map([['remote-task', { phase: 'completed', attention: true, startedAtMs: 2_000 }]]),
    );

    expect(getRemoteSessionActivity('remote-task', DEVICE)?.attention).toBe(true);
    expect(getRemoteTurnInboxPolicy('remote-task', DEVICE)).toBeUndefined();
  });

  it('被控端说已读后，待落定的已读回执不再把未读位拉回来', () => {
    applyRemoteSessionActivity(DEVICE, { sessionId: 'remote-task', phase: 'running', attention: false, compactDetail: '' });
    reconcileRemoteSessionActivityWithHostPhase(
      DEVICE,
      new Map([['remote-task', { phase: 'completed', attention: true, startedAtMs: 1_000 }]]),
    );

    const receipt = acknowledgeRemoteSessionActivity('remote-task', DEVICE, 'explicit');
    expect(receipt).toBeDefined();

    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'completed',
      attention: true,
      compactDetail: '',
      completionToken: 'turn-1',
      turnInboxPolicy: 'silent',
    });

    reconcileRemoteSessionActivityWithHostPhase(
      DEVICE,
      new Map([['remote-task', { phase: 'completed', attention: false, startedAtMs: 1_000 }]]),
    );
    expect(getRemoteTurnInboxPolicy('remote-task', DEVICE)).toBe('silent');

    receipt?.(false);

    expect(getRemoteSessionActivity('remote-task', DEVICE)).toBeUndefined();
    expect(getRemoteTurnInboxPolicy('remote-task', DEVICE)).toBe('silent');
  });

  it('补出来的错误已读后，下一轮报错那帧晚到时仍是未读，并留着重试对账', async () => {
    const now = Date.now();
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        return Promise.resolve({
          format: 'active-sessions-v2',
          sessions: [{
            ...hostActiveRow('remote-task', 'error', true),
            activityLastActivityAtMs: now - 60_000,
            activityStartedAtMs: now - 90_000,
          }],
        });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, { sessionId: 'remote-task', phase: 'running', attention: false, compactDetail: '' });

    await refreshRemoteDeviceSessions(DEVICE);
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('error');

    const receipt = acknowledgeRemoteSessionActivity('remote-task', DEVICE, 'explicit');
    expect(receipt).toBeDefined();
    expect(getRemoteSessionActivity('remote-task', DEVICE)).toBeUndefined();

    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'error',
      attention: true,
      compactDetail: '新一轮的报错',
      lastActivityAtMs: now,
    });

    const activity = getRemoteSessionActivity('remote-task', DEVICE);
    expect(activity?.phase).toBe('error');
    expect(activity?.attention).toBe(true);
    expect(activity?.errorAttention?.occurredAtMs).toBe(now);

    await refreshRemoteDeviceSessions(DEVICE);
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.attention).toBe(true);
  });

  it('探测到主机在跑时清掉旧回执，下一轮的报错帧不会被旧回执吞掉', () => {
    const now = Date.now();
    applyRemoteSessionActivity(DEVICE, { sessionId: 'remote-task', phase: 'running', attention: false, compactDetail: '' });
    reconcileRemoteSessionActivityWithHostPhase(
      DEVICE,
      new Map([['remote-task', { phase: 'error', attention: true, startedAtMs: now - 90_000, lastActivityAtMs: now - 60_000 }]]),
    );
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('error');

    const receipt = acknowledgeRemoteSessionActivity('remote-task', DEVICE, 'explicit');
    expect(receipt).toBeDefined();

    reconcileRemoteSessionActivityWithHostPhase(
      DEVICE,
      new Map([['remote-task', { phase: 'running', attention: false }]]),
    );

    reconcileRemoteSessionActivityWithHostPhase(
      DEVICE,
      new Map([['remote-task', { phase: 'error', attention: true, startedAtMs: now - 30_000, lastActivityAtMs: now - 60_000 }]]),
    );
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'error',
      attention: true,
      compactDetail: '新一轮的报错',
      lastActivityAtMs: now - 60_000,
    });

    expect(getRemoteSessionActivity('remote-task', DEVICE)?.attention).toBe(true);
  });

  it('归档刷新不用活跃列表留下的可见范围，被可见性过滤掉的会话不被删掉', async () => {
    let hidden = false;
    invoke.mockImplementation((_device: string, channel: string, args?: unknown[]) => {
      if (channel === 'local-db:sessions:list') {
        const status = args?.[1] === 'archived' ? 'archived' : 'active';
        return Promise.resolve(status === 'active' ? [session('remote-task')] : []);
      }
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        return Promise.resolve({
          format: 'active-sessions-v2',
          sessions: hidden ? [] : [hostActiveRow('remote-task', 'running')],
        });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, { sessionId: 'remote-task', phase: 'running', attention: false, compactDetail: '' });

    await refreshRemoteDeviceSessions(DEVICE, undefined, { status: 'active' });
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('running');

    hidden = true;
    await refreshRemoteDeviceSessions(DEVICE, undefined, { status: 'archived' });

    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('running');
  });

  it('新一轮完成的时间戳变了、未读位没变时也要记住新的一轮', async () => {
    const now = Date.now();
    let phaseReads = 0;
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        phaseReads += 1;
        return Promise.resolve({
          format: 'active-sessions-v2',
          sessions: [{
            ...hostActiveRow('remote-task', 'completed', true),
            activityLastActivityAtMs: phaseReads === 1 ? now - 60_000 : now,
            activityStartedAtMs: phaseReads === 1 ? now - 90_000 : now - 1_000,
          }],
        });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, { sessionId: 'remote-task', phase: 'running', attention: false, compactDetail: '' });

    await refreshRemoteDeviceSessions(DEVICE);
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.terminalTurnStartedAtMs).toBe(now - 90_000);

    await refreshRemoteDeviceSessions(DEVICE);
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.terminalTurnStartedAtMs).toBe(now - 1_000);

    const receipt = acknowledgeRemoteSessionActivity('remote-task', DEVICE, 'explicit');
    expect(receipt).toBeDefined();

    await refreshRemoteDeviceSessions(DEVICE);

    expect(getRemoteSessionActivity('remote-task', DEVICE)).toBeUndefined();
  });

  it('被控端按可见性过滤掉的会话缺席时保留它的运行中条目', async () => {
    const botTask = {
      ...session('bot-task'),
      source: 'bot',
      status: 'active',
      companion: { id: 'companion-task', role: 'routine' },
    };
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('visible-task')]);
      if (channel === 'local-db:history:query') {
        return Promise.resolve({ ok: true, sessions: [botTask], hasMore: false });
      }
      if (channel === 'local-db:sessions:get-many') return Promise.resolve([botTask]);
      if (channel === 'maker:list-active') {
        return Promise.resolve({
          format: 'active-sessions-v2',
          sessions: [hostActiveRow('visible-task', 'running')],
        });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, { sessionId: 'bot-task', phase: 'running', attention: false, compactDetail: '' });

    await refreshRemoteDeviceSessions(DEVICE);

    expect(getRemoteSessionActivity('bot-task', DEVICE)?.phase).toBe('running');
    expect(remoteRowRightStatus('bot-task')).toBe('running');
  });

  it('相位读在飞时又收到新一轮的运行中推送，旧相位不能把它清掉', async () => {
    let releasePhaseRead: ((value: unknown) => void) | undefined;
    let phaseReadStarted: (() => void) | undefined;
    const phaseReadStartedPromise = new Promise<void>((resolve) => {
      phaseReadStarted = resolve;
    });
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        phaseReadStarted?.();
        return new Promise((resolve) => {
          releasePhaseRead = resolve;
        });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });

    const refresh = refreshRemoteDeviceSessions(DEVICE);
    await phaseReadStartedPromise;
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });
    releasePhaseRead?.({
      format: 'active-sessions-v2',
      sessions: [hostActiveRow('remote-task', 'completed')],
    });
    await refresh;

    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('running');
    expect(remoteRowRightStatus('remote-task')).toBe('running');
  });

  it('被控端报未读终态时补一条未读终态，行上保留完成绿点', async () => {
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        return Promise.resolve({
          format: 'active-sessions-v2',
          sessions: [hostActiveRow('remote-task', 'completed', true)],
        });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });

    await refreshRemoteDeviceSessions(DEVICE);

    const activity = getRemoteSessionActivity('remote-task', DEVICE);
    expect(activity?.phase).toBe('completed');
    expect(activity?.attention).toBe(true);
    expect(remoteRowRightStatus('remote-task')).toBe('done');
  });

  it('补出来的未读终态在下一拍被清掉(被控端说已读)', async () => {
    let phaseReads = 0;
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        phaseReads += 1;
        return Promise.resolve({
          format: 'active-sessions-v2',
          sessions: [hostActiveRow('remote-task', 'completed', phaseReads === 1)],
        });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });

    await refreshRemoteDeviceSessions(DEVICE);
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('completed');
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.attention).toBe(true);

    await refreshRemoteDeviceSessions(DEVICE);
    expect(getRemoteSessionActivity('remote-task', DEVICE)).toBeUndefined();
  });

  it('完整快照里没有这条会话时保留补出来的未读终态', async () => {
    let phaseReads = 0;
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        phaseReads += 1;
        return Promise.resolve(phaseReads === 1
          ? { format: 'active-sessions-v2', sessions: [hostActiveRow('remote-task', 'completed', true)] }
          : { format: 'active-sessions-v2', sessions: [] });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });

    await refreshRemoteDeviceSessions(DEVICE);
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.recovered).toBe(true);

    await refreshRemoteDeviceSessions(DEVICE);
    const activity = getRemoteSessionActivity('remote-task', DEVICE);
    expect(activity?.phase).toBe('completed');
    expect(activity?.attention).toBe(true);
    expect(activity?.recovered).toBe(true);
  });

  it('相位读报访问被撤销时按 revoked 收口', async () => {
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        return Promise.reject(new Error('[DEVICE_LINK_ACCESS_REVOKED] access revoked'));
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });

    const result = await refreshRemoteDeviceSessions(DEVICE);

    expect(result).toBe('revoked');
  });

  it('被控端报了我们不认识的相位时保留镜像条目', async () => {
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        return Promise.resolve({ format: 'active-sessions-v2', sessions: [hostActiveRow('remote-task', 'streaming')] });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });

    await refreshRemoteDeviceSessions(DEVICE);

    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('running');
    expect(remoteRowRightStatus('remote-task')).toBe('running');
  });

  it('相位读在飞时收到我们不认识的相位推送，旧相位不能把运行中条目清掉', async () => {
    let releasePhaseRead: ((value: unknown) => void) | undefined;
    let phaseReadStarted: (() => void) | undefined;
    const phaseReadStartedPromise = new Promise<void>((resolve) => {
      phaseReadStarted = resolve;
    });
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        phaseReadStarted?.();
        return new Promise((resolve) => {
          releasePhaseRead = resolve;
        });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });

    const refresh = refreshRemoteDeviceSessions(DEVICE);
    await phaseReadStartedPromise;
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'streaming',
      attention: false,
      compactDetail: '',
    });
    releasePhaseRead?.({
      format: 'active-sessions-v2',
      sessions: [hostActiveRow('remote-task', 'completed')],
    });
    await refresh;

    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('running');
    expect(remoteRowRightStatus('remote-task')).toBe('running');
  });

  it('被控端又报运行中时把补出来的未读终态改回运行中', async () => {
    let phaseReads = 0;
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        phaseReads += 1;
        return Promise.resolve({
          format: 'active-sessions-v2',
          sessions: [hostActiveRow('remote-task', phaseReads === 1 ? 'completed' : 'running', phaseReads === 1)],
        });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });

    await refreshRemoteDeviceSessions(DEVICE);
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('completed');
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.recovered).toBe(true);

    await refreshRemoteDeviceSessions(DEVICE);
    const activity = getRemoteSessionActivity('remote-task', DEVICE);
    expect(activity?.phase).toBe('running');
    expect(activity?.recovered).toBeUndefined();
    expect(remoteRowRightStatus('remote-task')).toBe('running');
  });

  it('相位读在飞时又排了一轮刷新，旧相位读回来不能清掉运行中条目', async () => {
    let phaseReads = 0;
    let releaseFirstPhaseRead: ((value: unknown) => void) | undefined;
    let phaseReadStarted: (() => void) | undefined;
    const phaseReadStartedPromise = new Promise<void>((resolve) => {
      phaseReadStarted = resolve;
    });
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        phaseReads += 1;
        if (phaseReads > 1) {
          return Promise.resolve({ format: 'active-sessions-v2', sessions: [hostActiveRow('remote-task', 'running')] });
        }
        phaseReadStarted?.();
        return new Promise((resolve) => {
          releaseFirstPhaseRead = resolve;
        });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });

    const first = refreshRemoteDeviceSessions(DEVICE);
    await phaseReadStartedPromise;
    const queued = refreshRemoteDeviceSessions(DEVICE);
    releaseFirstPhaseRead?.({
      format: 'active-sessions-v2',
      sessions: [hostActiveRow('remote-task', 'completed')],
    });
    await Promise.all([first, queued]);

    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('running');
    expect(remoteRowRightStatus('remote-task')).toBe('running');
  });

  it('活动条目清掉后不再留下历史序号', () => {
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });
    expect(snapshotRemoteSessionActivityPushSeqs(DEVICE).has('remote-task')).toBe(true);

    removeRemoteSessionActivityEntry('remote-task', DEVICE);

    expect(snapshotRemoteSessionActivityPushSeqs(DEVICE).has('remote-task')).toBe(false);

    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'other-task',
      phase: 'streaming',
      attention: false,
      compactDetail: '',
    });
    expect(snapshotRemoteSessionActivityPushSeqs(DEVICE).has('other-task')).toBe(true);

    removeRemoteSessionActivityEntry('other-task', DEVICE);

    expect(snapshotRemoteSessionActivityPushSeqs(DEVICE).has('other-task')).toBe(false);
  });

  it('补出来的 completed 之后被控端报 error 时改判成 error', async () => {
    let phaseReads = 0;
    invoke.mockImplementation((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return Promise.resolve([session('remote-task')]);
      if (channel === 'local-db:history:query') return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      if (channel === 'maker:list-active') {
        phaseReads += 1;
        return Promise.resolve({
          format: 'active-sessions-v2',
          sessions: [hostActiveRow('remote-task', phaseReads === 1 ? 'completed' : 'error', true)],
        });
      }
      return Promise.resolve([]);
    });
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });

    await refreshRemoteDeviceSessions(DEVICE);
    expect(getRemoteSessionActivity('remote-task', DEVICE)?.phase).toBe('completed');

    await refreshRemoteDeviceSessions(DEVICE);
    const activity = getRemoteSessionActivity('remote-task', DEVICE);
    expect(activity?.phase).toBe('error');
    expect(activity?.attention).toBe(true);
    expect(activity?.recovered).toBe(true);
    expect(remoteRowRightStatus('remote-task')).toBe('error');
  });

  it('屏幕上已读后补出来的终态不再留着对账', () => {
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'running',
      attention: false,
      compactDetail: '',
    });
    reconcileRemoteSessionActivityWithHostPhase(
      DEVICE,
      new Map([['remote-task', { phase: 'completed', attention: true }]]),
    );
    expect(hasRemoteSessionActivityToReconcile(DEVICE)).toBe(true);

    const receipt = acknowledgeRemoteSessionActivity('remote-task', DEVICE, 'explicit');
    expect(receipt).toBeDefined();
    receipt?.(true);

    expect(getRemoteSessionActivity('remote-task', DEVICE)).toBeUndefined();
    expect(hasRemoteSessionActivityToReconcile(DEVICE)).toBe(false);
  });

  it('对账清已读时保留静音轮次的收件箱策略', () => {
    applyRemoteSessionActivity(DEVICE, {
      sessionId: 'remote-task',
      phase: 'completed',
      attention: true,
      compactDetail: '',
      turnInboxPolicy: 'silent',
    });

    reconcileRemoteSessionActivityWithHostPhase(
      DEVICE,
      new Map([['remote-task', { phase: 'completed', attention: false }]]),
    );

    expect(getRemoteSessionActivity('remote-task', DEVICE)).toBeUndefined();
    expect(getRemoteTurnInboxPolicy('remote-task', DEVICE)).toBe('silent');
  });
});
