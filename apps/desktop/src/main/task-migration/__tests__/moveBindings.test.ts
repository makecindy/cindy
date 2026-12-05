import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  schedules: [] as Array<Record<string, unknown>>,
  pauseSchedule: vi.fn(),
  goals: new Map<string, { status: string }>(),
  pauseGoal: vi.fn(),
  shared: new Set<string>(),
  closeShare: vi.fn(),
  im: new Map<string, { id: string }>(),
  detach: vi.fn(),
  botRoutes: new Set<string>(),
  warn: vi.fn(),
}));
vi.mock('../../maker-ipc/schedule', () => ({
  scheduleHostAccess: { list: async () => h.schedules },
  pauseScheduleClearingUnread: h.pauseSchedule,
}));
vi.mock('../../goal-host', () => ({
  getGoalController: () => ({
    getStatus: async (id: string) => h.goals.get(id) ?? null,
    pauseGoal: h.pauseGoal,
  }),
}));
vi.mock('../../localDb/client/current', () => ({
  getDbClient: () => ({
    query: async (_sql: string, [id]: string[]) => (h.shared.has(id) ? [{ id: `share-${id}` }] : []),
  }),
}));
vi.mock('../../im/binding', () => ({
  bindingStore: { findByTarget: (id: string) => h.im.get(id) ?? null },
  executeDetach: h.detach,
}));
vi.mock('../../hook-control/taskCards', () => ({
  hasOfficialBoundTask: (id: string) => h.botRoutes.has(id),
}));
vi.mock('../../device-link/sharedTaskRuntime', () => ({ closeSharedTaskForTask: h.closeShare }));
vi.mock('../../logger', () => ({ createLogger: () => ({ warn: h.warn }) }));
import { listTaskMoveBindings, pauseTaskMoveBindings } from '../moveBindings';

beforeEach(() => {
  vi.clearAllMocks();
  h.schedules = [
    { id: 's1', name: 'Nightly', targetSessionId: 'lead', status: 'active' },
    { id: 's2', name: 'Paused', targetSessionId: 'lead', status: 'paused' },
    { id: 's3', name: 'Teammate', targetSessionId: 'worker', status: 'active', source: 'bot' },
    { id: 's4', name: 'Elsewhere', targetSessionId: 'other', status: 'active' },
  ];
  h.goals = new Map([
    ['lead', { status: 'active' }],
    ['worker', { status: 'complete' }],
  ]);
  h.shared = new Set(['lead']);
  h.im = new Map([['worker', { id: 'im-1' }]]);
  h.botRoutes = new Set(['worker']);
});

it('lists what keeps acting on the moving tasks from this computer, and only that', async () => {
  expect(await listTaskMoveBindings(['lead', 'worker'])).toEqual([
    { kind: 'schedule', name: 'Nightly' },
    { kind: 'schedule', name: 'Teammate' },
    { kind: 'goal' },
    { kind: 'share' },
    { kind: 'im' },
    { kind: 'bot-route' },
  ]);
});

it('pauses each binding it can, keeps going past a failure and reports what it paused', async () => {
  h.pauseGoal.mockRejectedValueOnce(new Error('goal store busy'));
  const paused = await pauseTaskMoveBindings(['lead', 'worker']);
  expect(h.pauseSchedule).toHaveBeenCalledExactlyOnceWith('s1');
  expect(h.closeShare).toHaveBeenCalledWith('lead', expect.anything());
  expect(h.detach).toHaveBeenCalledWith({ id: 'im-1' }, 'desktop-revoke');
  expect(h.warn).toHaveBeenCalledWith(
    'task move could not pause a binding',
    expect.objectContaining({ kind: 'goal' }),
  );
  // A teammate's automation and a bot route have no pause here; the input fence stops them.
  expect(paused).toEqual([
    { kind: 'schedule', name: 'Nightly' },
    { kind: 'schedule', name: 'Teammate' },
    { kind: 'share' },
    { kind: 'im' },
    { kind: 'bot-route' },
  ]);
});
