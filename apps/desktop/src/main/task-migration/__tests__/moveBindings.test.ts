import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  schedules: [] as Array<Record<string, unknown>>,
  pauseSchedule: vi.fn(),
  restoreSchedule: vi.fn(),
  deleteSchedule: vi.fn(),
  goals: new Map<string, Record<string, unknown>>(),
  pauseGoal: vi.fn(),
  importGoal: vi.fn(),
  resumeGoal: vi.fn(),
  shared: new Set<string>(),
  closeShare: vi.fn(),
  im: new Map<string, { id: string }>(),
  detach: vi.fn(),
  botRoutes: new Set<string>(),
  warn: vi.fn(),
  sendText: vi.fn(),
}));
vi.mock('../../maker-ipc/schedule', () => ({
  scheduleHostAccess: {
    list: async () => [...h.schedules],
    restoreMoved: h.restoreSchedule,
    delete: h.deleteSchedule,
  },
  pauseScheduleClearingUnread: h.pauseSchedule,
}));
vi.mock('../../goal-host', () => ({
  getGoalController: () => ({
    getStatus: async (id: string) => h.goals.get(id) ?? null,
    pauseGoal: h.pauseGoal,
    importMovedGoal: h.importGoal,
    resumeGoal: h.resumeGoal,
  }),
}));
vi.mock('../../localDb/client/current', () => ({
  getDbClient: () => ({
    query: async (_sql: string, [id]: string[]) => (h.shared.has(id) ? [{ id: `share-${id}` }] : []),
    queryOne: async () => ({ agentKind: 'codex' }),
  }),
}));
vi.mock('../../im/binding', () => ({
  bindingStore: { findByTarget: (id: string) => h.im.get(id) ?? null },
  executeDetach: h.detach,
}));
vi.mock('../../im/shared/orchestrator', () => ({
  getImOrchestrator: (channel: string) =>
    channel === 'telegram' ? { adapter: { im: { sendText: h.sendText } } } : undefined,
}));
vi.mock('../../im/shared/taskMoveNotice', () => ({
  taskMoveImNotice: (id: string) => `moved:${id}`,
}));
vi.mock('../../hook-control/taskCards', () => ({
  hasOfficialBoundTask: (id: string) => h.botRoutes.has(id),
}));
vi.mock('../../device-link/sharedTaskRuntime', () => ({ closeSharedTaskForTask: h.closeShare }));
vi.mock('../../device-link', () => ({ getSelfDeviceId: () => 'target-device' }));
vi.mock('../../logger', () => ({ createLogger: () => ({ warn: h.warn }) }));
import {
  listTaskMoveBindings,
  packTaskMoveBindings,
  restoreTaskMoveBindings,
  resumeMovedGoals,
  settleTaskMoveBindings,
} from '../moveBindings';
import { readTaskMoveBindings } from '../moveBindingsBundle';

const schedule = (fields: Record<string, unknown>) => ({
  prompt: 'check in',
  kind: 'cron',
  cronExpr: '0 9 * * *',
  timezone: 'UTC',
  recurring: true,
  manual: false,
  agentKind: 'claude-code',
  workspaceKind: 'project',
  useWorktree: false,
  notify: { desktop: true, feishu: false },
  status: 'active',
  ...fields,
});
const goal = {
  status: 'active',
  objective: 'Ship it',
  budgetTokens: null,
  maxTurns: 20,
  noProgressLimit: 3,
  turnsUsed: 4,
  tokensUsed: 1200,
  startedAt: 1000,
};

