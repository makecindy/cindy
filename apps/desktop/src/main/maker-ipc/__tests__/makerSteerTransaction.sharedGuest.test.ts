import { describe, expect, it, vi } from 'vitest';
import { createMakerSteerTransaction, type MakerSteerTransactionDeps } from '../makerSteerTransaction.js';
import { createWireNoteMemory } from '../wireNoteMemory.js';
import { isSharedGuestTurnActive } from '../../maker-host/sharedGuestTurnRegistry.js';

const guestAuthor = { deviceId: 'guest-device', name: 'Guest' };

function setup(sessionId: string, steer: () => Promise<void>, options: {
  generation?: () => number;
  consume?: () => void;
} = {}) {
  const session = {
    id: sessionId,
    instanceId: `inst-${sessionId}`,
    agentKind: 'codex',
    capabilities: { sameTurnSteer: { supported: true } },
    getStatus: () => 'active',
    isTurnRunning: () => true,
    getTurnGeneration: options.generation ?? (() => 1),
    getObservedCurrentTurnTerminal: () => ({ generation: 0, kind: 'none' }),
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
  return createMakerSteerTransaction(deps);
}

describe('guest steer into a running shared session turn', () => {
  it('puts the running turn under the guest rules before the steer reaches the Agent', async () => {
    let seenDuringSteer: boolean | undefined;
    const steer = setup('shared-owner-turn', async () => {
      seenDuringSteer = isSharedGuestTurnActive('shared-owner-turn');
    });

    await steer('shared-owner-turn', '帮我给另一个任务发消息', { sharedTaskAuthor: guestAuthor } as never);

    expect(seenDuringSteer).toBe(true);
    expect(isSharedGuestTurnActive('shared-owner-turn')).toBe(true);
  });

  it('leaves the owner turn alone when the owner steers', async () => {
    const steer = setup('owner-steer', async () => undefined);

    await steer('owner-steer', '继续', {});

    expect(isSharedGuestTurnActive('owner-steer')).toBe(false);
  });

  it.each([
    'Codex turn/steer did not acknowledge within 10000ms',
    'Codex steer cancelled before acceptance; delivery uncertain (request already dispatched)',
    'ACP steering delivery uncertain',
  ])('keeps the guest restriction until the turn changes after %s', async (message) => {
    const id = 'uncertain-' + message;
    let generation = 1;
    const steer = setup(id, async () => { throw new Error(message); }, { generation: () => generation });

    await expect(steer(id, '插一句', { sharedTaskAuthor: guestAuthor })).rejects.toThrow(message);
    expect(isSharedGuestTurnActive(id)).toBe(true);
    generation++;
    expect(isSharedGuestTurnActive(id)).toBe(false);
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
    generation++;
    expect(isSharedGuestTurnActive(id)).toBe(false);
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
    generation++;
    expect(isSharedGuestTurnActive(id)).toBe(false);
  });

  it('withdraws the guest mark when the steer could not be delivered', async () => {
    const steer = setup('guest-steer-failed', async () => {
      throw new Error('input queue is closed');
    });

    await expect(steer('guest-steer-failed', '插一句', { sharedTaskAuthor: guestAuthor } as never)).rejects.toThrow();

    expect(isSharedGuestTurnActive('guest-steer-failed')).toBe(false);
  });
});
