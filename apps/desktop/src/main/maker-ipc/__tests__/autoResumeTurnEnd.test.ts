import { describe, expect, it, vi } from 'vitest';

import { createAutoResumeTurnEnd } from '../autoResumeTurnEnd.js';

const identity = { sessionInstanceId: 'instance', sessionTurnGeneration: 2 };

function setup() {
  const marked = vi.fn();
  const holds = createAutoResumeTurnEnd({
    getCoordinator: () => ({
      isExecutionPaused: () => false,
      isAutoResumePending: () => false,
      isAutoResumeDeferred: () => false,
      hasQueuedInMemoryAutoResume: () => false,
      getProviderGroupSwitchHoldId: () => null,
      hasActiveDispatchedTurn: () => false,
    }),
    hasPendingProviderGroupContinuation: () => false,
    markTurnEndedAfterPersistDrain: marked,
  });
  return { holds, marked };
}

describe('held auto-resume turn ending', () => {
  it('replays the original ending with its type, data and time', () => {
    const { holds, marked } = setup();
    holds.noteTurnEndHeldForAutoResume('task', { ...identity, type: 'error', data: { isTerminal: true } } as never);
    holds.reconcileHeldTurnEndForAutoResume('task');
    expect(marked).toHaveBeenCalledWith('task', expect.objectContaining({
      type: 'error', data: { isTerminal: true }, endedAt: expect.any(Number),
    }));
  });

  it('keeps the first real ending when a later idle status, close or done is held', () => {
    const { holds, marked } = setup();
    holds.noteTurnEndHeldForAutoResume('task', { ...identity, type: 'error', data: { message: 'first' } } as never);
    holds.noteTurnEndHeldForAutoResume('task', { ...identity, type: 'status', data: {} } as never);
    holds.noteTurnEndHeldForAutoResume('task', identity as never);
    holds.noteTurnEndHeldForAutoResume('task', { ...identity, type: 'done', data: {} } as never);
    holds.reconcileHeldTurnEndForAutoResume('task');
    expect(marked).toHaveBeenCalledWith('task', expect.objectContaining({ type: 'error', data: { message: 'first' } }));
  });

  it('lets a real ending replace a held idle status', () => {
    const { holds, marked } = setup();
    holds.noteTurnEndHeldForAutoResume('task', { ...identity, type: 'status', data: {} } as never);
    holds.noteTurnEndHeldForAutoResume('task', { ...identity, type: 'done', data: { silentStop: true } } as never);
    holds.reconcileHeldTurnEndForAutoResume('task');
    expect(marked).toHaveBeenCalledWith('task', expect.objectContaining({ type: 'done', data: { silentStop: true } }));
  });

  it('gives a later turn its own held ending', () => {
    const { holds, marked } = setup();
    holds.noteTurnEndHeldForAutoResume('task', { ...identity, type: 'error', data: { message: 'first' } } as never);
    holds.noteTurnEndHeldForAutoResume('task', {
      sessionInstanceId: 'instance', sessionTurnGeneration: 3, type: 'done', data: { silentStop: true },
    } as never);
    holds.reconcileHeldTurnEndForAutoResume('task');
    expect(marked).toHaveBeenCalledWith('task', expect.objectContaining({
      sessionTurnGeneration: 3, type: 'done', data: { silentStop: true },
    }));
  });
});
