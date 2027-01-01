import { expect, it, vi } from 'vitest';
import { createLearnOperations } from '../../learn-host/operationsCore.js';
import { createChatExecutionPlans } from '../../maker-ipc/chatExecutionPlans.js';
import { createMemoryTaskCore } from '../../maker-ipc/memoryTaskCore.js';
import { createScheduleOperations } from '../../maker-ipc/scheduleOperationsCore.js';
import { createSessionGoalControls } from '../../maker-ipc/sessionGoalControlCore.js';
import { dispatchVoiceTask, setVoiceTaskDispatch } from '../../voice-conversation/taskBridge.js';
import { userTokenRequests } from '../tokenRefreshBackoff.js';

const ROOM = '10000000-0000-4000-8000-000000000001';
const PLAN = '20000000-0000-4000-8000-000000000001';
const SELF = '30000000-0000-4000-8000-000000000001';

function groupPlans(before: () => void) {
  const plan = { id: PLAN, revision: 1, kind: 'work', status: 'proposed', creator_id: SELF, steps: [] };
  const request = vi.fn(async (route: string, method = 'GET') => {
    if (method === 'POST') { before(); return {}; }
    if (route.includes('/plans')) return [plan];
    return route.endsWith('/executions') ? [{ source_message_id: 'message' }] : [];
  });
  return createChatExecutionPlans({
    request, changed: vi.fn(), current: () => true, runtime: {}, selfId: SELF, actors: [],
    workspaces: () => ({ read: () => null }), projection: { isAssistant: () => false },
    groupRoom: async () => ROOM, replacePlanIntent: async () => ({}), recentSnapshot: async () => ({ members: [] }),
    hasPlanning: () => false,
  } as unknown as Parameters<typeof createChatExecutionPlans>[0], () => undefined);
}

const groupPlan = (action: string) => (before: () => void) => groupPlans(before).actPlan({ groupId: ROOM, planId: PLAN }, action);

it.each<[string, number, (before: () => void) => unknown]>([
  ['running an automation now', 1, before => createScheduleOperations({
    isRemoteInvoke: () => false,
    withScheduler: async (run: (services: unknown) => unknown) => run({ scheduler: { runNow: async () => before() } }),
  } as unknown as Parameters<typeof createScheduleOperations>[0])['maker:schedule:run-now']('schedule')],
  ['an agent on another device running an automation', 0, before => createScheduleOperations({
    isRemoteInvoke: () => true,
    withScheduler: async (run: (services: unknown) => unknown) => run({ scheduler: { runNow: async () => before() } }),
  } as unknown as Parameters<typeof createScheduleOperations>[0])['maker:schedule:run-now']('schedule')],
  ['resuming a goal', 1, before => createSessionGoalControls(
    async () => ({ resumeGoal: async () => before() }) as never, () => {},
  ).resume('task')],
  ['starting Learn', 1, before => createLearnOperations({
    getController: async () => ({ startLearn: async () => { before(); return { runId: 'run' }; } }) as never,
    isEnabled: () => true,
  } as unknown as Parameters<typeof createLearnOperations>[0]).start({} as never)],
  ['tidying memory by hand', 1, before => createMemoryTaskCore({
    getMaker: vi.fn(), getCoordinator: () => ({ run: async () => before() }) as never,
  }).run()],
  ['speaking a request in a call', 1, before => {
    setVoiceTaskDispatch((async () => { before(); return { ok: true }; }) as never);
    return dispatchVoiceTask({ clientId: 'spoken' } as never);
  }],
  ['continuing a group discussion', 1, before => groupPlans(before).continueRound(ROOM)],
  ['starting a group plan', 1, groupPlan('start')],
  ['continuing a group plan', 1, groupPlan('continue')],
  ['retrying a group plan', 1, groupPlan('retry')],
  ['dismissing a group plan', 0, groupPlan('dismiss')],
])('%s counts as %i user action before any work starts', async (_action, expected, run) => {
  const start = userTokenRequests();
  const counted = vi.fn(() => userTokenRequests() - start);
  await run(() => { counted(); });
  expect(counted).toHaveReturnedWith(expected);
});
