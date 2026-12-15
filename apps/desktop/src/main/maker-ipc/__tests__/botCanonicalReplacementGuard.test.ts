import { describe, expect, it, vi } from 'vitest';

import { AgentInputCoordinator, type AgentInputCoordinatorDeps } from '../agent-input-coordinator';
import { beginBotCanonicalReplacementInputFence } from '../botCanonicalReplacementCoordinator';
import { isBotCanonicalReplacementBusy } from '../botCanonicalReplacementGuard';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue';

const idle = {
  turnRunning: false,
  backgroundTaskCount: 0,
  trackedTurn: false,
  leasedTurn: false,
  pendingInteraction: false,
};

function makeQueuedItem(clientId: string): AgentInputQueuedMessage {
  return {
    clientId,
    text: 'hello',
    persistedContent: 'hello',
    model: 'claude-sonnet-4-6',
    workingDir: '/tmp/workspace',
    effort: 'high',
    permissionMode: 'ask',
    chatMessage: { clientId, role: 'user', content: 'hello' },
    createOpts: { agentKind: 'claude-code', model: 'claude-sonnet-4-6', workingDir: '/tmp/workspace' },
  };
}

function makeCoordinator(overrides: Partial<AgentInputCoordinatorDeps> = {}) {
  const deps: AgentInputCoordinatorDeps = {
    sendToAgent: vi.fn(async () => ({ kind: 'session-dispatch' as const, source: 'test', dispatched: true as const })),
    steerToAgent: vi.fn(async () => undefined),
    abortSession: vi.fn(async () => undefined),
    isTurnRunning: vi.fn(() => false),
    closeSessionForRebuild: vi.fn(async () => undefined),
    hasPendingInteraction: vi.fn(() => false),
    getAgentKind: vi.fn(() => 'claude-code' as const),
    getSdkSessionId: vi.fn(async () => undefined),
    createUserMessage: vi.fn(async () => ({ id: 'm1' }) as never),
    touchUserSend: vi.fn(async () => undefined),
    emitProjection: vi.fn(),
    ...overrides,
  };
  return { coordinator: new AgentInputCoordinator(deps), deps };
}

describe('Bot canonical replacement guard', () => {
  it('allows missing-task recovery only when every runtime owner is idle', () => {
    expect(isBotCanonicalReplacementBusy(idle)).toBe(false);
    expect(isBotCanonicalReplacementBusy({ ...idle, pendingQueuedInput: false, queueStateUnavailable: false })).toBe(false);
  });

  it.each([
    ['live turn', { turnRunning: true }],
    ['background task', { backgroundTaskCount: 1 }],
    ['tracked turn', { trackedTurn: true }],
    ['leased IM turn', { leasedTurn: true }],
    ['pending interaction', { pendingInteraction: true }],
    ['pending queued input', { pendingQueuedInput: true }],
    ['unavailable queue state', { queueStateUnavailable: true }],
  ])('blocks missing-task recovery for %s', (_label, patch) => {
    expect(isBotCanonicalReplacementBusy({ ...idle, ...patch })).toBe(true);
  });

  it('fails closed before queue restoration and detects restored, draining, unsent, and auto-resume work without wedging on stale errors', async () => {
    const sendStarted = Promise.withResolvers<void>();
    const releaseSend = Promise.withResolvers<void>();
    const loadQueueSnapshot = vi.fn(async (sessionId: string) => {
      if (sessionId === 'sess-queued') return [makeQueuedItem('queued-1')];
      if (sessionId === 'sess-empty') return [];
      throw new Error('snapshot unavailable');
    });
    const { coordinator } = makeCoordinator({
      loadQueueSnapshot,
      sendToAgent: vi.fn(async () => {
        sendStarted.resolve();
        await releaseSend.promise;
        return { kind: 'session-dispatch' as const, source: 'test', dispatched: true as const };
      }),
    });

    expect(coordinator.hasPendingWorkForCanonicalReplacement('sess-empty')).toBe(true);
    await coordinator.ensureQueueRestored('sess-empty');
    expect(coordinator.hasPendingWorkForCanonicalReplacement('sess-empty')).toBe(false);

    coordinator.onTurnEvent('sess-empty', 'error', 'stale failure');
    expect(coordinator.hasPendingWorkForCanonicalReplacement('sess-empty')).toBe(true);
    coordinator.onTurnEvent('sess-empty', 'done');
    expect(coordinator.getProjection('sess-empty').error).toBe('stale failure');
    expect(coordinator.hasPendingWorkForCanonicalReplacement('sess-empty')).toBe(false);

    await coordinator.ensureQueueRestored('sess-fail').catch(() => undefined);
    expect(coordinator.isQueueRestored('sess-fail')).toBe(false);
    expect(coordinator.hasPendingWorkForCanonicalReplacement('sess-fail')).toBe(true);

    await coordinator.ensureQueueRestored('sess-queued');
    expect(coordinator.hasPendingWorkForCanonicalReplacement('sess-queued')).toBe(true);
    await Promise.resolve();
    expect(coordinator.hasPendingWorkForCanonicalReplacement('sess-queued')).toBe(true);

    const unsentHarness = makeCoordinator({
      loadQueueSnapshot: vi.fn(async () => ({
        items: [{ ...makeQueuedItem('unsent-1'), unsentGeneration: 'gen-1' }],
        orcaReportsStopped: false,
        queuePausedByUser: false,
      })),
    });
    await unsentHarness.coordinator.ensureQueueRestored('sess-unsent');
    expect(unsentHarness.coordinator.getProjection('sess-unsent').unsentInputs).toHaveLength(1);
    expect(unsentHarness.coordinator.hasPendingWorkForCanonicalReplacement('sess-unsent')).toBe(true);

    const resumeHarness = makeCoordinator();
    const token = resumeHarness.coordinator.restoreNetworkRecovery(
      'sess-resume',
      {
        kind: 'queue-head',
        item: makeQueuedItem('net-item-1'),
        error: 'offline',
      },
      resumeHarness.coordinator.getGeneration('sess-resume'),
    );
    expect(token).not.toBeNull();
    expect(resumeHarness.coordinator.armNetworkRecoveryWait('sess-resume', token!, Date.now() + 60_000, 'network')).toBe(true);
    expect(resumeHarness.coordinator.hasPendingWorkForCanonicalReplacement('sess-resume')).toBe(true);
    releaseSend.resolve();
  });

  it('fences enqueue, priority enqueue, compact, and steer while canonical replacement is in progress', async () => {
    const { coordinator } = makeCoordinator();
    const release = beginBotCanonicalReplacementInputFence('sess-fenced');
    try {
      expect(() => coordinator.enqueue('sess-fenced', makeQueuedItem('q-1'))).toThrow(/PRECONDITION_FAILED/);
      expect(() => coordinator.reserveNextInput('sess-fenced', makeQueuedItem('q-2'))).toThrow(/PRECONDITION_FAILED/);
      await expect(
        coordinator.compact('sess-fenced', {
          agentKind: 'claude-code',
          model: 'claude-sonnet-4-6',
          workingDir: '/tmp/workspace',
        }),
      ).rejects.toThrow(/PRECONDITION_FAILED/);
      await expect(coordinator.steer('sess-fenced', makeQueuedItem('q-3'))).rejects.toThrow(/PRECONDITION_FAILED/);
    } finally {
      release();
    }
    expect(() => coordinator.enqueue('sess-fenced', makeQueuedItem('q-after'))).not.toThrow();
  });
});