beforeEach(() => {
  vi.clearAllMocks();
  h.pauseSchedule.mockReset();
  h.schedules = [
    schedule({ id: 's1', name: 'Nightly', targetSessionId: 'lead' }),
    schedule({ id: 's2', name: 'Paused', targetSessionId: 'lead', status: 'paused' }),
    schedule({ id: 's3', name: 'Teammate', targetSessionId: 'worker', source: 'bot' }),
    schedule({ id: 's4', name: 'Elsewhere', targetSessionId: 'other' }),
    schedule({
      id: 's5',
      name: 'Hook',
      targetSessionId: 'lead',
      webhookTrigger: { endpointId: 'ep-1', source: { preset: 'custom' } },
    }),
    schedule({
      id: 's6',
      name: 'PR events',
      targetSessionId: 'worker',
      webhookTrigger: { endpointId: 'ep-2', source: { preset: 'github-app' }, events: ['pull_request'] },
    }),
    schedule({ id: 's7', name: 'Script', targetSessionId: 'lead', executionMode: 'script' }),
  ];
  h.goals = new Map([
    ['lead', goal],
    ['worker', { ...goal, status: 'complete' }],
  ]);
  h.shared = new Set(['lead']);
  h.im = new Map([['worker', { id: 'im-1', channel: 'telegram', userId: 'u1', scopeKey: 't1' } as never]]);
  h.botRoutes = new Set(['worker']);
  h.detach.mockResolvedValue({ wasAttached: true, targetSessionId: 'worker' });
  h.sendText.mockResolvedValue(undefined);
  h.restoreSchedule.mockImplementation(async (input: Record<string, unknown>, move: { id: string; paused: boolean }) => {
    const existing = h.schedules.find(({ id }) => id === move.id);
    if (existing) return existing;
    if (input.name === 'Broken') throw new Error('invalid cron');
    const created = { ...input, id: move.id, status: move.paused ? 'paused' : 'active' };
    h.schedules.push(created);
    return created;
  });
  h.importGoal.mockResolvedValue(true);
});

it('lists what acts on the moving tasks: what goes along, and what stays and why', async () => {
  expect(await listTaskMoveBindings(['lead', 'worker'])).toEqual([
    { kind: 'schedule', name: 'Nightly', moves: true },
    { kind: 'schedule', name: 'Paused', moves: true },
    { kind: 'schedule', name: 'Teammate', reason: 'teammate' },
    { kind: 'schedule', name: 'Hook', reason: 'webhook' },
    { kind: 'schedule', name: 'PR events', moves: true },
    { kind: 'schedule', name: 'Script', reason: 'script' },
    { kind: 'goal', moves: true },
    { kind: 'share' },
    { kind: 'im' },
    { kind: 'bot-route' },
  ]);
});

it('carries only pending automatic one-shot times from the source to the target', async () => {
  const pendingFireAt = 1_800_000_000_000;
  h.schedules = [
    schedule({ id: 'once', name: 'Once', targetSessionId: 'lead', recurring: false, nextFireAt: pendingFireAt }),
    schedule({ id: 'paused', name: 'Paused', targetSessionId: 'lead', recurring: false, status: 'paused', nextFireAt: pendingFireAt }),
    schedule({ id: 'manual', name: 'Manual', targetSessionId: 'lead', recurring: false, manual: true, nextFireAt: pendingFireAt }),
    schedule({ id: 'recurring', name: 'Recurring', targetSessionId: 'lead', nextFireAt: pendingFireAt }),
    schedule({ id: 'expired', name: 'Expired', targetSessionId: 'lead', status: 'expired', recurring: false }),
  ];
  const bundle = await packTaskMoveBindings(['lead']);
  expect(bundle.schedules.map((entry) => [entry.id, entry.pendingFireAt])).toEqual([
    ['once', pendingFireAt], ['paused', undefined], ['manual', undefined], ['recurring', undefined],
  ]);
  expect(readTaskMoveBindings(bundle, new Set(['lead']))).toBe(bundle);
  expect(() => readTaskMoveBindings({ ...bundle, schedules: [{ ...bundle.schedules[0], pendingFireAt: 'soon' }] },
    new Set(['lead']))).toThrow('MIGRATION_INVALID_MANIFEST');
  await restoreTaskMoveBindings(bundle, new Map([['lead', { sessionId: 'new-task', folders: { from: '/source', to: '/target' } }]]));
  expect(h.restoreSchedule).toHaveBeenNthCalledWith(1, expect.objectContaining({ targetSessionId: 'new-task' }),
    expect.objectContaining({ paused: false, pendingFireAt }));
});

