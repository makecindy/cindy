import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent, Session, SessionStatus } from '@cindy/maker-core';

import {
  isSharedGuestTurnActive,
  isSharedGuestTurnEvent,
  markSharedGuestSteer,
  wasSharedGuestTurn,
  withSharedGuestInput,
  withSharedGuestTurn,
} from '../sharedGuestTurnRegistry.js';

function createSession(id: string) {
  let generation = 1;
  let status: SessionStatus = 'active' as SessionStatus;
  let terminal: { generation: number; kind: 'none' | 'done' } = { generation: 0, kind: 'none' };
  const listeners = new Set<(event: AgentEvent) => void>();
  const statusListeners = new Set<(status: SessionStatus) => void>();
  const session = {
    id,
    instanceId: `inst-${id}`,
    getStatus: () => status,
    getTurnGeneration: () => generation,
    getObservedCurrentTurnTerminal: () => terminal,
    onEvent: (listener: (event: AgentEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    onStatusChange: (listener: (status: SessionStatus) => void) => { statusListeners.add(listener); return () => statusListeners.delete(listener); },
  } as unknown as Session;
  return {
    session,
    listenerCount: () => listeners.size + statusListeners.size,
    finishTurn() {
      terminal = { generation, kind: 'done' };
      const event = { type: 'done', source: 'claude-code', sessionInstanceId: session.instanceId, sessionTurnGeneration: generation, data: {} } as unknown as AgentEvent;
      for (const listener of [...listeners]) listener(event);
    },
    startNextTurn() {
      generation += 1;
      terminal = { generation: 0, kind: 'none' };
    },
    close() {
      status = 'closed' as SessionStatus;
      for (const listener of [...statusListeners]) listener(status);
    },
  };
}

function acceptedGuestSend(mock: ReturnType<typeof createSession>) {
  return withSharedGuestTurn(mock.session, async (options) => {
    await options.afterTurnReserved?.();
    return { accepted: true } as never;
  });
}

describe('withSharedGuestTurn', () => {
  it('marks the session as a guest turn until the turn finishes', async () => {
    const mock = createSession('guest-turn-1');
    const send = withSharedGuestTurn(mock.session, async (options) => {
      await options.afterTurnReserved?.();
      expect(isSharedGuestTurnActive('guest-turn-1')).toBe(true);
      return { accepted: true } as never;
    });

    await send({});
    expect(isSharedGuestTurnActive('guest-turn-1')).toBe(true);
    mock.finishTurn();
    expect(isSharedGuestTurnActive('guest-turn-1')).toBe(false);
    expect(mock.listenerCount()).toBe(0);
  });

  it('keeps the outer policy options and runs both turn hooks', async () => {
    const mock = createSession('guest-turn-2');
    const outerHook = vi.fn();
    const policy = { kind: 'guest-memory' };
    const received: Array<Record<string, unknown>> = [];
    const send = withSharedGuestTurn(mock.session, async (options) => {
      received.push(options as Record<string, unknown>);
      await options.afterTurnReserved?.();
      return { accepted: true } as never;
    });

    await send({ turnPermissionPolicy: policy as never, afterTurnReserved: outerHook });

    expect(received[0]?.turnPermissionPolicy).toBe(policy);
    expect(outerHook).toHaveBeenCalledOnce();
    expect(isSharedGuestTurnActive('guest-turn-2')).toBe(true);
    mock.finishTurn();
  });

  it('does not mark a turn that was never accepted', async () => {
    const mock = createSession('guest-turn-3');
    const send = withSharedGuestTurn(mock.session, async (options) => {
      await options.afterTurnReserved?.();
      return { accepted: false } as never;
    });

    await send({});
    expect(isSharedGuestTurnActive('guest-turn-3')).toBe(false);
  });

  it('clears the mark when the send fails after the turn was reserved', async () => {
    const mock = createSession('guest-turn-throw');
    const send = withSharedGuestTurn(mock.session, async (options) => {
      await options.afterTurnReserved?.();
      throw new Error('provider refused');
    });

    await expect(send({})).rejects.toThrow('provider refused');
    expect(isSharedGuestTurnActive('guest-turn-throw')).toBe(false);
    expect(mock.listenerCount()).toBe(0);
  });

  it('does not carry the guest mark into the owner’s next turn', async () => {
    const mock = createSession('guest-turn-next');
    await acceptedGuestSend(mock)({});

    mock.startNextTurn();

    expect(isSharedGuestTurnActive('guest-turn-next')).toBe(false);
    expect(mock.listenerCount()).toBe(0);
  });

  it('clears the mark when the session closes', async () => {
    const mock = createSession('guest-turn-close');
    await acceptedGuestSend(mock)({});

    mock.close();

    expect(isSharedGuestTurnActive('guest-turn-close')).toBe(false);
    expect(mock.listenerCount()).toBe(0);
  });

  it('never treats an unmarked session as a guest turn', () => {
    expect(isSharedGuestTurnActive('owner-only')).toBe(false);
    expect(isSharedGuestTurnActive(undefined)).toBe(false);
  });
});

describe('markSharedGuestSteer', () => {
  it('treats an owner turn as a guest turn once a guest steers into it, until that turn ends', () => {
    const mock = createSession('owner-turn-steered');
    expect(isSharedGuestTurnActive('owner-turn-steered')).toBe(false);

    markSharedGuestSteer(mock.session);

    expect(isSharedGuestTurnActive('owner-turn-steered')).toBe(true);
    mock.finishTurn();
    expect(isSharedGuestTurnActive('owner-turn-steered')).toBe(false);
    expect(mock.listenerCount()).toBe(0);
  });

  it('withdraws only the failed steer, even if it was first and cleanup repeats', () => {
    const mock = createSession('overlapping-steers');
    const first = markSharedGuestSteer(mock.session);
    const second = markSharedGuestSteer(mock.session);
    first();
    first();
    expect(isSharedGuestTurnActive(mock.session.id)).toBe(true);
    expect(mock.listenerCount()).toBe(2);
    second();
    expect(isSharedGuestTurnActive(mock.session.id)).toBe(false);
    expect(mock.listenerCount()).toBe(0);
  });

  it.each(['finishTurn', 'close'] as const)('cleans up all outstanding marks on %s', (end) => {
    const mock = createSession('end-steers-' + end);
    markSharedGuestSteer(mock.session);
    markSharedGuestSteer(mock.session);
    mock[end]();
    expect(isSharedGuestTurnActive(mock.session.id)).toBe(false);
    expect(mock.listenerCount()).toBe(0);
  });

  it('withdraws the mark when the steer is not delivered', () => {
    const mock = createSession('owner-turn-steer-failed');

    const release = markSharedGuestSteer(mock.session);
    release();

    expect(isSharedGuestTurnActive('owner-turn-steer-failed')).toBe(false);
    expect(mock.listenerCount()).toBe(0);
  });

  it('leaves a guest turn marked when a later guest steer into it fails', async () => {
    const mock = createSession('guest-turn-steer-failed');
    await acceptedGuestSend(mock)({});

    markSharedGuestSteer(mock.session)();

    expect(isSharedGuestTurnActive('guest-turn-steer-failed')).toBe(true);
    mock.finishTurn();
  });

  it('marks a rebuilt runtime even while the replaced one is still closing with the same turn number', () => {
    const closing = createSession('rebuilt-runtime');
    const rebuilt = createSession('rebuilt-runtime');
    markSharedGuestSteer(closing.session);

    markSharedGuestSteer(rebuilt.session);
    closing.close();

    expect(isSharedGuestTurnActive('rebuilt-runtime')).toBe(true);
    expect(closing.listenerCount()).toBe(0);
    rebuilt.finishTurn();
    expect(isSharedGuestTurnActive('rebuilt-runtime')).toBe(false);
  });

  it('replaces a mark left over from an earlier turn', () => {
    const mock = createSession('owner-turn-reused');
    markSharedGuestSteer(mock.session);
    mock.startNextTurn();

    markSharedGuestSteer(mock.session);

    expect(isSharedGuestTurnActive('owner-turn-reused')).toBe(true);
    expect(mock.listenerCount()).toBe(2);
    mock.finishTurn();
    expect(mock.listenerCount()).toBe(0);
  });
});

describe('withSharedGuestInput and wasSharedGuestTurn', () => {
  it('scopes guest input provenance across async boundaries for the target session only', async () => {
    expect(isSharedGuestTurnActive('idle-guest-input')).toBe(false);
    await withSharedGuestInput('idle-guest-input', true, async () => {
      expect(isSharedGuestTurnActive('idle-guest-input')).toBe(true);
      expect(isSharedGuestTurnActive('other-owner-session')).toBe(false);
      await Promise.resolve();
      expect(isSharedGuestTurnActive('idle-guest-input')).toBe(true);
    });
    expect(isSharedGuestTurnActive('idle-guest-input')).toBe(false);
    await withSharedGuestInput('idle-guest-input', false, async () => {
      expect(isSharedGuestTurnActive('idle-guest-input')).toBe(false);
    });
  });

  it('recognizes a finished guest turn generation after active status settles', async () => {
    const mock = createSession('ended-guest-turn');
    expect(wasSharedGuestTurn(mock.session, 1)).toBe(false);
    await acceptedGuestSend(mock)({});
    expect(wasSharedGuestTurn(mock.session, 1)).toBe(true);
    mock.finishTurn();
    expect(isSharedGuestTurnActive('ended-guest-turn')).toBe(false);
    expect(wasSharedGuestTurn(mock.session, 1)).toBe(true);
    expect(wasSharedGuestTurn(mock.session, 2)).toBe(false);
  });

  it('matches terminal events by sessionInstanceId and generation after fan-out settles active state', async () => {
    const mock = createSession('terminal-error-guest');
    await acceptedGuestSend(mock)({});
    mock.finishTurn();
    expect(isSharedGuestTurnActive('terminal-error-guest')).toBe(false);
    expect(isSharedGuestTurnEvent('terminal-error-guest', {
      sessionInstanceId: mock.session.instanceId,
      sessionTurnGeneration: 1,
    })).toBe(true);
    expect(isSharedGuestTurnEvent('terminal-error-guest', {
      sessionTurnGeneration: 1,
    })).toBe(true);
    expect(isSharedGuestTurnEvent('terminal-error-guest', {
      sessionInstanceId: 'inst-other',
      sessionTurnGeneration: 1,
    })).toBe(false);
    expect(isSharedGuestTurnEvent('terminal-error-guest', {
      sessionInstanceId: mock.session.instanceId,
      sessionTurnGeneration: 2,
    })).toBe(false);

    const withdrawn = createSession('withdrawn-steer-owner');
    markSharedGuestSteer(withdrawn.session)();
    expect(isSharedGuestTurnEvent('withdrawn-steer-owner', {
      sessionInstanceId: withdrawn.session.instanceId,
      sessionTurnGeneration: 1,
    })).toBe(false);
  });
});
