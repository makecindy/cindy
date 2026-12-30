import { afterEach, describe, expect, it, vi } from 'vitest';

import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import type { Session } from '@/lib/ccAgent.types';
import { countAppAttention } from '../appAttentionCount';
import type { SessionStatusInfo } from '@/lib/makerChatStore';
import type { WorkersSnapshot } from '../../hooks/workerProjectionStore';
import { taskInboxSection, taskInboxSignalsFromRank } from '@cindy/maker-shared/live-task-priority';
import { sessionNaturalPriorityRank } from '../mainListModel';
import { sidebarPriorityContext } from '../sidebarPriorityContext';

const projection = vi.hoisted(() => ({
  version: 0,
  retained: [] as Array<readonly [string, WorkersSnapshot]>,
  cached: new Map<string, WorkersSnapshot>(),
  listeners: new Set<() => void>(),
}));

const chat = vi.hoisted(() => ({
  statuses: new Map<string, SessionStatusInfo>(),
  listeners: new Set<() => void>(),
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    getRunningSnapshot: () => chat.statuses,
    subscribeAll: (listener: () => void) => {
      chat.listeners.add(listener);
      return () => chat.listeners.delete(listener);
    },
  },
}));
function setPending(sessionId: string, pending: Partial<SessionStatusInfo>) {
  chat.statuses = new Map(chat.statuses).set(sessionId, {
    isRunning: true,
    hasError: false,
    hasPendingAskUser: false,
    hasPendingPermission: false,
    hasPendingPlanReview: false,
    hasPendingPluginSetup: false,
    ...pending,
  });
  for (const listener of chat.listeners) listener();
}

vi.mock('@/lib/makerTransport', () => ({
  isRemoteSessionSticky: (sessionId: string) => sessionId === 'remote-lead',
}));

vi.mock('../../hooks/workerProjectionStore', () => ({
  getAllWorkerProjectionVersion: () => projection.version,
  listRetainedWorkerProjections: () => projection.retained,
  getWorkerProjectionSnapshot: (leadId: string) => projection.cached.get(leadId) ?? { workers: [] },
  subscribeAllWorkerProjections: (listener: () => void) => {
    projection.listeners.add(listener);
    return () => projection.listeners.delete(listener);
  },
}));

import {
  addSessionAttention,
  clearSessionAttentionMany,
  getSessionAttentionKinds,
  type AttentionKind,
} from '@/lib/sessionAttentionStore';
import {
  projectSidebarSessionActivity,
  resolveSidebarRightStatus,
} from '../../sidebar/sidebarRightStatus';
import {
  deriveOrcaLeadWorkerAttention,
  findOrcaLeadSessionIdForWorker,
  formatOrcaWorkerNotificationTitle,
  getOrcaLeadWorkerAttention,
  getRemoteOrcaQuestionLeadRows,
  listOrcaLeadWorkerSignals,
  pendingOrcaWorkerQuestion,
  getSessionAttentionKindsWithOrcaLeads,
  mergeOrcaLeadAttentionKind,
  subscribeOrcaLeadWorkerAttention,
  mergeOrcaLeadAttentionKinds,
  mergeOrcaLeadNotifications,
  shouldNotifyOrcaWorkerEvent,
} from '../orcaLeadWorkerAttention';

function snapshot(...workerSessionIds: string[]): WorkersSnapshot {
  return {
    workers: workerSessionIds.map((sessionId) => ({
      workerId: `id-${sessionId}`,
      sessionId,
      role: 'developer',
      agent: 'claude-code',
      model: 'm',
      effort: null,
      label: null,
      status: 'running',
      focused: false,
      idleSince: null,
    })),
    softLimit: 5,
    hardLimit: 8,
    workerStatus: 'applied',
    requestId: 1,
    updatedAt: 0,
  };
}

function setProjections(entries: Array<readonly [string, WorkersSnapshot]>): void {
  projection.retained = entries;
  for (const [leadId, current] of entries) projection.cached.set(leadId, current);
  projection.version += 1;
  for (const listener of projection.listeners) listener();
}

