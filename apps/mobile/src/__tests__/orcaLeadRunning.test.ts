import { describe, expect, it } from 'vitest';
import { SHARED_REMOTE_CONTROL_FIXTURE } from '@cindy/maker-shared/fixtures';
import type { OrcaBoundSessionRef } from '@cindy/maker-shared/orca-team';
import {
  collectOrcaLeadsWithRunningWorkers,
  createOrcaWorkerRunningReader,
  type OrcaWorkerRunStateReader,
} from '@/session/orcaLeadRunning';
import type { RemoteSession } from '@/session/types';

function session(patch: Partial<RemoteSession> & Pick<RemoteSession, 'id'>): RemoteSession {
  return {
    userId: 'u1',
    title: patch.id,
    workingDir: null,
    workspaceKind: 'dialogue',
    model: 'claude',
    effort: 'medium',
    permissionMode: 'default',
    fastMode: false,
    status: 'active',
    agentKind: 'cc',
    userSendAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  };
}

function runningOn(...entries: Array<[deviceId: string | null, sessionId: string]>) {
  const keys = new Set(entries.map(([deviceId, sessionId]) => `${deviceId ?? ''}/${sessionId}`));
  return (worker: OrcaBoundSessionRef) => keys.has(`${worker.deviceId ?? ''}/${worker.sessionId}`);
}

describe('collectOrcaLeadsWithRunningWorkers', () => {
  const lead = session({ id: 'lead', orcaRole: 'lead', deviceLinkDeviceId: 'mac' });
  const worker = session({ id: 'w1', orcaRole: 'worker', orcaLeadSessionId: 'lead', deviceLinkDeviceId: 'mac' });
  const idleWorker = session({ id: 'w2', orcaRole: 'worker', orcaLeadSessionId: 'lead', deviceLinkDeviceId: 'mac' });

  it('lights the Lead while one of its Workers runs and turns it off when the Worker stops', () => {
    const sessions = [lead, worker, idleWorker];
    expect(collectOrcaLeadsWithRunningWorkers(sessions, runningOn(['mac', 'w1']))).toEqual(new Set(['lead']));
    expect(collectOrcaLeadsWithRunningWorkers(sessions, runningOn())).toEqual(new Set());
  });

  it('leaves archived Leads and Workers alone', () => {
    const archivedLead = { ...lead, status: 'archived' as const };
    expect(collectOrcaLeadsWithRunningWorkers([archivedLead, worker], runningOn(['mac', 'w1']))).toEqual(new Set());
    const archivedWorker = { ...worker, status: 'archived' as const };
    expect(collectOrcaLeadsWithRunningWorkers([lead, archivedWorker], runningOn(['mac', 'w1']))).toEqual(new Set());
  });

  it('does not light ordinary tasks or Leads of another team', () => {
    const plain = session({ id: 'plain', deviceLinkDeviceId: 'mac' });
    const otherLead = session({ id: 'other', orcaRole: 'lead', deviceLinkDeviceId: 'mac' });
    expect(collectOrcaLeadsWithRunningWorkers([plain, otherLead, lead, worker], runningOn(['mac', 'w1'])))
      .toEqual(new Set(['lead']));
  });

  it('reads a cross-device Worker on its own device and ignores released remote Workers', () => {
    const remoteWorker = session({
      id: 'rw',
      deviceLinkDeviceId: 'win',
      orcaRemoteLead: {
        leadDeviceId: 'mac',
        leadDeviceName: 'Mac',
        leadSessionId: 'lead',
        leadTitle: 'lead',
        workerLabel: 'Win',
      },
    });
    expect(collectOrcaLeadsWithRunningWorkers([lead, remoteWorker], runningOn(['win', 'rw'])))
      .toEqual(new Set(['lead']));
    expect(collectOrcaLeadsWithRunningWorkers([lead, remoteWorker], runningOn(['mac', 'rw']))).toEqual(new Set());
    const released = { ...remoteWorker, orcaRemoteLead: { ...remoteWorker.orcaRemoteLead!, releasedAt: 1 } };
    expect(collectOrcaLeadsWithRunningWorkers([lead, released], runningOn(['win', 'rw']))).toEqual(new Set());
  });

  it('does not borrow a same-id Lead team from another computer', () => {
    const winWorker = session({ id: 'w9', orcaRole: 'worker', orcaLeadSessionId: 'lead', deviceLinkDeviceId: 'win' });
    expect(collectOrcaLeadsWithRunningWorkers([lead, worker, winWorker], runningOn(['win', 'w9']))).toEqual(new Set());
  });

  it('links the shared mock Worker to its Lead like a real desktop session list does', () => {
    const { orcaLead, orcaWorker } = SHARED_REMOTE_CONTROL_FIXTURE.sessions;
    const sessions = [orcaLead, orcaWorker].map((fixture) => session({ ...fixture, deviceLinkDeviceId: 'mac' }));
    expect(collectOrcaLeadsWithRunningWorkers(sessions, runningOn(['mac', orcaWorker.id]))).toEqual(new Set([orcaLead.id]));
  });
});

