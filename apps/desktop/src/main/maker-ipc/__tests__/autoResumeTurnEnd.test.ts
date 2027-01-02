import { describe, expect, it, vi } from 'vitest';

import { markSessionTurnEndedIfStarted } from '../../localDb/sessionActiveTurn.js';
import { createAutoResumeTurnEnd } from '../autoResumeTurnEnd.js';

vi.mock('../../localDb/sessionActiveTurn.js', () => ({
  forgetSilentContinuationProjection: vi.fn(),
  markSessionTurnEndedIfStarted: vi.fn(),
}));

const identity = { sessionInstanceId: 'instance', sessionTurnGeneration: 2 };

function setup() {
  const marked = vi.fn();
  const recordedClose = vi.fn();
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
    recordClosedTurnEnd: recordedClose,
  });
  return { holds, marked, recordedClose };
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

describe('closing a session with an unended turn', () => {
  const closing = (generation: number, terminal: 'none' | 'done') => ({
    id: 'task', instanceId: 'instance', getTurnGeneration: () => generation,
    getObservedCurrentTurnTerminal: () => ({ kind: terminal }),
  });

  it('records the unconfirmed ending with the closing turn identity before marking it ended', () => {
    const { holds, recordedClose } = setup();
    holds.finalizeClosedTurnEnd(closing(2, 'none') as never, false);
    expect(recordedClose).toHaveBeenCalledWith('task', { ...identity, closed: true });
    expect(markSessionTurnEndedIfStarted).toHaveBeenCalledWith('task', identity);
  });

  it('records nothing for an idle session or a turn that already ended', () => {
    const { holds, recordedClose } = setup();
    holds.finalizeClosedTurnEnd(closing(0, 'none') as never, false);
    holds.finalizeClosedTurnEnd(closing(2, 'done') as never, false);
    expect(recordedClose).not.toHaveBeenCalled();
  });

  it('records a held real ending on close instead of discarding it', () => {
    const { holds, recordedClose, marked } = setup();
    holds.noteTurnEndHeldForAutoResume('task', { ...identity, type: 'error', data: { isTerminal: true } } as never);
    holds.finalizeClosedTurnEnd(closing(2, 'done') as never, false);
    expect(recordedClose).toHaveBeenCalledWith('task', expect.objectContaining({
      ...identity, type: 'error', data: { isTerminal: true }, closed: true,
    }));
    holds.reconcileHeldTurnEndForAutoResume('task');
    expect(marked).not.toHaveBeenCalled();
  });

  it('records a held idle status as a close without pretending it was a completion', () => {
    const { holds, recordedClose } = setup();
    holds.noteTurnEndHeldForAutoResume('task', { ...identity, type: 'status', data: {} } as never);
    holds.finalizeClosedTurnEnd(closing(2, 'none') as never, false);
    const [, ending] = recordedClose.mock.calls[0];
    expect(ending).toMatchObject({ ...identity, closed: true });
    expect(ending).not.toHaveProperty('type');
  });
});
