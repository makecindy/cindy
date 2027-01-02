import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  devices: [{ deviceId: 'mini', deviceName: 'Mini' }], revision: 0, reads: 0,
  projections: [] as unknown[], sessions: [] as unknown[],
  remote: [] as unknown[], self: null as string | null, phases: new Map<string, string>(), running: new Map<string, unknown>(), pending: new Map<string, unknown>(), attention: new Map<string, string>(),
}));
vi.mock('@/features/cc-agent/hooks/workerProjectionStore', () => ({
  listRetainedWorkerProjections: () => mocks.projections, subscribeAllWorkerProjections: () => () => {},
}));
vi.mock('@/features/cc-agent/lib/orcaWorkerTaskAttention', () => ({
  resolveOrcaWorkerTaskAttention: (kind?: string, status?: { hasPendingPermission?: boolean }) =>
    kind === 'awaiting' || status?.hasPendingPermission ? 'awaiting' : undefined,
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  remoteProjectsStore: {
    getDeviceList: () => mocks.devices, getVisibleMergedRemoteSessions: () => mocks.remote, subscribe: () => () => {},
  },
}));
vi.mock('@/features/device-link/remoteSessionActivityStore', () => ({
  getRemoteSessionActivity: (id: string, device: string) => ({ phase: mocks.phases.get(`${device}:${id}`) }),
  getRemoteSessionActivityRevision: () => mocks.revision,
  subscribeRemoteSessionActivity: () => () => {},
}));
vi.mock('@/lib/authDeviceIdStore', () => ({
  getCurrentAuthDeviceId: () => mocks.self, subscribeCurrentAuthDeviceId: () => () => {},
}));
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: { getRunningSnapshot: () => mocks.running, subscribeAll: () => () => {}, peekPendingInteractions: (id: string) => mocks.pending.get(id) ?? null } }));
vi.mock('@/lib/sessionAttentionStore', () => ({ getSessionAttentionKinds: () => mocks.attention, subscribeSessionAttention: () => () => {} }));
vi.mock('@/lib/sessionsStore', () => ({ sessionsStore: { getByFilter: () => mocks.sessions, subscribe: () => () => {} } }));

import { listAttentionWorkers } from '../companionWorkerWaits';

beforeEach(() => {
  mocks.projections = [];
  mocks.sessions = [];
  mocks.remote = [];
  mocks.self = null;
  mocks.phases.clear();
  mocks.revision += 1;
  mocks.running = new Map();
  mocks.pending.clear();
  mocks.attention = new Map();
});

it('lists every waiting worker of a lead, permissions included', () => {
  mocks.projections = [['lead', { workers: [{ sessionId: 'a' }, { sessionId: 'b' }, { sessionId: 'idle' }] }]];
  mocks.attention.set('a', 'awaiting');
  mocks.running.set('b', { hasPendingPermission: true });
  expect(listAttentionWorkers().map((item) => item.contentSessionId)).toEqual(['a', 'b']);
});

it('lists a worker whose only request is a file access confirmation', () => {
  mocks.projections = [['lead', { workers: [{ sessionId: 'a' }, { sessionId: 'idle' }] }]];
  mocks.pending.set('a', { pendingGhostGrantConfirm: { requestId: 'grant' } });
  mocks.pending.set('idle', {});
  expect(listAttentionWorkers().map((item) => item.contentSessionId)).toEqual(['a']);
  mocks.pending.clear();
  expect(listAttentionWorkers()).toEqual([]);
});

it('follows that confirmation for a worker known only from the task list', () => {
  mocks.sessions = [{ id: 'lone', orcaRole: 'worker', status: 'active', orcaLeadSessionId: 'lead' }];
  expect(listAttentionWorkers()).toEqual([]);
  mocks.pending.set('lone', { pendingGhostGrantConfirm: { requestId: 'grant' } });
  expect(listAttentionWorkers().map((item) => item.contentSessionId)).toEqual(['lone']);
  mocks.pending.clear();
  expect(listAttentionWorkers()).toEqual([]);
});

it('separates the proxy on the lead computer from the session on the worker computer', () => {
  mocks.projections = [['lead', {
    leadDeviceId: 'mini',
    workers: [
      { sessionId: 'proxy', executionDevice: { deviceId: 'pc', remoteSessionId: 'far', deviceName: 'PC' } },
      { sessionId: 'near' },
    ],
  }]];
  mocks.phases.set('pc:far', 'needs-interaction').set('mini:near', 'needs-interaction');
  expect(listAttentionWorkers()).toEqual([
    expect.objectContaining({ workerSessionId: 'proxy', contentSessionId: 'far', deviceId: 'pc', deviceName: 'PC', leadDeviceId: 'mini' }),
    expect.objectContaining({ workerSessionId: 'near', contentSessionId: 'near', deviceId: 'mini', deviceName: 'Mini', leadDeviceId: 'mini' }),
  ]);
});

