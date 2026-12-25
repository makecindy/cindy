import { describe, expect, it, vi } from 'vitest';
import { createMakerSteerTransaction, type MakerSteerTransactionDeps } from '../makerSteerTransaction.js';
import { createWireNoteMemory } from '../wireNoteMemory.js';
import {
  assertSharedGuestMemoryAllowed,
  isSharedGuestMemoryBlocked,
  withBlockedSharedGuestMemory,
  withConfirmedSharedGuestMemory,
} from '../../maker-host/sharedGuestMemoryGuard.js';
import { isSharedGuestTurnActive } from '../../maker-host/sharedGuestTurnRegistry.js';

const guestAuthor = { deviceId: 'guest-device', name: 'Guest' };

function setup(sessionId: string, steer: () => Promise<void>, options: {
  agentKind?: 'codex' | 'pi';
  generation?: () => number;
  consume?: () => void;
  permissionMode?: () => 'ask' | 'auto' | 'acceptEdits' | 'bypassPermissions' | null;
  turnPermissionPolicySupported?: boolean;
  unsupportedPermissionModes?: Array<'acceptEdits' | 'bypassPermissions'>;
} = {}) {
  const session = {
    id: sessionId,
    instanceId: `inst-${sessionId}`,
    agentKind: options.agentKind ?? 'codex',
    capabilities: {
      sameTurnSteer: { supported: true },
      ...(options.turnPermissionPolicySupported
        ? {
            turnPermissionPolicy: {
              supported: { supported: true },
              unsupportedPermissionModes: options.unsupportedPermissionModes ?? ['bypassPermissions'],
            },
          }
        : {}),
    },
    get stablePermissionModeState() {
      const mode = options.permissionMode?.();
      if (mode === undefined || mode === null) return null;
      return { mode, generation: 0 };
    },
    getStatus: () => 'active' as const,
    isTurnRunning: () => true,
    getTurnGeneration: options.generation ?? (() => 1),
    getObservedCurrentTurnTerminal: () => ({ generation: 0, kind: 'none' as const }),
    onEvent: () => () => {},
    onStatusChange: () => () => {},
    steer: vi.fn(steer),
  };
  const deps: MakerSteerTransactionDeps = {
    maker: {
      getSession: () => session as never,
      getSessionMeta: async () => ({ title: 't' }),
    },
    assertInputAllowed: async () => undefined,
    assertInputCurrent: () => undefined,
    prepareUserMessageForAgent: async (_id, message) => message as never,
    readReplyQuoteNote: async () => null,
    readAutoReviewHistory: async () => [],
    readSessionSource: async () => null,
    getHostSourceDevice: () => ({ deviceId: 'mac-1', name: 'Mac' }),
    getResolvedMainLocale: () => 'zh-CN',
    getMainClassicalStyle: () => 'plain',
    wireNoteMemory: createWireNoteMemory(),
    inputHandoffSteerNote: () => null,
    inputHandoffNoteDelivered: () => undefined,
    mcpAppModelContext: async () => ({ text: '', assertCurrent: async () => {}, consume: options.consume ?? (() => {}) }),
    publishUiSessionIntervention: () => undefined,
    log: { info: () => undefined, warn: () => undefined, debug: () => undefined },
  };
  return Object.assign(createMakerSteerTransaction(deps), { session });
}