function kinds(entries: Array<[string, AttentionKind]>): Map<string, AttentionKind> {
  return new Map(entries);
}

afterEach(() => {
  clearSessionAttentionMany([...getSessionAttentionKinds().keys()], { intent: 'explicit' });
  setProjections([]);
  projection.cached.clear();
  chat.statuses = new Map();
});

describe('deriveOrcaLeadWorkerAttention', () => {
  it('汇总 Worker 的出错 / 等待确认,出错优先', () => {
    const result = deriveOrcaLeadWorkerAttention(
      [
        ['lead-a', ['w1', 'w2']],
        ['lead-b', ['w3']],
      ],
      kinds([
        ['w1', 'awaiting'],
        ['w2', 'error'],
        ['w3', 'awaiting'],
      ]),
    );
    expect(result).toEqual(
      new Map([
        ['lead-a', 'error'],
        ['lead-b', 'awaiting'],
      ]),
    );
  });

  it('Worker 的完成不汇总;没有 Worker attention 时不出条目', () => {
    expect(
      deriveOrcaLeadWorkerAttention([['lead', ['w1', 'w2']]], kinds([['w1', 'done']])).size,
    ).toBe(0);
    expect(deriveOrcaLeadWorkerAttention([['lead', []]], kinds([['lead', 'error']])).size).toBe(0);
  });
});

it('selects the unanswered Worker and keeps a Lead question in its own pane', () => {
  setProjections([['lead', snapshot('first', 'second')]]);
  setPending('second', { hasPendingAskUser: true });
  expect(pendingOrcaWorkerQuestion('lead')).toEqual({ workerSessionId: 'second', chatSessionId: 'second' });
  setPending('lead', { hasPendingAskUser: true });
  expect(pendingOrcaWorkerQuestion('lead')).toBeUndefined();
  setPending('lead', {});
  setPending('second', {});
  expect(pendingOrcaWorkerQuestion('lead')).toBeUndefined();
});

it('lights and opens a remote Worker from list patches without an Island activity or an open chat', () => {
  const device = 'question-host';
  remoteProjectsStore.setDeviceSessions(device, 'Mac', [
    { id: 'remote-lead', orcaRole: 'lead' },
    { id: 'child', orcaRole: 'worker', orcaLeadSessionId: 'remote-lead' },
  ] as Session[]);
  try {
    remoteProjectsStore.applyPatch(device, 'child', { orcaHasPendingQuestion: true });
    expect(getOrcaLeadWorkerAttention().get('remote-lead')).toBe('awaiting');
    expect(pendingOrcaWorkerQuestion('remote-lead')).toEqual({ workerSessionId: 'child', chatSessionId: 'child' });
    remoteProjectsStore.applyPatch(device, 'child', { orcaHasPendingQuestion: false });
    expect(getOrcaLeadWorkerAttention().has('remote-lead')).toBe(false);
    expect(pendingOrcaWorkerQuestion('remote-lead')).toBeUndefined();
  } finally {
    remoteProjectsStore.removeDevice(device);
  }
});

