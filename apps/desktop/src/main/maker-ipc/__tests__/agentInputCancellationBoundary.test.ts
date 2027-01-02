import { describe, expect, it, vi } from 'vitest';
import type {
  AgentInputProjection,
  AgentInputQueuedMessage,
} from '../../../shared/agentInputQueue.js';
import {
  AgentInputCoordinator,
  type AgentInputCoordinatorDeps,
} from '../agent-input-coordinator.js';
import { ProviderGroupUsageLimitError } from '../../provider-group/failurePolicy.js';

function makeQueuedItem(
  clientId: string,
  text: string,
  overrides: Partial<AgentInputQueuedMessage> = {},
): AgentInputQueuedMessage {
  return {
    clientId,
    text,
    persistedContent: text,
    model: 'gpt-5',
    effort: 'medium',
    permissionMode: 'default',
    workingDir: '/tmp/cindy-cancel-boundary',
    chatMessage: {
      clientId,
      role: 'user',
      content: text,
    },
    createOpts: {
      agentKind: 'codex',
      workingDir: '/tmp/cindy-cancel-boundary',
      model: 'gpt-5',
    },
    ...overrides,
  };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function createCancellationHarness(
  overrides: Partial<AgentInputCoordinatorDeps> = {},
) {
  let turnRunning = false;
  let turnGeneration = 0;
  let loadSnapshot: AgentInputCoordinatorDeps['loadQueueSnapshot'] = undefined;
  const sessionIdentity = { instanceId: 'inst-1' };
  const projections: AgentInputProjection[] = [];
  const onUserEnqueue = vi.fn();
  const onResumableTurnError = vi.fn();
  const onUsageLimitedTurnError = vi.fn();
  const onNetworkRecoverableError = vi.fn();
  const sendToAgent = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>(
    async (_sid, _msg, _opts, sendOpts) => {
      turnGeneration += 1;
      sendOpts.onVendorTurnReserved?.(turnGeneration);
      (sendOpts.persistUserMessage as { onPersisting?: () => void } | undefined)?.onPersisting?.();
      await sendOpts.persistUserMessage?.onPersisted?.();
      turnRunning = true;
      return { kind: 'session-dispatch', source: 'test', dispatched: true };
    },
  );
  const abortSession = vi.fn<AgentInputCoordinatorDeps['abortSession']>(
    async () => {
      turnRunning = false;
    },
  );

  const coordinator = new AgentInputCoordinator({
    isTurnRunning: () => turnRunning,
    hasPendingInteraction: () => false,
    getAgentKind: () => 'codex',
    getSdkSessionId: async () => 'sdk-session-1',
    getTurnSessionIdentity: () => sessionIdentity,
    createUserMessage: async () => ({ id: 'msg-id', createdAt: new Date().toISOString() }) as never,
    touchUserSend: async () => undefined,
    sendToAgent,
    steerToAgent: async () => undefined,
    abortSession,
    closeSessionForRebuild: async () => undefined,
    reconcileTurnIdle: () => !turnRunning,
    emitProjection: (projection) => {
      projections.push(projection);
    },
    onUserEnqueue,
    onResumableTurnError,
    onUsageLimitedTurnError,
    onNetworkRecoverableError,
    loadQueueSnapshot: async (sid) =>
      loadSnapshot ? loadSnapshot(sid) : { items: [], orcaReportsStopped: false, queuePausedByUser: false },
    ...overrides,
  });

  return {
    coordinator,
    projections,
    sendToAgent,
    abortSession,
    onUserEnqueue,
    onResumableTurnError,
    onUsageLimitedTurnError,
    onNetworkRecoverableError,
    getTurnGeneration: () => turnGeneration,
    setTurnRunning(running: boolean) {
      turnRunning = running;
    },
    setLoadQueueSnapshot(fn: NonNullable<AgentInputCoordinatorDeps['loadQueueSnapshot']>) {
      loadSnapshot = fn;
    },
  };
}

describe('AgentInputCoordinator cancellation boundaries', () => {
  it('clears non-startup queue-head autoResumePending and notifies onUserEnqueue when the queued Orca report is removed', async () => {
    const sid = 's-cancel-orca-report-prep';
    const h = createCancellationHarness({ onUsageLimitedTurnError: undefined });
    h.sendToAgent.mockImplementationOnce(async () => ({
      kind: 'host-send',
      accepted: false,
      code: 'LAZY_CREATE_FAILED',
      message: 'LAZY_CREATE_FAILED: transient bootstrap failure',
    }));
    h.onResumableTurnError.mockReturnValue({
      reason: 'orca-report-preparation',
      error: 'LAZY_CREATE_FAILED: transient bootstrap failure',
      attempt: 1,
      maxAttempts: 5,
      sessionTotal: 1,
    });

    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(
      sid,
      makeQueuedItem('orca-rep-1', 'worker done', {
        origin: { kind: 'orca', senderLabel: 'worker-1', senderSessionId: 'w-1' },
        orcaReportDelivery: {
          workerId: 'w-1',
        },
      }),
    );
    await flushMicrotasks();

    expect(h.coordinator.getProjection(sid).autoResumePending).toMatchObject({
      reason: 'orca-report-preparation',
      sessionTotal: 1,
    });
    expect(h.coordinator.isAutoResumeAttemptCurrent(sid, 1)).toBe(true);

    h.onUserEnqueue.mockClear();
    const afterRemove = h.coordinator.remove(sid, 'orca-rep-1');

    expect(h.onUserEnqueue).toHaveBeenCalledWith(sid);
    expect(afterRemove.pendingQueue).toEqual([]);
    expect(afterRemove.recovery).toBeNull();
    expect(afterRemove.autoResumePending).toBeUndefined();
    expect(h.coordinator.isAutoResumeAttemptCurrent(sid, 1)).toBe(false);

    h.onResumableTurnError.mockReturnValue(null);
    h.sendToAgent.mockImplementationOnce(async () => ({
      kind: 'host-send',
      accepted: false,
      code: 'LAZY_CREATE_FAILED',
      message: 'LAZY_CREATE_FAILED: [REMOTE_AGENT_DEVICE_UNREACHABLE] peer offline',
    }));
    h.coordinator.enqueue(sid, makeQueuedItem('next-turn', 'follow up'));
    await flushMicrotasks();

    expect(h.onNetworkRecoverableError).toHaveBeenCalledTimes(1);
  });

  it('clears stale queue-head usageLimitWait when the blocked queued message is cancelled so subsequent resumeModelGroupQuotaWait works', async () => {
    const sid = 's-cancel-queue-head-usage-wait';
    let armedFirst = false;
    const quotaCalls: number[] = [];
    const h = createCancellationHarness({
      onUsageLimitedTurnError: (sessionId, _signals, _item, token) => {
        quotaCalls.push(token);
        if (!armedFirst) {
          armedFirst = true;
          h.coordinator.armUsageLimitWait(sessionId, token, Date.now() + 60_000);
        }
      },
    });
    h.sendToAgent.mockImplementationOnce(async () => {
      throw new ProviderGroupUsageLimitError({
        resetAtMs: Date.now() + 60_000,
      });
    });

    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, makeQueuedItem('quota-head', 'first prompt'));
    await flushMicrotasks();

    expect(h.coordinator.getProjection(sid).usageLimitWait).not.toBeNull();

    const afterRemove = h.coordinator.remove(sid, 'quota-head');
    expect(afterRemove.usageLimitWait).toBeNull();
    expect(afterRemove.recovery).toBeNull();

    quotaCalls.length = 0;
    h.onResumableTurnError.mockReturnValueOnce({
      attempt: 1,
      maxAttempts: 2,
      sessionTotal: 2,
      error: 'quota exceeded',
    });
    const secondItem = makeQueuedItem('second-turn', 'second prompt');
    h.coordinator.enqueue(sid, secondItem);
    await flushMicrotasks();
    h.setTurnRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'quota exceeded', { usageLimit: true });
    expect(quotaCalls).toHaveLength(0);

    h.coordinator.abandonAutoResume(sid, 'quota exceeded', 2);
    h.coordinator.resumeModelGroupQuotaWait(sid, secondItem, {
      message: 'quota exceeded',
      usageLimit: true,
    });
    expect(quotaCalls).toHaveLength(1);
  });

  it('clears queuePausedByRestore when removing the last restored queued item so closed session state can be evicted', async () => {
    const sid = 's-cancel-restore-paused-last';
    const loadCalls = new Map<string, number>();
    const h = createCancellationHarness({
      loadQueueSnapshot: async (sessionId) => {
        loadCalls.set(sessionId, (loadCalls.get(sessionId) ?? 0) + 1);
        if (sessionId === sid && loadCalls.get(sessionId) === 1) {
          return {
            items: [makeQueuedItem('restored-1', 'restored message')],
            orcaReportsStopped: false,
            queuePausedByUser: false,
          };
        }
        return { items: [], orcaReportsStopped: false, queuePausedByUser: false };
      },
    });

    await h.coordinator.ensureQueueRestored(sid);
    expect(h.coordinator.getProjection(sid).queuePaused).toBe(true);

    const afterRemove = h.coordinator.remove(sid, 'restored-1');
    expect(afterRemove.pendingQueue).toEqual([]);
    expect(afterRemove.queuePaused).toBe(false);

    h.coordinator.onSessionClosed(sid);
    for (let i = 0; i < 260; i += 1) {
      h.coordinator.onSessionClosed(`s-restore-filler-${i}`);
    }
    await h.coordinator.ensureQueueRestored(sid);
    expect(loadCalls.get(sid)).toBe(2);
  });

  it('clears non-startup autoResumePending on explicit stop so projection and subsequent recovery are not poisoned', async () => {
    const sid = 's-stop-clears-auto-resume';
    const h = createCancellationHarness({ onUsageLimitedTurnError: undefined });
    h.onResumableTurnError.mockReturnValue({
      attempt: 1,
      maxAttempts: 3,
      sessionTotal: 1,
      error: 'stream interrupted',
    });

    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, makeQueuedItem('turn-1', 'hello'));
    await flushMicrotasks();
    h.setTurnRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'stream interrupted');

    expect(h.coordinator.getProjection(sid).autoResumePending).toMatchObject({
      attempt: 1,
      maxAttempts: 3,
      sessionTotal: 1,
    });

    const afterStop = h.coordinator.stop(sid);
    expect(afterStop.autoResumePending).toBeUndefined();
    expect(afterStop.recovery).toBeNull();
    expect(afterStop.error).toBeNull();

    h.onResumableTurnError.mockReturnValue(null);
    h.sendToAgent.mockImplementationOnce(async () => ({
      kind: 'host-send',
      accepted: false,
      code: 'LAZY_CREATE_FAILED',
      message: 'LAZY_CREATE_FAILED: [REMOTE_AGENT_DEVICE_UNREACHABLE] peer offline',
    }));
    h.coordinator.enqueue(sid, makeQueuedItem('turn-2', 'after stop'));
    await flushMicrotasks();

    expect(h.onNetworkRecoverableError).toHaveBeenCalledTimes(1);
  });

  it.each(['stop', 'clearError', 'newUserInput'] as const)(
    'clears stale usageLimitWait on %s so subsequent resumeModelGroupQuotaWait is not dropped',
    async (boundary) => {
      const sid = `s-usage-wait-${boundary}`;
      let armedToken: number | null = null;
      const quotaCalls: number[] = [];
      const h = createCancellationHarness({
        onUsageLimitedTurnError: (sessionId, _signals, _item, token) => {
          quotaCalls.push(token);
          if (armedToken === null) {
            armedToken = token;
            h.coordinator.armUsageLimitWait(sessionId, token, Date.now() + 60_000);
          }
        },
      });

      await h.coordinator.ensureQueueRestored(sid);
      h.coordinator.enqueue(sid, makeQueuedItem('turn-1', 'first'));
      await flushMicrotasks();
      h.setTurnRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', 'quota limit reached', { usageLimit: true });
      expect(h.coordinator.getProjection(sid).usageLimitWait).not.toBeNull();

      if (boundary === 'stop') {
        h.coordinator.stop(sid);
      } else if (boundary === 'clearError') {
        h.coordinator.clearError(sid);
      }

      quotaCalls.length = 0;
      h.onResumableTurnError.mockReturnValueOnce({
        attempt: 1,
        maxAttempts: 2,
        sessionTotal: 2,
        error: 'model group quota exhausted',
      });
      const secondItem = makeQueuedItem('turn-2', 'second');
      h.coordinator.enqueue(sid, secondItem);
      await flushMicrotasks();
      h.setTurnRunning(false);

      h.coordinator.onTurnEvent(sid, 'error', 'model group quota exhausted', { usageLimit: true });
      expect(quotaCalls).toHaveLength(0);

      h.coordinator.abandonAutoResume(sid, 'model group quota exhausted', 2);
      h.coordinator.resumeModelGroupQuotaWait(sid, secondItem, {
        message: 'model group quota exhausted',
        usageLimit: true,
      });
      expect(quotaCalls).toHaveLength(1);
    },
  );

  it('evicts closed session state after cancelling an uncertain-delivery queued item', async () => {
    const sid = 's-cancel-uncertain-evict';
    const loadCalls = new Map<string, number>();
    const h = createCancellationHarness({
      loadQueueSnapshot: async (sessionId) => {
        loadCalls.set(sessionId, (loadCalls.get(sessionId) ?? 0) + 1);
        if (sessionId === sid && loadCalls.get(sessionId) === 1) {
          return {
            items: [
              makeQueuedItem('unconfirmed-orca', 'report', {
                origin: { kind: 'orca', senderLabel: 'worker-1', senderSessionId: 'w-1' },
                orcaReportDelivery: {
                  workerId: 'w-1',
                  steerUnconfirmed: true,
                },
              }),
            ],
            orcaReportsStopped: false,
            queuePausedByUser: false,
          };
        }
        return { items: [], orcaReportsStopped: false, queuePausedByUser: false };
      },
    });

    await h.coordinator.ensureQueueRestored(sid);
    expect(h.coordinator.isPausedForUncertainDelivery(sid)).toBe(true);

    h.coordinator.remove(sid, 'unconfirmed-orca');
    expect(h.coordinator.isPausedForUncertainDelivery(sid)).toBe(false);
    h.coordinator.onSessionClosed(sid);

    for (let i = 0; i < 260; i += 1) {
      const filler = `s-filler-${i}`;
      h.coordinator.onSessionClosed(filler);
    }

    await h.coordinator.ensureQueueRestored(sid);
    expect(loadCalls.get(sid)).toBe(2);
  });

  it('clears providerGroupSwitchHold on clearError and stop so closed session state can be evicted', async () => {
    const sid = 's-provider-group-hold-clear-evict';
    const loadCalls = new Map<string, number>();
    const h = createCancellationHarness({
      providerGroupSwitchCandidate: () => 'unavailable',
      loadQueueSnapshot: async (sessionId) => {
        loadCalls.set(sessionId, (loadCalls.get(sessionId) ?? 0) + 1);
        return { items: [], orcaReportsStopped: false, queuePausedByUser: false };
      },
    });

    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, makeQueuedItem('pg-1', 'first'));
    await flushMicrotasks();
    h.setTurnRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'provider unavailable');
    expect(h.coordinator.getProviderGroupSwitchHoldId(sid)).not.toBeNull();

    h.coordinator.clearError(sid);
    expect(h.coordinator.getProviderGroupSwitchHoldId(sid)).toBeNull();
    h.coordinator.onSessionClosed(sid);

    for (let i = 0; i < 260; i += 1) {
      h.coordinator.onSessionClosed(`s-pg-filler-${i}`);
    }
    await h.coordinator.ensureQueueRestored(sid);
    expect(loadCalls.get(sid)).toBe(2);
  });
});