it('packs the automations and goals that go along, without this computer\'s Webhook address', async () => {
  const bundle = await packTaskMoveBindings(['lead', 'worker']);
  expect(bundle.schedules.map((entry) => [entry.id, entry.sessionId, entry.paused])).toEqual([
    ['s1', 'lead', false],
    ['s2', 'lead', true],
    ['s6', 'worker', false],
  ]);
  const pr = bundle.schedules[2].input;
  expect(pr.webhookTrigger).toEqual({ source: { preset: 'github-app' }, events: ['pull_request'] });
  expect(pr).not.toHaveProperty('targetSessionId');
  expect(bundle.goals).toEqual([{ sessionId: 'lead', ...goal }]);
  // The target reads it back only for the moved tasks.
  expect(readTaskMoveBindings(bundle, new Set(['lead', 'worker']))).toBe(bundle);
  expect(() => readTaskMoveBindings(bundle, new Set(['lead']))).toThrow('MIGRATION_INVALID_MANIFEST');
});

it('uses the live goal pause reason for packing without exporting that reason', async () => {
  h.goals.set('lead', {
    ...goal,
    sessionId: 'lead',
    status: 'paused',
    lastReason: 'paused: stopped by user',
  });
  const bundle = await packTaskMoveBindings(['lead'], (current) =>
    current.lastReason === 'paused: stopped by user' ? 'active' : current.status,
  );
  expect(bundle.goals).toEqual([{ sessionId: 'lead', ...goal }]);
});

it('sets them up again for the tasks on the new computer, mapped to its folders and itself', async () => {
  const members = new Map([
    ['lead', { sessionId: 'lead-new', folders: { from: '/src/proj', to: '/dst/proj' } }],
    ['worker', { sessionId: 'worker-new', folders: { from: '/src/worker', to: '/dst/worker' } }],
  ]);
  const restored = await restoreTaskMoveBindings(
    {
      schedules: [
        {
          id: 's1',
          sessionId: 'lead',
          paused: false,
          input: {
            ...schedule({ name: 'Nightly' }),
            workingDir: '/src/proj/sub',
            inheritedProjectDir: '/elsewhere',
            modelAgentDeviceId: 'target-device',
          } as never,
        },
        { id: 's2', sessionId: 'lead', paused: true, input: schedule({ name: 'Paused' }) as never },
        { id: 's9', sessionId: 'worker', paused: false, input: schedule({ name: 'Broken' }) as never },
        { id: 's10', sessionId: 'worker', paused: false, input: schedule({ name: 'Worker check',
          workingDir: '/src/worker/sub', inheritedProjectDir: '/src/worker',
        }) as never },
      ],
      goals: [{ sessionId: 'lead', ...goal } as never],
    },
    members,
  );
  const first = h.restoreSchedule.mock.calls[0][0];
  expect(first).toMatchObject({
    name: 'Nightly',
    targetSessionId: 'lead-new',
    workingDir: '/dst/proj/sub',
    modelAgentDeviceId: '',
  });
  expect(first).not.toHaveProperty('inheritedProjectDir');
  expect(first).not.toHaveProperty('status');
  expect(h.restoreSchedule).toHaveBeenCalledWith(expect.objectContaining({
    targetSessionId: 'worker-new', workingDir: '/dst/worker/sub', inheritedProjectDir: '/dst/worker',
  }), expect.anything());
  expect(h.pauseSchedule).not.toHaveBeenCalled();
  expect(h.importGoal).toHaveBeenCalledWith(
    expect.objectContaining({
      sessionId: 'lead-new',
      objective: 'Ship it',
      status: 'paused',
      turnsUsed: 4,
      agentKind: 'codex',
    }),
  );
  expect(restored).toEqual({ schedules: ['s1', 's2', 's10'], goals: ['lead'] });
});