describe('listOrcaLeadWorkerSignals', () => {
  it('lists each waiting worker of a remote lead and ignores the same lead on another device', () => {
    for (const device of ['owner', 'other']) {
      remoteProjectsStore.setDeviceSessions(device, device, [
        { id: 'remote-lead', status: 'active', orcaRole: 'lead' },
        { id: 'a', status: 'active', orcaRole: 'worker', orcaLeadSessionId: 'remote-lead' },
        { id: 'b', status: 'active', orcaRole: 'worker', orcaLeadSessionId: 'remote-lead' },
      ] as Session[]);
    }
    try {
      remoteProjectsStore.applyPatch('owner', 'a', { orcaHasPendingQuestion: true });
      expect(listOrcaLeadWorkerSignals('remote-lead', 'owner')).toEqual(['a:question']);
      remoteProjectsStore.applyPatch('owner', 'b', { orcaHasPendingQuestion: true });
      expect(listOrcaLeadWorkerSignals('remote-lead', 'owner').sort()).toEqual(['a:question', 'b:question']);
      remoteProjectsStore.applyPatch('owner', 'a', { orcaHasPendingQuestion: false });
      expect(listOrcaLeadWorkerSignals('remote-lead', 'owner')).toEqual(['b:question']);
      expect(listOrcaLeadWorkerSignals('remote-lead', 'other')).toEqual([]);
    } finally {
      remoteProjectsStore.removeDevice('owner');
      remoteProjectsStore.removeDevice('other');
    }
  });

  it('lists local requests, local failures and questions from workers running on another device', () => {
    const workers = snapshot('failed', 'asking', 'proxy');
    workers.workers[2].executionDevice = {
      deviceId: 'host', remoteSessionId: 'actual', deviceName: 'Host', reachable: true, workingDir: null,
    };
    setPending('asking', { hasPendingAskUser: true, pendingRequestKeys: ['ask:1', 'ask:2'] });
    setPending('actual', { hasPendingAskUser: true, pendingRequestKeys: ['ask:3'] });
    addSessionAttention('failed', 'error');
    expect(listOrcaLeadWorkerSignals('lead')).toEqual([]);
    setProjections([['lead', workers]]);
    expect(listOrcaLeadWorkerSignals('lead')).toEqual([
      'failed:error', 'asking:ask:1', 'asking:ask:2', 'proxy:question',
    ]);
  });

  it('keeps listing an unresolved failure while no view holds the worker list', () => {
    addSessionAttention('failed', 'error');
    setProjections([['lead', snapshot('failed')]]);
    setProjections([]);
    expect(getOrcaLeadWorkerAttention().has('lead')).toBe(false);
    expect(listOrcaLeadWorkerSignals('lead')).toEqual(['failed:error']);
    clearSessionAttentionMany(['failed'], { intent: 'explicit' });
    expect(listOrcaLeadWorkerSignals('lead')).toEqual([]);
  });
});

describe('mergeOrcaLeadAttentionKind', () => {
  it('出错 > 等待确认 > Lead 自身', () => {
    expect(mergeOrcaLeadAttentionKind(undefined, 'awaiting')).toBe('awaiting');
    expect(mergeOrcaLeadAttentionKind('done', 'awaiting')).toBe('awaiting');
    expect(mergeOrcaLeadAttentionKind('done', 'error')).toBe('error');
    expect(mergeOrcaLeadAttentionKind('awaiting', 'error')).toBe('error');
    expect(mergeOrcaLeadAttentionKind('error', 'awaiting')).toBe('error');
    expect(mergeOrcaLeadAttentionKind('done', undefined)).toBe('done');
    expect(mergeOrcaLeadAttentionKind(undefined, undefined)).toBeUndefined();
  });

  it('Lead 运行中 + Worker 等待确认:侧栏 Lead 行显示蓝点而不是转圈', () => {
    const workerKind = deriveOrcaLeadWorkerAttention(
      [['lead', ['worker']]],
      kinds([['worker', 'awaiting']]),
    ).get('lead');
    const activity = projectSidebarSessionActivity({
      sessionId: 'lead',
      liveActivity: { phase: 'running', currentTurnActive: true },
      attentionKind: mergeOrcaLeadAttentionKind(undefined, workerKind),
      isUrgentFromContext: false,
      isRunning: true,
      hasAttentionNotification: workerKind !== undefined,
    });
    expect(resolveSidebarRightStatus(activity)).toBe('awaiting');
  });

  it('Lead 运行中 + Worker 出错:红点盖过运行中', () => {
    const activity = projectSidebarSessionActivity({
      sessionId: 'lead',
      liveActivity: { phase: 'running', currentTurnActive: true },
      attentionKind: mergeOrcaLeadAttentionKind(undefined, 'error'),
      isUrgentFromContext: false,
      isRunning: true,
      hasAttentionNotification: true,
    });
    expect(resolveSidebarRightStatus(activity)).toBe('error');
  });
});

