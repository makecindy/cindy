import { describe, expect, it } from 'vitest';
import type { AgentEvent, Session, SessionStatus } from '@cindy/maker-core';

import {
  assertSharedGuestMemoryAllowed,
  isSharedGuestMemoryBlocked,
  withBlockedSharedGuestMemory,
} from '../sharedGuestMemoryGuard.js';

function createMockSession(id: string) {
  let generation = 1;
  let status: SessionStatus = 'active';
  let terminal: { generation: number; kind: 'none' | 'done' | 'error' } = { generation: 0, kind: 'none' };
  const eventListeners = new Set<(event: AgentEvent) => void>();
  const statusListeners = new Set<(next: SessionStatus) => void>();

  const session = {
    id,
    instanceId: `inst-${id}`,
    getStatus: () => status,
    getTurnGeneration: () => generation,
    getObservedCurrentTurnTerminal: () => terminal,
    onEvent: (fn: (event: AgentEvent) => void) => {
      eventListeners.add(fn);
      return () => eventListeners.delete(fn);
    },
    onStatusChange: (fn: (next: SessionStatus) => void) => {
      statusListeners.add(fn);
      return () => statusListeners.delete(fn);
    },
  } as unknown as Session;

  return {
    session,
    advanceGeneration() {
      generation += 1;
    },
    emitDone() {
      terminal = { generation, kind: 'done' };
      const event = {
        type: 'done',
        source: 'claude-code',
        sessionInstanceId: session.instanceId,
        sessionTurnGeneration: generation,
        data: {},
      } as unknown as AgentEvent;
      for (const fn of [...eventListeners]) fn(event);
    },
    setStatus(next: SessionStatus) {
      status = next;
      for (const fn of [...statusListeners]) fn(next);
    },
  };
}

describe('sharedGuestMemoryGuard', () => {
  it('blocks cindy_memory during an unguarded guest turn and releases on terminal done event', async () => {
    const mock = createMockSession('shared-guest-1');
    expect(isSharedGuestMemoryBlocked('shared-guest-1')).toBe(false);

    const res = await withBlockedSharedGuestMemory(mock.session, async (opts) => {
      await opts.afterTurnReserved?.();
      expect(isSharedGuestMemoryBlocked('shared-guest-1')).toBe(true);
      expect(() => assertSharedGuestMemoryAllowed('shared-guest-1')).toThrow(/owner confirmation/i);
      return { accepted: true };
    });
    expect(res.accepted).toBe(true);
    expect(isSharedGuestMemoryBlocked('shared-guest-1')).toBe(true);

    mock.emitDone();
    expect(isSharedGuestMemoryBlocked('shared-guest-1')).toBe(false);
    expect(() => assertSharedGuestMemoryAllowed('shared-guest-1')).not.toThrow();
  });

  it('releases immediately when send is rejected, not accepted, closed, or superseded by a newer turn', async () => {
    const mock = createMockSession('shared-guest-2');

    await withBlockedSharedGuestMemory(mock.session, async (opts) => {
      await opts.afterTurnReserved?.();
      expect(isSharedGuestMemoryBlocked('shared-guest-2')).toBe(true);
      return { accepted: false, reason: 'cancelled-before-dispatch' };
    });
    expect(isSharedGuestMemoryBlocked('shared-guest-2')).toBe(false);

    await expect(
      withBlockedSharedGuestMemory(mock.session, async (opts) => {
        await opts.afterTurnReserved?.();
        expect(isSharedGuestMemoryBlocked('shared-guest-2')).toBe(true);
        throw new Error('dispatch failed');
      }),
    ).rejects.toThrow('dispatch failed');
    expect(isSharedGuestMemoryBlocked('shared-guest-2')).toBe(false);

    await withBlockedSharedGuestMemory(mock.session, async (opts) => {
      await opts.afterTurnReserved?.();
      return { accepted: true };
    });
    expect(isSharedGuestMemoryBlocked('shared-guest-2')).toBe(true);
    mock.advanceGeneration();
    expect(isSharedGuestMemoryBlocked('shared-guest-2')).toBe(false);

    await withBlockedSharedGuestMemory(mock.session, async (opts) => {
      await opts.afterTurnReserved?.();
      return { accepted: true };
    });
    expect(isSharedGuestMemoryBlocked('shared-guest-2')).toBe(true);
    mock.setStatus('closed');
    expect(isSharedGuestMemoryBlocked('shared-guest-2')).toBe(false);
  });
});
