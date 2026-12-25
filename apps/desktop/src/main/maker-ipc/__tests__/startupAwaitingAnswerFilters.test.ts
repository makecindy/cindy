import { expect, it } from 'vitest';
import { loadStartupInterruptedEntry } from './startupInterruptedEntry.fixture.js';

it('leaves muted, snoozed and standalone Worker questions out of the phone awaiting list and tracks snoozed questions', async () => {
  const now = Date.now();
  const ids = ['muted', 'open', 'snoozed', 'indefinite', 'woken', 'expired', 'canonical-snoozed', 'worker-to-muted', 'worker-muted', 'worker-alone'];
  const workers = new Map([
    ['worker-to-muted', 'lead-muted'],
    ['worker-muted', 'open'],
    ['worker-alone', 'missing-lead'],
  ]);
  const rows = ids.map((sessionId, index) => ({ sessionId, startedAt: index + 1 }));
  const rowsById = new Map<string, {
    status: string; title: string; source: string; workingDir: string;
    activeTurnStartedAt: number; userSendAt: number; orcaRole: string | null;
  }>();
  for (const { sessionId, startedAt } of rows) {
    rowsById.set(sessionId, {
      status: 'active',
      title: sessionId,
      source: 'desktop',
      workingDir: '/project',
      activeTurnStartedAt: startedAt,
      userSendAt: startedAt,
      orcaRole: workers.has(sessionId) ? 'worker' : null,
    });
  }
  rowsById.set('lead-muted', {
    status: 'active',
    title: 'lead-muted',
    source: 'desktop',
    workingDir: '/project',
    activeTurnStartedAt: 0,
    userSendAt: 0,
    orcaRole: null,
  });
  const snoozedFacts = {
    status: 'active',
    kind: 'task',
    snoozedAt: new Date(now - 60_000).toISOString(),
    snoozedUntil: new Date(now + 3_600_000).toISOString(),
  };
  const factsById = new Map<string, Record<string, unknown>>([
    ['snoozed', snoozedFacts],
    ['indefinite', { ...snoozedFacts, snoozedUntil: '9999-12-31T23:59:59.999Z' }],
    ['woken', { ...snoozedFacts, userSendAt: new Date(now).toISOString() }],
    ['expired', { ...snoozedFacts, snoozedUntil: new Date(now - 1_000).toISOString() }],
    ['canonical-snoozed', { ...snoozedFacts, kind: 'canonical' }],
  ]);
  const entry = loadStartupInterruptedEntry({
    activeOwnerScopeKey: () => 'owner',
    getCurrentDbClientSnapshot: () => rowsById,
    isAppSessionBoundaryPending: () => false,
    startupAutoResumeState: { scope: 'owner', decided: true },
    listInterruptedPendingRows: async () => rows,
    findInterruptedAwaitingAnswerCards: async () => new Map(ids.map(id => [id, `${id}-card`])),
    hasPendingAgentInteractionForSession: () => false,
    isSessionSharedTaskActive: () => false,
    hasStartupAutoResumeStopped: async () => false,
    startupAutoContinuePending: { hasResponsibility: () => false },
    activeStartupAutoResumeRunner: { isWaitingForNetwork: () => false },
    hasSavedOrActiveNetworkRecoveryWait: () => false,
    hasSavedOrActiveUsageLimitWait: () => false,
    goalStartupResumeObserver: null,
    agentInputCoordinatorHolder: null,
    getSessionRowSnapshotStrict: async (id: string) => rowsById.get(id),
    getSessionInterruptionBootAt: () => 50,
    sessionTurnActivityTracker: { isSessionInTurn: () => false },
    getWorkerLink: async ({ workerSessionId }: { workerSessionId: string }) => ({
      leadSessionId: workers.get(workerSessionId) ?? 'missing-lead',
    }),
    listWorkersByLead: async (leadId: string) => [...workers]
      .filter(([, mappedLead]) => mappedLead === leadId)
      .map(([sessionId]) => ({ sessionId, status: 'running' })),
    readRemoteBotSessionAccess: async () => 'ordinary',
    isSessionNotificationsMutedSync: (id: string) => ['muted', 'lead-muted', 'worker-muted'].includes(id),
    readSessionInboxFacts: async (id: string) => factsById.get(id) ?? { status: 'active', kind: 'task' },
  });
  const activity = await entry.readActivity();
  expect(activity.awaitingAnswer?.map(task => task.sessionId)).toEqual(['canonical-snoozed', 'expired', 'woken', 'open']);
  expect(activity.snoozedAwaitingAnswer?.map(task => task.sessionId)).toEqual(['indefinite', 'snoozed']);
});