describe('整表合并', () => {
  it('没有 Worker 汇总时原样返回入参引用', () => {
    const attention = kinds([['a', 'done']]);
    const notifications = new Set(['a']);
    expect(mergeOrcaLeadAttentionKinds(attention, new Map())).toBe(attention);
    expect(mergeOrcaLeadNotifications(notifications, new Map())).toBe(notifications);
    expect(
      mergeOrcaLeadAttentionKinds(kinds([['lead', 'error']]), new Map([['lead', 'awaiting']])).get(
        'lead',
      ),
    ).toBe('error');
  });

  it('并入 Lead 的 kind 与未读,不改动入参', () => {
    const attention = kinds([['lead', 'done']]);
    const merged = mergeOrcaLeadAttentionKinds(attention, new Map([['lead', 'awaiting']]));
    expect(merged.get('lead')).toBe('awaiting');
    expect(attention.get('lead')).toBe('done');
    const notifications = new Set<string>();
    expect([...mergeOrcaLeadNotifications(notifications, new Map([['lead', 'error']]))]).toEqual([
      'lead',
    ]);
    expect(notifications.size).toBe(0);
  });
});

describe('模块级派生快照', () => {
  it('已有 pending 的 Worker 后加载投影，处理确认后仍通知 Lead 清除提醒', () => {
    const observed: Array<string | undefined> = [];
    const unsubscribe = subscribeOrcaLeadWorkerAttention(() => {
      observed.push(getOrcaLeadWorkerAttention().get('lead'));
    });
    try {
      setPending('worker', { hasPendingAskUser: true });
      expect(getSessionAttentionKinds().size).toBe(0);
      setProjections([['lead', snapshot('worker')]]);
      expect(observed).toEqual(['awaiting']);

      setPending('worker', {});
      expect(observed).toEqual(['awaiting', undefined]);
    } finally {
      unsubscribe();
    }
  });

  it.each([
    'hasPendingAskUser',
    'hasPendingPermission',
    'hasPendingPlanReview',
    'hasPendingPluginSetup',
    'hasPendingInputHandoff',
  ] as const)(
    '%s 在任务 awaiting 被动清除后仍汇总，确认处理完才消失，且不写回任务提醒',
    (field) => {
      setProjections([['lead', snapshot('worker')]]);
      const listener = vi.fn();
      const unsubscribe = subscribeOrcaLeadWorkerAttention(listener);
      try {
        const dockCount = () => countAppAttention({
          sessions: [{ id: 'lead', status: 'active' } as Session],
          attentionKinds: getSessionAttentionKinds(), runningSessionIds: new Set(),
          localActivities: new Map(), localSchedules: new Map(),
          orcaLeadWorkerAttention: getOrcaLeadWorkerAttention(),
        });
        setPending('worker', { [field]: true });
        expect(dockCount()).toBe(1);
        expect(getOrcaLeadWorkerAttention().get('lead')).toBe('awaiting');
        expect(getSessionAttentionKindsWithOrcaLeads().get('lead')).toBe('awaiting');
        addSessionAttention('worker', 'awaiting');
        clearSessionAttentionMany(['worker']);
        expect(getSessionAttentionKinds().has('worker')).toBe(false);
        expect(getOrcaLeadWorkerAttention().get('lead')).toBe('awaiting');
        expect(listener).toHaveBeenCalledTimes(1);
        expect(dockCount()).toBe(1);
        addSessionAttention('worker', 'error');
        expect(getOrcaLeadWorkerAttention().get('lead')).toBe('error');
        clearSessionAttentionMany(['worker'], { intent: 'explicit' });
        expect(getOrcaLeadWorkerAttention().get('lead')).toBe('awaiting');
        setPending('worker', {});
        expect(getOrcaLeadWorkerAttention().size).toBe(0);
        expect(dockCount()).toBe(0);
        expect(getSessionAttentionKinds().size).toBe(0);
      } finally {
        unsubscribe();
      }
    },
  );

  it('普通任务、运行设备与远程 Lead 的 pending 不汇总；大量输出不通知 Lead 消费方', () => {
    const remote = snapshot('device-worker');
    remote.workers[0].executionDevice = {
      deviceId: 'host',
      remoteSessionId: 'remote',
      deviceName: 'Host',
      reachable: true,
      workingDir: null,
    };
    setProjections([
      ['lead', snapshot('worker')],
      ['device-lead', remote],
      ['remote-lead', snapshot('remote-worker')],
    ]);
    const listener = vi.fn();
    const unsubscribe = subscribeOrcaLeadWorkerAttention(listener);
    try {
      for (const id of ['ordinary', 'device-worker', 'remote-worker'])
        setPending(id, { hasPendingAskUser: true });
      expect(getOrcaLeadWorkerAttention().size).toBe(0);
      expect(listener).not.toHaveBeenCalled();
      setPending('worker', { hasPendingAskUser: true });
      const before = getOrcaLeadWorkerAttention();
      listener.mockClear();
      for (let i = 0; i < 100; i++)
        setPending('worker', { hasPendingAskUser: true, isRunning: i % 2 === 0 });
      expect(listener).not.toHaveBeenCalled();
      expect(getOrcaLeadWorkerAttention()).toBe(before);
      addSessionAttention('ordinary', 'awaiting');
      clearSessionAttentionMany(['ordinary']);
      expect(getSessionAttentionKindsWithOrcaLeads().has('ordinary')).toBe(false);
    } finally {
      unsubscribe();
    }
  });

  it('跟随 Worker 自己的 attention 出现与消失,且不写回 attention store', () => {
    setProjections([['lead', snapshot('worker')]]);
    expect(getOrcaLeadWorkerAttention().size).toBe(0);

    addSessionAttention('worker', 'awaiting');
    expect(getOrcaLeadWorkerAttention().get('lead')).toBe('awaiting');
    expect(getSessionAttentionKindsWithOrcaLeads().get('lead')).toBe('awaiting');
    expect(getSessionAttentionKinds().has('lead')).toBe(false);

    addSessionAttention('worker', 'error');
    expect(getOrcaLeadWorkerAttention().get('lead')).toBe('error');

    clearSessionAttentionMany(['worker'], { intent: 'explicit' });
    expect(getOrcaLeadWorkerAttention().has('lead')).toBe(false);
  });

  it('内容不变时复用同一引用;无汇总时合并表就是原表', () => {
    setProjections([['lead', snapshot('worker')]]);
    addSessionAttention('worker', 'error');
    const first = getOrcaLeadWorkerAttention();
    addSessionAttention('other', 'done');
    expect(getOrcaLeadWorkerAttention()).toBe(first);

    clearSessionAttentionMany(['worker'], { intent: 'explicit' });
    expect(getSessionAttentionKindsWithOrcaLeads()).toBe(getSessionAttentionKinds());
  });

  it('Worker 离开投影(归档 / 协同结束)后不再汇总;远程 Lead 不在范围内', () => {
    addSessionAttention('worker', 'error');
    addSessionAttention('remote-worker', 'error');
    setProjections([
      ['lead', snapshot('worker')],
      ['remote-lead', snapshot('remote-worker')],
    ]);
    expect([...getOrcaLeadWorkerAttention().keys()]).toEqual(['lead']);

    setProjections([['lead', snapshot()]]);
    expect(getOrcaLeadWorkerAttention().size).toBe(0);
  });

  it('逐行订阅只在 Lead 汇总内容变化时被唤醒', () => {
    setProjections([['lead', snapshot('worker')]]);
    const listener = vi.fn();
    const unsubscribe = subscribeOrcaLeadWorkerAttention(listener);
    addSessionAttention('other', 'error');
    setProjections([['lead', snapshot('worker', 'worker-2')]]);
    expect(listener).not.toHaveBeenCalled();

    addSessionAttention('worker', 'awaiting');
    expect(listener).toHaveBeenCalledTimes(1);
    addSessionAttention('worker-2', 'awaiting');
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('按投影反查 Worker 所属 Lead', () => {
    setProjections([['lead', snapshot('w1', 'w2')]]);
    expect(findOrcaLeadSessionIdForWorker('w2')).toBe('lead');
    expect(findOrcaLeadSessionIdForWorker('unknown')).toBeNull();
  });
});

describe('Worker 通知', () => {
  it('只放行本机 Worker 的出错与需要确认,完成不单独通知', () => {
    expect(shouldNotifyOrcaWorkerEvent('done', {})).toBe(false);
    expect(shouldNotifyOrcaWorkerEvent('error', {})).toBe(true);
    expect(shouldNotifyOrcaWorkerEvent('needs-reply', {})).toBe(true);
    expect(shouldNotifyOrcaWorkerEvent('error', { deviceLinkDeviceId: 'host' })).toBe(false);
  });

  it('标题为「Lead 标题 · Worker 标题」,找不到 Lead 时退回 Worker 标题', () => {
    expect(formatOrcaWorkerNotificationTitle('Worker · developer', '重构登录')).toBe(
      '重构登录 · Worker · developer',
    );
    expect(formatOrcaWorkerNotificationTitle('Worker · developer', null)).toBe(
      'Worker · developer',
    );
  });
});

it('tracks actual chat questions and their settle events while retaining the proxy selection', () => {
  const workers = { ...snapshot('proxy'), leadDeviceId: 'owner' };
  const lead = { id: 'remote-lead', title: 'Lead', status: 'active', orcaRole: 'lead' } as Session;
  for (const device of ['owner', 'other']) remoteProjectsStore.setDeviceSessions(device, device, [lead]);
  const rows = remoteProjectsStore.getVisibleMergedRemoteSessions().filter(row => row.id === lead.id);
  const sectionsByDevice = () => {
    const priority = sidebarPriorityContext({
      runningSessionIds: new Set(), attentionSessionIds: new Set([lead.id]),
      remoteWaitingRows: getRemoteOrcaQuestionLeadRows(),
    }, rows, () => 'running');
    return Object.fromEntries(rows.map(row => {
      const rank = sessionNaturalPriorityRank(row, priority);
      return [row.deviceLinkDeviceId!, taskInboxSection(row, taskInboxSignalsFromRank(rank, rank), 0)];
    }));
  };
  workers.workers[0].executionDevice = { deviceId: 'here', deviceName: 'Here', remoteSessionId: 'actual', reachable: true, workingDir: null };
  setProjections([['remote-lead', workers]]);
  const listener = vi.fn();
  const off = subscribeOrcaLeadWorkerAttention(listener);
  try {
    setPending('actual', { hasPendingAskUser: true });
    expect(listener).toHaveBeenCalled();
    expect(getOrcaLeadWorkerAttention().get('remote-lead')).toBe('awaiting');
    expect(pendingOrcaWorkerQuestion('remote-lead')).toEqual({ workerSessionId: 'proxy', chatSessionId: 'actual' });
    expect(sectionsByDevice()).toEqual({ owner: 'inbox', other: 'working' });
    listener.mockClear();
    setPending('actual', {});
    expect(listener).toHaveBeenCalled();
    expect(getOrcaLeadWorkerAttention().has('remote-lead')).toBe(false);
    expect(pendingOrcaWorkerQuestion('remote-lead')).toBeUndefined();
    expect(sectionsByDevice()).toEqual({ owner: 'working', other: 'working' });
  } finally {
    off();
    remoteProjectsStore.removeDevice('owner');
    remoteProjectsStore.removeDevice('other');
  }
});
