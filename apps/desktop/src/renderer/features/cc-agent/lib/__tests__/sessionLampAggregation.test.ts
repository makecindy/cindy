import { afterEach, describe, expect, it } from 'vitest';

import {
  applyRemoteSessionActivity,
  clearRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import type { Session } from '@/lib/ccAgent.types';
import type { AttentionKind } from '@/lib/sessionAttentionStore';
import { aggregateDeviceLamps } from '../../sidebar/deviceChips';
import { aggregateSessionLamps, dotToneOf, remoteLampOf } from '../sessionLampAggregation';

const ctx = (over: {
  running?: string[];
  notifications?: string[];
  kinds?: Record<string, AttentionKind>;
  urgent?: string[];
}) => ({
  runningSessionIds: new Set(over.running ?? []),
  notifications: new Set(over.notifications ?? []),
  attentionKinds: new Map(Object.entries(over.kinds ?? {})),
  urgentSessionIds: new Set(over.urgent ?? []),
});

afterEach(() => {
  clearRemoteSessionActivity();
});

describe('dotToneOf', () => {
  it('未读集合之外不点灯,即便 attention kind 存在', () => {
    const c = ctx({ kinds: { a: 'error' } });
    expect(dotToneOf('a', c.notifications, c.attentionKinds, c.urgentSessionIds)).toBeNull();
  });

  it('urgent 会话提升为 error(定时任务失败未读兜底)', () => {
    const c = ctx({ notifications: ['a'], urgent: ['a'] });
    expect(dotToneOf('a', c.notifications, c.attentionKinds, c.urgentSessionIds)).toBe('error');
  });

  it('kind 缺失的未读回落绿 done', () => {
    const c = ctx({ notifications: ['a'] });
    expect(dotToneOf('a', c.notifications, c.attentionKinds, c.urgentSessionIds)).toBe('done');
  });
});

describe('aggregateSessionLamps', () => {
  it('reuses unchanged lamp values across projects and activity snapshots for all eight states', () => {
    const states = new Set();
    for (const running of [false, true]) {
      for (const tone of [null, 'done', 'awaiting', 'error'] as const) {
        const lampFor = (id: string) => aggregateSessionLamps([{ id }], ctx({
          running: running ? [id] : [],
          notifications: tone ? [id] : [],
          kinds: tone ? { [id]: tone } : {},
        }));
        const lamp = lampFor('a');
        expect(lamp).toEqual({ running, dotTone: tone });
        expect(lampFor('b')).toBe(lamp);
        states.add(lamp);
      }
    }
    expect(states.size).toBe(8);
  });

  it('空集合 → 无灯', () => {
    expect(aggregateSessionLamps([], ctx({}))).toEqual({ running: false, dotTone: null });
  });

  it('tone 取聚合最高档:done < awaiting < error', () => {
    const c = ctx({
      notifications: ['a', 'b', 'c'],
      kinds: { b: 'awaiting', c: 'error' },
    });
    expect(aggregateSessionLamps([{ id: 'a' }], c).dotTone).toBe('done');
    expect(aggregateSessionLamps([{ id: 'a' }, { id: 'b' }], c).dotTone).toBe('awaiting');
    expect(aggregateSessionLamps([{ id: 'a' }, { id: 'b' }, { id: 'c' }], c).dotTone).toBe('error');
  });

  it('running 与未读点相互独立,可同时成立', () => {
    const c = ctx({ running: ['r'], notifications: ['a'] });
    expect(aggregateSessionLamps([{ id: 'r' }, { id: 'a' }], c)).toEqual({ running: true, dotTone: 'done' });
  });

  it('device-link 远程镜像并入:running 与 needs-interaction 合并取最高档', () => {
    applyRemoteSessionActivity('device-1', {
      sessionId: 'remote-run',
      phase: 'running',
      compactDetail: '',
    });
    applyRemoteSessionActivity('device-1', {
      sessionId: 'remote-wait',
      phase: 'needs-interaction',
      compactDetail: '',
    });
    const agg = aggregateSessionLamps([{ id: 'remote-run', deviceLinkDeviceId: 'device-1' }, { id: 'remote-wait', deviceLinkDeviceId: 'device-1' }], ctx({}));
    expect(agg).toEqual({ running: true, dotTone: 'awaiting' });
  });

  it('远程完成未读(attention 存续期条目)记绿 done;本地 error 仍压过它', () => {
    applyRemoteSessionActivity('device-1', {
      sessionId: 'remote-done',
      phase: 'completed',
      attention: true,
      compactDetail: '',
    });
    expect(aggregateSessionLamps([{ id: 'remote-done', deviceLinkDeviceId: 'device-1' }], ctx({})).dotTone).toBe('done');
    const c = ctx({ notifications: ['local-err'], kinds: { 'local-err': 'error' } });
    expect(aggregateSessionLamps([{ id: 'remote-done', deviceLinkDeviceId: 'device-1' }, { id: 'local-err' }], c).dotTone).toBe('error');
  });
});

describe('remoteLampOf', () => {
  it('clears cached remote activity when the mirrored session is archived', () => {
    const store = remoteProjectsStore;
    const host = 'archive-host';
    const worker = {
      id: 'archive-worker',
      status: 'active',
      title: 'Worker',
      orcaRemoteLead: {
        leadDeviceId: 'lead-device',
        leadDeviceName: 'Lead device',
        leadSessionId: 'lead-session',
        leadTitle: 'Lead',
        workerLabel: 'developer',
      },
    } as Session;
    store.setDeviceSessions(host, 'Host', [worker]);
    try {
      applyRemoteSessionActivity(host, {
        sessionId: worker.id,
        phase: 'completed',
        attention: true,
        compactDetail: '',
      });
      expect(remoteLampOf(worker.id, host)?.tone).toBe('done');
      expect(aggregateDeviceLamps([
        { id: worker.id, deviceLinkDeviceId: host, orcaRemoteLead: worker.orcaRemoteLead },
      ], ctx({}))).toEqual(new Map());

      store.applyPatch(host, worker.id, { status: 'archived' });

      expect(remoteLampOf(worker.id, host)).toBeNull();
    } finally {
      store.removeDevice(host);
    }
  });

  it('keeps links for activity edits and updates the lead on reassignment, archive and disconnect', () => {
    const store = remoteProjectsStore;
    const host = 'worker-host';
    const worker = { id: 'worker', status: 'active', title: 'Worker', orcaLeadSessionId: 'lead' } as Session;
    store.setDeviceSessions(host, 'Host', [worker]);
    try {
      applyRemoteSessionActivity(host, { sessionId: worker.id, phase: 'running', compactDetail: '' });
      const links = store.getActiveWorkerLinks();
      expect(remoteLampOf('lead', host)?.running).toBe(true);
      store.applyPatch(host, worker.id, { title: 'Newest', totalTokenUsage: 88 });
      expect(store.getActiveWorkerLinks()).toBe(links);
      expect(remoteLampOf('lead', host)?.running).toBe(true);
      store.applyPatch(host, worker.id, { orcaLeadSessionId: 'new-lead' });
      expect(remoteLampOf('lead', host)).toBeNull();
      expect(remoteLampOf('new-lead', host)?.running).toBe(true);
      store.applyPatch(host, worker.id, { status: 'archived' });
      expect(remoteLampOf('new-lead', host)).toBeNull();
      store.setDeviceSessions(host, 'Host', [worker]);
      applyRemoteSessionActivity(host, { sessionId: worker.id, phase: 'running', compactDetail: '' });
      expect(remoteLampOf('lead', host)?.running).toBe(true);
      store.markDeviceDisconnected(host);
      expect(remoteLampOf('lead', host)).toBeNull();
    } finally {
      store.removeDevice(host);
    }
  });

  it('rolls remote Worker running into its visible Lead and group without crossing devices', () => {
    remoteProjectsStore.setDeviceSessions('orca-host', 'Orca host', [{
      id: 'worker', status: 'active', title: 'Worker', orcaRole: 'worker', orcaLeadSessionId: 'lead',
      workspaceKind: 'project', workingDir: '/project',
    } as Session], 'active');
    try {
      applyRemoteSessionActivity('orca-host', { sessionId: 'worker', phase: 'running', attention: false, compactDetail: '' });
      expect(remoteLampOf('lead', 'orca-host')).toEqual({ running: true, tone: null });
      expect(remoteLampOf('lead', 'other-host')).toBeNull();
      expect(aggregateSessionLamps([{ id: 'lead', deviceLinkDeviceId: 'orca-host' }], ctx({})))
        .toEqual({ running: true, dotTone: null });
      applyRemoteSessionActivity('orca-host', { sessionId: 'worker', phase: 'completed', attention: false, compactDetail: '' });
      expect(remoteLampOf('lead', 'orca-host')).toBeNull();
    } finally {
      remoteProjectsStore.removeDevice('orca-host');
    }
  });
  it('rolls running Worker activity into its Lead even when the source is absent from visible rows', () => {
    const host = 'hidden-worker-host';
    const worker = {
      id: 'hidden-worker', status: 'active', title: 'Worker', orcaRole: 'worker', orcaLeadSessionId: 'lead',
      source: 'cindy-make', workspaceKind: 'project', workingDir: '/project',
    } as Session;
    remoteProjectsStore.setDeviceSessions(host, 'Host', [worker], 'active');
    try {
      expect(remoteProjectsStore.getVisibleMergedRemoteSessions().some(row => row.id === worker.id)).toBe(false);
      expect(remoteProjectsStore.getMergedRemoteSessions().some(row => row.id === worker.id)).toBe(true);
      applyRemoteSessionActivity(host, { sessionId: worker.id, phase: 'running', compactDetail: '', attention: false });
      expect(remoteLampOf('lead', host)).toEqual({ running: true, tone: null });
      applyRemoteSessionActivity(host, { sessionId: worker.id, phase: 'completed', compactDetail: '', attention: false });
      expect(remoteLampOf('lead', host)).toBeNull();
    } finally {
      remoteProjectsStore.removeDevice(host);
    }
  });
  it('rolls running cross-device orcaRemoteLead Worker activity into its remote Lead', () => {
    const remoteLead = {
      leadDeviceId: 'lead-host',
      leadDeviceName: 'Lead Host',
      leadSessionId: 'lead-cross',
      leadTitle: 'Lead',
      workerLabel: 'developer',
    };
    const worker = {
      id: 'cross-worker',
      status: 'active',
      title: 'Cross Worker',
      orcaRemoteLead: remoteLead,
    } as Session;
    remoteProjectsStore.setDeviceSessions('exec-host', 'Exec Host', [worker], 'active');
    try {
      applyRemoteSessionActivity('exec-host', { sessionId: worker.id, phase: 'running', compactDetail: '', attention: false });
      expect(remoteLampOf('lead-cross', 'lead-host')).toEqual({ running: true, tone: null });
      expect(remoteLampOf('lead-cross', 'exec-host')).toBeNull();

      remoteProjectsStore.setDeviceSessions(
        'exec-host',
        'Exec Host',
        [{ ...worker, orcaRemoteLead: { ...remoteLead, releasedAt: Date.parse('2026-12-25T00:00:00.000Z') } }],
        'active',
      );
      expect(remoteLampOf('lead-cross', 'lead-host')).toBeNull();
    } finally {
      remoteProjectsStore.removeDevice('exec-host');
    }
  });
  it('无镜像条目 → null;error phase → error tone', () => {
    expect(remoteLampOf('nope', undefined)).toBeNull();
    applyRemoteSessionActivity('device-1', {
      sessionId: 'remote-err',
      phase: 'error',
      attention: true,
      compactDetail: '',
    });
    expect(remoteLampOf('remote-err', 'device-1')).toEqual({ running: false, tone: 'error' });
  });
});

 describe('设备隔离', () => {
  it('同名本地任务及另一设备不读取 device-1 镜像', () => {
    applyRemoteSessionActivity('device-1', { sessionId: 'same', phase: 'running' });
    expect(aggregateSessionLamps([{ id: 'same' }], ctx({})).running).toBe(false);
    expect(aggregateSessionLamps([{ id: 'same', deviceLinkDeviceId: 'device-2' }], ctx({})).running).toBe(false);
    expect(aggregateSessionLamps([{ id: 'same', deviceLinkDeviceId: 'device-1' }], ctx({})).running).toBe(true);
  });
  it('本地同名 running 不污染远程任务', () => {
    expect(aggregateSessionLamps([{ id: 'same', deviceLinkDeviceId: 'device-2' }], ctx({ running: ['same'] })).running).toBe(false);
  });
});
