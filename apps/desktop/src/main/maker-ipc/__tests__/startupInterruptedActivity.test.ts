import { expect, it } from 'vitest';
import { loadStartupInterruptedEntry } from './startupInterruptedEntry.fixture.js';

function bindings(options: { muted?: ReadonlySet<string> } = {}) {
  const rows = [
    { sessionId: 'visible', startedAt: 1 },
    { sessionId: 'muted', startedAt: 2 },
    { sessionId: 'lead', startedAt: 3 },
    { sessionId: 'worker', startedAt: 4 },
  ];
  const rowsById = new Map(rows.map(({ sessionId, startedAt }) => [sessionId, {
    status: 'active',
    title: sessionId,
    source: 'desktop',
    workingDir: '/project',
    activeTurnStartedAt: startedAt,
    userSendAt: startedAt,
    orcaRole: sessionId === 'worker' ? 'worker' : null,
  }]));
  const database = {};
  return {
    activeOwnerScopeKey: () => 'owner',
    getCurrentDbClientSnapshot: () => database,
    isAppSessionBoundaryPending: () => false,
    startupAutoResumeState: { scope: 'owner', decided: true },
    listInterruptedPendingRows: async () => rows,
    findInterruptedAwaitingAnswerCards: async () => new Map(),
    hasPendingAgentInteractionForSession: () => false,
    isSessionSharedTaskActive: () => false,
    hasStartupAutoResumeStopped: async () => false,
    startupAutoContinuePending: { hasResponsibility: () => false },
    activeStartupAutoResumeRunner: { isWaitingForNetwork: () => false },
    hasSavedOrActiveNetworkRecoveryWait: () => false,
    hasSavedOrActiveUsageLimitWait: () => false,
    goalStartupResumeObserver: null,
    agentInputCoordinatorHolder: null,
    getSessionRowSnapshotStrict: async (id: string) => rowsById.get(id) ?? null,
    getSessionInterruptionBootAt: () => 50,
    sessionTurnActivityTracker: { isSessionInTurn: () => false },
    getWorkerLink: async ({ workerSessionId }: { workerSessionId: string }) => workerSessionId === 'worker' ? { leadSessionId: 'lead' } : null,
    listWorkersByLead: async (leadId: string) => leadId === 'lead'
      ? [{ sessionId: 'worker', status: 'running', session: { agentDeviceId: null } }]
      : [],
    readRemoteBotSessionAccess: async () => 'ordinary',
    isSessionNotificationsMutedSync: (id: string) => options.muted?.has(id) ?? false,
  };
}

it('keeps muted startup interruptions out of phone task activity and notices', async () => {
  const entry = loadStartupInterruptedEntry(bindings({ muted: new Set(['muted', 'lead']) }));
  const activity = await entry.readActivity();
  expect(activity.tasks.map(task => task.sessionId)).toEqual(['visible']);
  expect(activity.unresolved).toEqual([JSON.stringify(['visible', 1])]);
});
