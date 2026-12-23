import { describe, expect, it } from 'vitest';
import type { AgentEvent, PermissionMode, Session, SessionStatus } from '@cindy/maker-core';

import {
  assertSharedGuestMemoryAllowed,
  canAttachSharedGuestMemoryPolicy,
  canConfirmSharedGuestMemory,
  isSharedGuestMemoryBlocked,
  isSharedGuestMemoryConfirmedForTurn,
  withBlockedSharedGuestMemory,
  withConfirmedSharedGuestMemory,
} from '../sharedGuestMemoryGuard.js';

function createMockSession(id: string, options: {
  modeState?: { mode: PermissionMode | null; generation: number } | null;
  turnPermissionPolicySupported?: boolean;
  unsupportedPermissionModes?: PermissionMode[];
} = {}) {
  let generation = 1;
  let status: SessionStatus = 'active';
  let modeState: { mode: PermissionMode | null; generation: number } | null =
    options.modeState === undefined ? { mode: 'ask', generation: 0 } : options.modeState;
  let terminal: { generation: number; kind: 'none' | 'done' | 'error' } = { generation: 0, kind: 'none' };
  const eventListeners = new Set<(event: AgentEvent) => void>();
  const statusListeners = new Set<(next: SessionStatus) => void>();

  const session = {
    id,
    instanceId: `inst-${id}`,
    capabilities: options.turnPermissionPolicySupported
      ? {
          turnPermissionPolicy: {
            supported: { supported: true },
            unsupportedPermissionModes: options.unsupportedPermissionModes ?? ['bypassPermissions'],
          },
        }
      : {},
    get stablePermissionModeState() {
      return modeState;
    },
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
    setModeState(next: { mode: PermissionMode | null; generation: number } | null) {
      modeState = next;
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

  it('tracks confirmed guest memory per live session instance and fails closed when mode becomes unsupported', async () => {
    const first = createMockSession('shared-guest-confirmed', {
      modeState: { mode: 'auto', generation: 0 },
      turnPermissionPolicySupported: true,
      unsupportedPermissionModes: ['acceptEdits', 'bypassPermissions'],
    });
    const rebuilt = createMockSession('shared-guest-confirmed', {
      modeState: { mode: 'auto', generation: 0 },
      turnPermissionPolicySupported: true,
      unsupportedPermissionModes: ['acceptEdits', 'bypassPermissions'],
    });

    expect(canAttachSharedGuestMemoryPolicy(first.session)).toBe(true);
    expect(canConfirmSharedGuestMemory(first.session)).toBe(true);
    expect(isSharedGuestMemoryConfirmedForTurn(first.session)).toBe(false);
    expect(isSharedGuestMemoryBlocked('shared-guest-confirmed')).toBe(false);

    await withConfirmedSharedGuestMemory(first.session, async (opts) => {
      await opts.afterTurnReserved?.();
      expect(isSharedGuestMemoryConfirmedForTurn(first.session)).toBe(true);
      expect(isSharedGuestMemoryBlocked('shared-guest-confirmed')).toBe(false);
      return { accepted: true };
    })({});

    expect(isSharedGuestMemoryConfirmedForTurn(first.session)).toBe(true);
    expect(isSharedGuestMemoryBlocked('shared-guest-confirmed')).toBe(false);
    expect(isSharedGuestMemoryConfirmedForTurn(rebuilt.session)).toBe(false);

    first.setModeState({ mode: null, generation: 0 });
    expect(canAttachSharedGuestMemoryPolicy(first.session)).toBe(true);
    expect(canConfirmSharedGuestMemory(first.session)).toBe(true);
    expect(isSharedGuestMemoryConfirmedForTurn(first.session)).toBe(true);
    expect(isSharedGuestMemoryBlocked('shared-guest-confirmed')).toBe(false);

    first.setModeState(null);
    expect(canAttachSharedGuestMemoryPolicy(first.session)).toBe(true);
    expect(canConfirmSharedGuestMemory(first.session)).toBe(false);
    expect(isSharedGuestMemoryConfirmedForTurn(first.session)).toBe(false);
    expect(isSharedGuestMemoryBlocked('shared-guest-confirmed')).toBe(true);
    expect(() => assertSharedGuestMemoryAllowed('shared-guest-confirmed')).toThrow(/owner confirmation/i);

    for (const unsupportedMode of ['bypassPermissions', 'acceptEdits'] as const) {
      first.setModeState({ mode: unsupportedMode, generation: 1 });
      expect(canAttachSharedGuestMemoryPolicy(first.session)).toBe(false);
      expect(canConfirmSharedGuestMemory(first.session)).toBe(false);
      expect(isSharedGuestMemoryConfirmedForTurn(first.session)).toBe(false);
      expect(isSharedGuestMemoryBlocked('shared-guest-confirmed')).toBe(true);
      expect(() => assertSharedGuestMemoryAllowed('shared-guest-confirmed')).toThrow(/owner confirmation/i);
    }

    first.setModeState({ mode: 'ask', generation: 2 });
    expect(isSharedGuestMemoryConfirmedForTurn(first.session)).toBe(true);
    expect(isSharedGuestMemoryBlocked('shared-guest-confirmed')).toBe(false);

    first.setModeState({ mode: 'bypassPermissions', generation: 3 });
    expect(isSharedGuestMemoryBlocked('shared-guest-confirmed')).toBe(true);
    first.emitDone();
    expect(isSharedGuestMemoryConfirmedForTurn(first.session)).toBe(false);
    expect(isSharedGuestMemoryBlocked('shared-guest-confirmed')).toBe(false);
  });
});