describe('guest steer into a running shared session turn', () => {
  it('puts the running turn under the guest rules before the steer reaches the Agent', async () => {
    let seenDuringSteer: boolean | undefined;
    let memoryBlockedDuringSteer: boolean | undefined;
    let generation = 1;
    const steer = setup('shared-owner-turn', async () => {
      seenDuringSteer = isSharedGuestTurnActive('shared-owner-turn');
      memoryBlockedDuringSteer = isSharedGuestMemoryBlocked('shared-owner-turn');
    }, { generation: () => generation });

    await steer('shared-owner-turn', '帮我给另一个任务发消息', { sharedTaskAuthor: guestAuthor } as never);

    expect(seenDuringSteer).toBe(true);
    expect(memoryBlockedDuringSteer).toBe(true);
    expect(isSharedGuestTurnActive('shared-owner-turn')).toBe(true);
    expect(isSharedGuestMemoryBlocked('shared-owner-turn')).toBe(true);
    expect(() => assertSharedGuestMemoryAllowed('shared-owner-turn')).toThrow(/owner confirmation/i);
    generation++;
    expect(isSharedGuestTurnActive('shared-owner-turn')).toBe(false);
    expect(isSharedGuestMemoryBlocked('shared-owner-turn')).toBe(false);
  });

  it('leaves the owner turn alone when the owner steers', async () => {
    const steer = setup('owner-steer', async () => undefined);

    await steer('owner-steer', '继续', {});

    expect(isSharedGuestTurnActive('owner-steer')).toBe(false);
    expect(isSharedGuestMemoryBlocked('owner-steer')).toBe(false);
  });

  it.each([
    'Codex turn/steer did not acknowledge within 10000ms',
    'Codex steer cancelled before acceptance; delivery uncertain (request already dispatched)',
    'ACP steering delivery uncertain',
    'pi rpc timeout after 30000ms: steer',
    'pi rpc timeout after 15000ms: prompt',
  ])('keeps the guest restriction until the turn changes after %s', async (message) => {
    const id = 'uncertain-' + message;
    let generation = 1;
    const steer = setup(id, async () => { throw new Error(message); }, { generation: () => generation });

    await expect(steer(id, '插一句', { sharedTaskAuthor: guestAuthor })).rejects.toThrow(message);
    expect(isSharedGuestTurnActive(id)).toBe(true);
    expect(isSharedGuestMemoryBlocked(id)).toBe(true);
    generation++;
    expect(isSharedGuestTurnActive(id)).toBe(false);
    expect(isSharedGuestMemoryBlocked(id)).toBe(false);
  });

  it.each(['steer', 'prompt'])('keeps a timed out Pi %s restricted when a concurrent steer is rejected', async commandType => {
    const id = 'guest-pi-overlap-' + commandType;
    let generation = 1;
    let first = true;
    const steer = setup(id, async () => {
      if (!first) throw Object.assign(new Error('RPC timeout'), { code: 'PI_RPC_TIMEOUT', commandType });
      first = false;
      await expect(steer(id, '第二条', { sharedTaskAuthor: guestAuthor })).rejects.toThrow('RPC timeout');
      throw new Error('pi steer rejected: busy');
    }, { agentKind: 'pi', generation: () => generation });

    await expect(steer(id, '第一条', { sharedTaskAuthor: guestAuthor })).rejects.toThrow('pi steer rejected');
    expect(isSharedGuestTurnActive(id)).toBe(true);
    expect(isSharedGuestMemoryBlocked(id)).toBe(true);
    generation++;
    expect(isSharedGuestTurnActive(id)).toBe(false);
    expect(isSharedGuestMemoryBlocked(id)).toBe(false);
  });

  it.each([
    Object.assign(new Error('pi rpc timeout after 30000ms: get_state'), { code: 'PI_RPC_TIMEOUT', commandType: 'get_state' }),
    new Error('pi rpc timeout after 30000ms: steer_extra'),
    new Error('pi prompt rejected: pi rpc timeout after 30000ms: prompt'),
    new Error('pi steer cancelled before acceptance'),
  ])('releases the guest restriction after a definite Pi failure: $message', async error => {
    const id = 'guest-pi-failed-' + error.message;
    const steer = setup(id, async () => { throw error; }, { agentKind: 'pi' });

    await expect(steer(id, '插一句', { sharedTaskAuthor: guestAuthor })).rejects.toThrow(error.message);
    expect(isSharedGuestTurnActive(id)).toBe(false);
    expect(isSharedGuestMemoryBlocked(id)).toBe(false);
  });

  it('keeps an accepted guest steer marked if a later hook fails', async () => {
    const id = 'guest-after-accept';
    let generation = 1;
    const steer = setup(id, async () => undefined, {
      generation: () => generation,
      consume: () => { throw new Error('consume failed'); },
    });

    await expect(steer(id, '插一句', { sharedTaskAuthor: guestAuthor })).rejects.toThrow('consume failed');
    expect(isSharedGuestTurnActive(id)).toBe(true);
    expect(isSharedGuestMemoryBlocked(id)).toBe(true);
    generation++;
    expect(isSharedGuestTurnActive(id)).toBe(false);
    expect(isSharedGuestMemoryBlocked(id)).toBe(false);
  });

  it('keeps a second guest steer marked if the first is rejected after it', async () => {
    const id = 'guest-steer-overlap';
    let generation = 1;
    let first = true;
    const steer = setup(id, async () => {
      if (!first) return;
      first = false;
      await steer(id, '第二条', { sharedTaskAuthor: guestAuthor });
      throw new Error('input queue is closed');
    }, { generation: () => generation });

    await expect(steer(id, '第一条', { sharedTaskAuthor: guestAuthor })).rejects.toThrow('input queue is closed');
    expect(isSharedGuestTurnActive(id)).toBe(true);
    expect(isSharedGuestMemoryBlocked(id)).toBe(true);
    generation++;
    expect(isSharedGuestTurnActive(id)).toBe(false);
    expect(isSharedGuestMemoryBlocked(id)).toBe(false);
  });

  it('withdraws the guest mark when the steer could not be delivered', async () => {
    const steer = setup('guest-steer-failed', async () => {
      throw new Error('input queue is closed');
    });

    await expect(steer('guest-steer-failed', '插一句', { sharedTaskAuthor: guestAuthor } as never)).rejects.toThrow();

    expect(isSharedGuestTurnActive('guest-steer-failed')).toBe(false);
    expect(isSharedGuestMemoryBlocked('guest-steer-failed')).toBe(false);
  });

  it('keeps a guest turn memory-blocked when a later guest steer into it fails', async () => {
    const id = 'guest-blocked-steer-failed';
    let generation = 1;
    const steer = setup(id, async () => {
      throw new Error('input queue is closed');
    }, { generation: () => generation });
    await withBlockedSharedGuestMemory(steer.session as never, async (opts) => {
      await opts.afterTurnReserved?.();
      return { accepted: true };
    });

    await expect(steer(id, '插一句', { sharedTaskAuthor: guestAuthor })).rejects.toThrow('input queue is closed');
    expect(isSharedGuestMemoryBlocked(id)).toBe(true);
    generation++;
    expect(isSharedGuestMemoryBlocked(id)).toBe(false);
  });

  it('keeps owner-confirmation memory policy active when a guest steers into a confirmed guest turn', async () => {
    const id = 'guest-confirmed-steer';
    let generation = 1;
    let mode: 'ask' | 'auto' | 'acceptEdits' | 'bypassPermissions' | null = 'auto';
    const steer = setup(id, async () => undefined, {
      generation: () => generation,
      permissionMode: () => mode,
      turnPermissionPolicySupported: true,
    });
    await withConfirmedSharedGuestMemory(steer.session as never, async (opts) => {
      await opts.afterTurnReserved?.();
      return { accepted: true };
    })({});

    await steer(id, '顺便查一下记忆', { sharedTaskAuthor: guestAuthor });
    expect(isSharedGuestTurnActive(id)).toBe(true);
    expect(isSharedGuestMemoryBlocked(id)).toBe(false);

    generation++;
    await steer(id, '新房主回合里再读记忆', { sharedTaskAuthor: guestAuthor });
    expect(isSharedGuestMemoryBlocked(id)).toBe(true);
    generation++;
    expect(isSharedGuestMemoryBlocked(id)).toBe(false);
  });

  it('keeps owner confirmation active when a guest steers into a confirmed turn with default unset mode', async () => {
    const id = 'guest-confirmed-default-mode-steer';
    let generation = 1;
    const steer = setup(id, async () => undefined, {
      generation: () => generation,
      turnPermissionPolicySupported: true,
    });
    Object.defineProperty(steer.session, 'stablePermissionModeState', {
      configurable: true,
      get: () => ({ mode: null, generation: 0 }),
    });
    await withConfirmedSharedGuestMemory(steer.session as never, async (opts) => {
      await opts.afterTurnReserved?.();
      return { accepted: true };
    })({});

    await steer(id, '继续处理', { sharedTaskAuthor: guestAuthor });
    expect(isSharedGuestTurnActive(id)).toBe(true);
    expect(isSharedGuestMemoryBlocked(id)).toBe(false);
    generation++;
    expect(isSharedGuestTurnActive(id)).toBe(false);
  });

  it.each(['bypassPermissions', 'acceptEdits', null] as const)(
    'blocks memory fail-closed when a confirmed guest turn switches to mode %s before or after guest steer',
    async switchedMode => {
      const beforeId = `guest-confirmed-mode-before-${String(switchedMode)}`;
      let beforeGen = 1;
      let beforeMode: 'ask' | 'auto' | 'acceptEdits' | 'bypassPermissions' | null = 'ask';
      const steerBefore = setup(beforeId, async () => undefined, {
        generation: () => beforeGen,
        permissionMode: () => beforeMode,
        turnPermissionPolicySupported: true,
        unsupportedPermissionModes: ['acceptEdits', 'bypassPermissions'],
      });
      await withConfirmedSharedGuestMemory(steerBefore.session as never, async (opts) => {
        await opts.afterTurnReserved?.();
        return { accepted: true };
      })({});

      beforeMode = switchedMode;
      await steerBefore(beforeId, '插一句读记忆', { sharedTaskAuthor: guestAuthor });
      expect(isSharedGuestMemoryBlocked(beforeId)).toBe(true);
      expect(() => assertSharedGuestMemoryAllowed(beforeId)).toThrow(/owner confirmation/i);
      beforeGen++;
      expect(isSharedGuestMemoryBlocked(beforeId)).toBe(false);

      const afterId = `guest-confirmed-mode-after-${String(switchedMode)}`;
      let afterGen = 1;
      let afterMode: 'ask' | 'auto' | 'acceptEdits' | 'bypassPermissions' | null = 'auto';
      const steerAfter = setup(afterId, async () => undefined, {
        generation: () => afterGen,
        permissionMode: () => afterMode,
        turnPermissionPolicySupported: true,
        unsupportedPermissionModes: ['acceptEdits', 'bypassPermissions'],
      });
      await withConfirmedSharedGuestMemory(steerAfter.session as never, async (opts) => {
        await opts.afterTurnReserved?.();
        return { accepted: true };
      })({});

      await steerAfter(afterId, '先插话再切权限', { sharedTaskAuthor: guestAuthor });
      expect(isSharedGuestMemoryBlocked(afterId)).toBe(false);

      afterMode = switchedMode;
      expect(isSharedGuestMemoryBlocked(afterId)).toBe(true);
      expect(() => assertSharedGuestMemoryAllowed(afterId)).toThrow(/owner confirmation/i);
      afterGen++;
      expect(isSharedGuestMemoryBlocked(afterId)).toBe(false);
    },
  );
});