it('restores each source automation separately even when its visible settings match', async () => {
  const members = new Map([['lead', { sessionId: 'lead-new', folders: { from: '/src/proj', to: '/dst/proj' } }]]);
  const input = schedule({ name: 'Nightly' }) as never;
  const bundle = {
    schedules: ['s1', 's2'].map((id) => ({ id, sessionId: 'lead', paused: false, input })),
    goals: [],
  };
  h.schedules = [schedule({ id: 'unrelated', name: 'Nightly', targetSessionId: 'lead-new' })];

  expect(await restoreTaskMoveBindings(bundle, members)).toEqual({
    schedules: ['s1', 's2'],
    goals: [],
  });
  expect(h.schedules).toHaveLength(3);
  expect(new Set(h.schedules.map(({ id }) => id)).size).toBe(3);
  const beforeRetry = [...h.schedules];

  expect(await restoreTaskMoveBindings(bundle, members)).toEqual({
    schedules: ['s1', 's2'],
    goals: [],
  });
  expect(h.schedules).toEqual(beforeRetry);
});

it('keeps hooks and explicit group delivery intact on the source rather than restoring a partial definition', async () => {
  const hook = { ...schedule({ name: 'Pre-run check', targetSessionId: 'lead' }), id: 'hook',
    preRunHook: { command: 'node /src/proj/check.mjs --quiet' },
  };
  const delivery = { ...schedule({ name: 'Group report', targetSessionId: 'lead' }), id: 'delivery',
    groupDelivery: { groupId: 'group-1', sender: 'user' },
  };
  h.schedules = [schedule({ id: 'plain', name: 'Nightly', targetSessionId: 'lead' }), hook, delivery];
  h.goals.clear();
  expect(await listTaskMoveBindings(['lead'])).toEqual([
    { kind: 'schedule', name: 'Nightly', moves: true },
    { kind: 'schedule', name: 'Pre-run check', reason: 'script' },
    { kind: 'schedule', name: 'Group report', reason: 'failed' },
    { kind: 'share' },
  ]);
  const bundle = await packTaskMoveBindings(['lead']);
  expect(bundle.schedules.map(({ id }) => id)).toEqual(['plain']);
  const previousBundle = { ...bundle, schedules: [
    ...bundle.schedules,
    ...[hook, delivery].map((input) => ({ id: input.id, sessionId: 'lead', paused: false, input: input as never })),
  ] };
  const members = new Map([['lead', { sessionId: 'lead-new', folders: { from: '/src/proj', to: '/dst/proj 2' } }]]);
  expect(await restoreTaskMoveBindings(previousBundle, members)).toEqual({ schedules: ['plain'], goals: [] });
  expect(h.restoreSchedule).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'Nightly' }), expect.anything());
  const settled = await settleTaskMoveBindings(['lead'], { schedules: ['plain', 'hook', 'delivery'], goals: [] });
  expect(h.deleteSchedule).toHaveBeenCalledExactlyOnceWith('plain');
  expect(h.pauseSchedule.mock.calls).toEqual([['hook'], ['delivery']]);
  expect(settled.paused).toEqual(expect.arrayContaining([
    { kind: 'schedule', name: 'Pre-run check', reason: 'script' },
    { kind: 'schedule', name: 'Group report', reason: 'failed' },
  ]));
});