function store(options: {
  pushHosts: string[];
  running?: Array<[deviceId: string, sessionId: string]>;
  liveRunning?: Array<[deviceId: string, sessionId: string]>;
}): OrcaWorkerRunStateReader {
  const key = (deviceId: string | undefined, sessionId: string) => `${deviceId ?? ''}/${sessionId}`;
  const running = new Set((options.running ?? []).map(([d, s]) => key(d, s)));
  const live = new Set((options.liveRunning ?? []).map(([d, s]) => key(d, s)));
  return {
    hasOrcaWorkerActivity: (deviceId) => !!deviceId && options.pushHosts.includes(deviceId),
    isSessionRunning: (sessionId, deviceId) => running.has(key(deviceId, sessionId)),
    getSessionLiveActivity: (sessionId, deviceId) => live.has(key(deviceId, sessionId)) ? { phase: 'running' } : null,
  };
}

describe('createOrcaWorkerRunningReader', () => {
  const lead = session({ id: 'lead', orcaRole: 'lead', deviceLinkDeviceId: 'mac' });
  const worker = session({ id: 'w1', orcaRole: 'worker', orcaLeadSessionId: 'lead', deviceLinkDeviceId: 'mac' });
  const noSchedule = () => false;

  it('ignores snapshot-only Worker run state from a host that does not push Worker activity', () => {
    const old = store({ pushHosts: [], running: [['mac', 'w1']], liveRunning: [['mac', 'w1']] });
    expect(collectOrcaLeadsWithRunningWorkers([lead, worker], createOrcaWorkerRunningReader(old, noSchedule)))
      .toEqual(new Set());
    expect(collectOrcaLeadsWithRunningWorkers([lead, worker], createOrcaWorkerRunningReader(old, () => true)))
      .toEqual(new Set());
  });

  it('lights the Lead from a pushing host and turns it off once the Worker stops', () => {
    const current = (running: boolean) => store({ pushHosts: ['mac'], running: running ? [['mac', 'w1']] : [] });
    expect(collectOrcaLeadsWithRunningWorkers([lead, worker], createOrcaWorkerRunningReader(current(true), noSchedule)))
      .toEqual(new Set(['lead']));
    expect(collectOrcaLeadsWithRunningWorkers([lead, worker], createOrcaWorkerRunningReader(current(false), noSchedule)))
      .toEqual(new Set());
    const live = store({ pushHosts: ['mac'], liveRunning: [['mac', 'w1']] });
    expect(collectOrcaLeadsWithRunningWorkers([lead, worker], createOrcaWorkerRunningReader(live, noSchedule)))
      .toEqual(new Set(['lead']));
  });

  it('asks the Worker computer, not the Lead computer, whether it pushes Worker activity', () => {
    const remoteWorker = session({
      id: 'rw',
      deviceLinkDeviceId: 'win',
      orcaRemoteLead: { leadDeviceId: 'mac', leadDeviceName: 'Mac', leadSessionId: 'lead', leadTitle: 'lead', workerLabel: 'Win' },
    });
    const sessions = [lead, remoteWorker];
    const winPushes = store({ pushHosts: ['win'], running: [['win', 'rw']] });
    expect(collectOrcaLeadsWithRunningWorkers(sessions, createOrcaWorkerRunningReader(winPushes, noSchedule)))
      .toEqual(new Set(['lead']));
    const onlyLeadHostPushes = store({ pushHosts: ['mac'], running: [['win', 'rw']] });
    expect(collectOrcaLeadsWithRunningWorkers(sessions, createOrcaWorkerRunningReader(onlyLeadHostPushes, noSchedule)))
      .toEqual(new Set());
  });
});
