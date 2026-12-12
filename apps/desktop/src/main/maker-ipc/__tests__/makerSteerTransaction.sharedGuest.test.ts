import { describe, expect, it, vi } from 'vitest';
import { createMakerSteerTransaction, type MakerSteerTransactionDeps } from '../makerSteerTransaction.js';
import { createWireNoteMemory } from '../wireNoteMemory.js';
import { isSharedGuestTurnActive } from '../../maker-host/sharedGuestTurnRegistry.js';

const guestAuthor = { deviceId: 'guest-device', name: 'Guest' };

function setup(sessionId: string, steer: () => Promise<void>) {
  const session = {
    id: sessionId,
    instanceId: `inst-${sessionId}`,
    agentKind: 'codex',
    capabilities: { sameTurnSteer: { supported: true } },
    getStatus: () => 'active',
    isTurnRunning: () => true,
    getTurnGeneration: () => 1,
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
    mcpAppModelContext: async () => ({ text: '', assertCurrent: async () => {}, consume: () => {} }),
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

  it('withdraws the guest mark when the steer could not be delivered', async () => {
    const steer = setup('guest-steer-failed', async () => {
      throw new Error('input queue is closed');
    });

    await expect(steer('guest-steer-failed', '插一句', { sharedTaskAuthor: guestAuthor } as never)).rejects.toThrow();

    expect(isSharedGuestTurnActive('guest-steer-failed')).toBe(false);
  });
});
