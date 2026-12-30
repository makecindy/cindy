import { beforeEach, expect, it, vi } from 'vitest';
import { getGoalController } from '../../goal-host';
import type { GoalStatusPayload } from '../../goal-host/types';
import { stopSessionTurnExplicitly } from '../../maker-ipc/register';
import { packTaskMoveBindings } from '../moveBindings';
import type { MovedGoal } from '../moveBindingsBundle';
import { installTaskMoveHost } from '../moveHost.desktop';
import { setTaskMoveHost } from '../service';

vi.mock('../../device-link', () => ({
  getControllerName: vi.fn(),
  getLocalDeviceDisplayName: vi.fn(),
}));
vi.mock('../../goal-host', () => ({ getGoalController: vi.fn() }));
vi.mock('../../localDb/client/current', () => ({ getDbClient: vi.fn() }));
vi.mock('../../localDb/ipc/messages', () => ({ createMessage: vi.fn() }));
vi.mock('../../localDb/ipc/sessions', () => ({ broadcastSessionPatched: vi.fn() }));
vi.mock('../../maker-host', () => ({ getMakerIfReady: vi.fn() }));
vi.mock('../../maker-ipc/register', () => ({
  continueMovedTask: vi.fn(),
  onSessionDispatchIdle: vi.fn(),
  stopSessionTurnExplicitly: vi.fn(),
}));
vi.mock('../../ownerContext', () => ({
  isOwnerBoundaryPending: () => false,
  ownerGeneration: () => 1,
}));
vi.mock('../moveBindings', () => ({
  listTaskMoveBindings: vi.fn(),
  packTaskMoveBindings: vi.fn(),
  restoreTaskMoveBindings: vi.fn(),
  resumeMovedGoals: vi.fn(),
  settleTaskMoveBindings: vi.fn(),
}));
vi.mock('../moveFence', () => ({ readTaskMoveState: vi.fn() }));
vi.mock('../service', () => ({ setTaskMoveHost: vi.fn() }));

const sourceGoal: MovedGoal = {
  sessionId: 'task',
  objective: 'Keep the checks green',
  status: 'active',
  startedAt: 100,
  budgetTokens: null,
  maxTurns: null,
  noProgressLimit: null,
  tokensUsed: 20,
  turnsUsed: 1,
};

function useGoal(initial: MovedGoal) {
  let current = initial;
  let lastReason: string | null = null;
  const getStatus = async (): Promise<GoalStatusPayload> => ({
    ...current,
    lastReason,
    usageResetAt: null,
    waitingSince: null,
  });
  vi.mocked(getGoalController).mockReturnValue(
    { getStatus } as unknown as ReturnType<typeof getGoalController>,
  );
  vi.mocked(packTaskMoveBindings).mockImplementation(async (_sessions, goalStatusForExport) => {
    const goal = await getStatus();
    return {
      bundle: {
        schedules: [],
        goals: [{ ...current, status: goalStatusForExport?.(goal) ?? goal.status }],
      },
      basis: { schedules: [], goals: [] },
    };
  });
  return (changes: Partial<MovedGoal>, reason = 'paused: stopped by user') => {
    current = { ...current, ...changes };
    lastReason = reason;
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  installTaskMoveHost();
});

it.each(['active', 'usageLimited', 'paused'] as const)(
  'exports a %s goal with its pre-stop status for this move only',
  async (status) => {
    const update = useGoal({ ...sourceGoal, status });
    vi.mocked(stopSessionTurnExplicitly).mockImplementation(async () => {
      update({ status: 'paused', tokensUsed: 25 });
    });
    const [[host]] = vi.mocked(setTaskMoveHost).mock.calls;

    await host.stopTurn('task', 'stop-and-move');

    expect((await host.bindings.pack(['task'], 'stop-and-move')).bundle.goals).toEqual([
      { ...sourceGoal, status, tokensUsed: 25 },
    ]);
    expect((await host.bindings.pack(['task'], 'later-move')).bundle.goals).toEqual([
      { ...sourceGoal, status: 'paused', tokensUsed: 25 },
    ]);
  },
);

it('does not apply a stopped goal snapshot to a replacement objective', async () => {
  const update = useGoal(sourceGoal);
  vi.mocked(stopSessionTurnExplicitly).mockImplementation(async () => {
    update({ status: 'paused' });
  });
  const [[host]] = vi.mocked(setTaskMoveHost).mock.calls;

  await host.stopTurn('task', 'stop-and-move');
  update({ objective: 'Check the logs', startedAt: 200 });

  expect((await host.bindings.pack(['task'], 'stop-and-move')).bundle.goals).toEqual([
    { ...sourceGoal, objective: 'Check the logs', startedAt: 200, status: 'paused' },
  ]);
});

it('keeps an independently paused goal paused on the target', async () => {
  const update = useGoal(sourceGoal);
  vi.mocked(stopSessionTurnExplicitly).mockImplementation(async () => {
    update({ status: 'paused' }, 'paused by user');
  });
  const [[host]] = vi.mocked(setTaskMoveHost).mock.calls;

  await host.stopTurn('task', 'stop-and-move');

  expect((await host.bindings.pack(['task'], 'stop-and-move')).bundle.goals).toEqual([
    { ...sourceGoal, status: 'paused' },
  ]);
});

it('keeps a later pause of the same goal even after recording the stop snapshot', async () => {
  const update = useGoal(sourceGoal);
  vi.mocked(stopSessionTurnExplicitly).mockImplementation(async () => {
    update({ status: 'paused' });
  });
  const [[host]] = vi.mocked(setTaskMoveHost).mock.calls;

  await host.stopTurn('task', 'stop-and-move');
  update({ status: 'paused' }, 'paused by user');

  expect((await host.bindings.pack(['task'], 'stop-and-move')).bundle.goals).toEqual([
    { ...sourceGoal, status: 'paused' },
  ]);
});

it('packs post-stop progress even if dispatch becomes idle before Stop finishes', async () => {
  const update = useGoal(sourceGoal);
  const stopping = Promise.withResolvers<void>();
  vi.mocked(stopSessionTurnExplicitly).mockImplementation(async () => {
    await stopping.promise;
    update({ status: 'paused', turnsUsed: 2 });
  });
  const [[host]] = vi.mocked(setTaskMoveHost).mock.calls;

  const stop = host.stopTurn('task', 'stop-and-move');
  const pack = host.bindings.pack(['task'], 'stop-and-move');
  stopping.resolve();

  expect((await pack).bundle.goals).toEqual([{ ...sourceGoal, turnsUsed: 2 }]);
  await stop;
});