it('uses the session list for leads whose workers are not loaded, without repeating known ones', () => {
  const listed = (id: string) => ({ id, status: 'active', orcaRole: 'worker', orcaLeadSessionId: 'lead', orcaHasPendingQuestion: true });
  mocks.projections = [['lead', { workers: [{ sessionId: 'known' }] }]];
  mocks.attention.set('known', 'awaiting');
  mocks.sessions = [listed('known'), listed('unloaded')];
  expect(listAttentionWorkers().map((item) => item.workerSessionId)).toEqual(['known', 'unloaded']);
});

it('treats an ssh or unknown host as uncertain even after the worker is loaded', () => {
  const row = (id: string, extra: object = {}) => ({ id, status: 'active', orcaRole: 'worker', orcaLeadSessionId: 'lead', ...extra });
  mocks.projections = [['lead', { workers: [{ sessionId: 'here' }, { sessionId: 'ssh' }] }], ['unlisted', { workers: [{ sessionId: 'unknown' }] }]];
  for (const id of ['here', 'ssh', 'unknown']) mocks.attention.set(id, 'awaiting');
  mocks.sessions = [row('here'), row('ssh', { remoteHostId: 'server' })];
  expect(listAttentionWorkers().map((item) => [item.workerSessionId, item.hostUncertain]))
    .toEqual([['here', false], ['ssh', true], ['unknown', true]]);
});

it('finds a worker that a lead on another computer sent back to this one', () => {
  mocks.self = 'air';
  mocks.projections = [['lead', {
    leadDeviceId: 'mini',
    workers: [{ sessionId: 'proxy', executionDevice: { deviceId: 'air', remoteSessionId: 'here', deviceName: 'Air' } }],
  }]];
  mocks.attention.set('here', 'awaiting');
  expect(listAttentionWorkers()).toEqual([
    expect.objectContaining({ workerSessionId: 'proxy', contentSessionId: 'here', deviceId: null, leadDeviceId: 'mini' }),
  ]);
});

it('keeps a question flagged only by the session list once the worker is loaded', () => {
  mocks.sessions = [{ id: 'w', status: 'active', orcaRole: 'worker', orcaLeadSessionId: 'lead', orcaHasPendingQuestion: true }];
  expect(listAttentionWorkers()).toHaveLength(1);
  mocks.projections = [['lead', { workers: [{ sessionId: 'w' }] }]];
  expect(listAttentionWorkers()).toHaveLength(1);
});

it('lists a failed worker until it runs again, and a waiting one as waiting', () => {
  mocks.projections = [['lead', { leadDeviceId: null, workers: [{ sessionId: 'a' }, { sessionId: 'b' }] }],
    ['far', { leadDeviceId: 'mini', workers: [{ sessionId: 'c' }] }]];
  mocks.attention.set('a', 'error').set('b', 'awaiting');
  mocks.phases.set('mini:c', 'error');
  const seen = () => listAttentionWorkers().map((item) => [item.workerSessionId, item.failed]);
  expect(seen()).toEqual([['a', true], ['b', false], ['c', true]]);
  mocks.running = new Map([['a', { isRunning: true }]]);
  mocks.phases.set('mini:c', 'running');
  mocks.revision += 1;
  expect(seen()).toEqual([['b', false]]);
});

it('scans the task list once while nothing it depends on changed, and again after any of it did', () => {
  const worker = { get id() { mocks.reads += 1; return 'far'; }, status: 'active', orcaRole: 'worker', orcaLeadSessionId: 'lead', deviceLinkDeviceId: 'mini' };
  mocks.remote = [worker];
  expect(listAttentionWorkers()).toEqual([]);
  mocks.reads = 0;
  expect(listAttentionWorkers()).toEqual([]);
  expect(mocks.reads).toBe(0);
  mocks.phases.set('mini:far', 'needs-interaction');
  mocks.revision += 1;
  expect(listAttentionWorkers().map((item) => item.failed)).toEqual([false]);
  mocks.phases.clear();
  mocks.revision += 1;
  expect(listAttentionWorkers()).toEqual([]);
  mocks.projections = [['lead', { workers: [{ sessionId: 'near' }] }]];
  mocks.attention = new Map([['near', 'awaiting']]);
  expect(listAttentionWorkers().map((item) => item.workerSessionId)).toEqual(['near']);
  mocks.projections = [];
  expect(listAttentionWorkers()).toEqual([]);
});