it('keeps a moved automation paused if restoring it succeeds but the reply is lost', async () => {
  const members = new Map([['lead', { sessionId: 'lead-new', folders: { from: '/src/proj', to: '/dst/proj' } }]]);
  const bundle = {
    schedules: [
      { id: 's2', sessionId: 'lead', paused: true, input: schedule({ name: 'Paused' }) as never },
    ],
    goals: [],
  };
  h.schedules = [];
  const restoreSchedule = h.restoreSchedule.getMockImplementation()!;
  h.restoreSchedule.mockImplementationOnce(async (...args) => {
    await restoreSchedule(...args);
    throw new Error('reply lost');
  });

  expect(await restoreTaskMoveBindings(bundle, members)).toEqual({ schedules: [], goals: [] });
  expect(h.schedules).toEqual([
    expect.objectContaining({ name: 'Paused', targetSessionId: 'lead-new', status: 'paused' }),
  ]);
  const [saved] = h.schedules;
  expect(await restoreTaskMoveBindings(bundle, members)).toEqual({ schedules: ['s2'], goals: [] });
  expect(h.schedules).toEqual([saved]);
  expect(h.pauseSchedule).not.toHaveBeenCalled();
});

it('leaves automations on the source when an older package lacks the member folder mapping', async () => {
  const bundle = {
    schedules: [{ id: 's1', sessionId: 'worker', paused: false, input: schedule({ workingDir: '/src/worker' }) as never }],
    goals: [],
  };
  expect(await restoreTaskMoveBindings(bundle, new Map([['worker', { sessionId: 'worker-new' }]])))
    .toEqual({ schedules: [], goals: [] });
  expect(h.restoreSchedule).not.toHaveBeenCalled();
});

it('removes what the new computer took over and pauses what stays, with why', async () => {
  const { moved, paused } = await settleTaskMoveBindings(['lead', 'worker'], {
    schedules: ['s1', 's2'],
    goals: ['lead'],
  });
  expect(h.deleteSchedule.mock.calls.map(([id]) => id)).toEqual(['s1', 's2']);
  // s6 was not set up there; the hook and script automations stay; the teammate's is not ours.
  expect(h.pauseSchedule.mock.calls.map(([id]) => id)).toEqual(['s5', 's6', 's7']);
  expect(h.pauseGoal).toHaveBeenCalledWith('lead', 'paused: task moved to another computer');
  // The IM chat that controlled the task is let go and told where the task went.
  expect(h.detach).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1' }), 'desktop-revoke');
  expect(h.sendText).toHaveBeenCalledExactlyOnceWith('u1', 'moved:worker', { threadTs: 't1' });
  expect(moved).toEqual([
    { kind: 'schedule', name: 'Nightly', moves: true },
    { kind: 'schedule', name: 'Paused', moves: true },
    { kind: 'goal', moves: true },
  ]);
  expect(paused).toEqual([
    { kind: 'schedule', name: 'Hook', reason: 'webhook' },
    { kind: 'schedule', name: 'PR events', reason: 'failed' },
    { kind: 'schedule', name: 'Script', reason: 'script' },
    { kind: 'share' },
    { kind: 'im' },
    { kind: 'bot-route' },
  ]);
});

it('keeps going past a failure', async () => {
  h.deleteSchedule.mockRejectedValueOnce(new Error('store busy'));
  h.closeShare.mockRejectedValueOnce(new Error('offline'));
  const { moved, paused } = await settleTaskMoveBindings(['lead'], {
    schedules: ['s1'],
    goals: [],
  });
  // Left here, it is at least paused; its runs skip the moved task anyway.
  expect(h.pauseSchedule).toHaveBeenCalledWith('s1');
  expect(moved).toContainEqual({ kind: 'schedule', name: 'Nightly', moves: true });
  expect(paused).not.toContainEqual({ kind: 'share' });
  expect(h.warn).toHaveBeenCalledWith(
    'task move could not settle a binding',
    expect.objectContaining({ kind: 'share' }),
  );
});

it('resumes the goals of a moved task that continues by itself', async () => {
  const moved = { ...goal, status: 'paused', lastReason: 'paused: task moved to this computer' };
  h.goals.set('a', moved);
  h.goals.set('b', moved);
  h.resumeGoal.mockRejectedValueOnce(new Error('busy'));
  await resumeMovedGoals(['a', 'b']);
  expect(h.resumeGoal.mock.calls).toEqual([['a', { auto: true }], ['b', { auto: true }]]);
});
