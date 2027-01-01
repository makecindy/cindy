import { describe, expect, it, vi } from 'vitest';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { AgentInputCoordinator } from '../agent-input-coordinator.js';
import { createMakerSteerTransaction, type MakerSteerTransactionDeps } from '../makerSteerTransaction.js';
import { stripMainOnlySendOpts } from '../mobileClientPromptNote.js';
import { createWireNoteMemory } from '../wireNoteMemory.js';

const TRIGGER = '[UI_ACTION_TRIGGER]';

function setup() {
  const session = {
    id: 'session-1',
    agentKind: 'codex',
    capabilities: { sameTurnSteer: { supported: true } },
    isTurnRunning: () => true,
    getTurnGeneration: () => 1,
    steer: vi.fn<(message: unknown, opts?: { executionActor?: unknown }) => Promise<void>>(async () => undefined),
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
  const steerToAgent = createMakerSteerTransaction(deps);
  const coordinator = new AgentInputCoordinator({
    isTurnRunning: () => true, hasPendingInteraction: () => false, getAgentKind: () => 'codex',
    getTurnSessionIdentity: () => session, getTurnGeneration: session.getTurnGeneration,
    getSdkSessionId: async () => undefined, emitProjection: vi.fn(), touchUserSend: async () => {},
    closeSessionForRebuild: async () => {},
    sendToAgent: vi.fn(), abortSession: vi.fn(), createUserMessage: vi.fn(), steerToAgent,
  });
  const delivered = () => {
    expect(session.steer).toHaveBeenCalledOnce();
    const [message, opts] = session.steer.mock.calls[0]!;
    return { actor: opts?.executionActor, wire: JSON.stringify(message) };
  };
  return {
    steerToAgent,
    delivered,
    async steerItem(text: string, source: Partial<AgentInputQueuedMessage>) {
      await expect(coordinator.steer('session-1', {
        clientId: 'input-1', text, persistedContent: text, workingDir: '/', model: 'model', effort: 'medium',
        permissionMode: 'default',
        chatMessage: { clientId: 'input-1', content: text, role: 'user', createdAt: new Date(0).toISOString() },
        createOpts: { agentKind: 'codex', model: 'model', workingDir: '/' },
        ...source,
      })).resolves.toBe(true);
      return delivered();
    },
  };
}

const scheduler = { kind: 'scheduler' as const, scheduleId: 's-1', scheduleName: 'Nightly' };
const fromTask = { kind: 'session' as const, senderSessionId: 'sender', displayText: 'hello' };

describe('execution actor of steered input', () => {
  it.each([
    ['plain text', 'hello', {}],
    ['a synthetic trigger', `${TRIGGER}hello`, {}],
    ['a trigger claimed by the phone', `${TRIGGER}hello`, { fromMobileClient: true }],
    ['a plugin-relayed trigger', `${TRIGGER}hello`, { sourcePlugin: { pluginId: 'p' } }],
  ] as const)('keeps a peer inbox guest a guest for %s', async (_label, text, source) => {
    const { actor } = await setup().steerItem(text, { peerInbox: { messageId: 'peer-1' }, ...source });
    expect(actor).toEqual({ version: 1, kind: 'guest', surface: 'peer-inbox' });
  });

  it.each([
    ['plugin', { sourcePlugin: { pluginId: 'p' } }, 'plugin-task'],
    ['scheduler', { origin: scheduler }, 'scheduler'],
    ['Orca worker', { origin: { kind: 'orca', senderLabel: 'Worker' } }, 'session-handoff'],
    ['unverified request from another task',
      { origin: fromTask, autoReviewUserText: { kind: 'agent-request' } }, 'session-handoff'],
    ['receipt-less delivery from another task', { origin: fromTask }, 'session-handoff'],
  ] as const)('attributes a steered %s message to automation however it is marked', async (_label, source, surface) => {
    for (const [text, marker] of [
      ['hello', {}],
      [`${TRIGGER}hello`, {}],
      [`  ${TRIGGER}hello`, {}],
      [`${TRIGGER}hello`, { agentOmitsTriggerPrefix: true }],
    ] as const) {
      const { actor } = await setup().steerItem(text, { ...source, ...marker } as Partial<AgentInputQueuedMessage>);
      expect(actor).toEqual({ version: 1, kind: 'automation', surface });
    }
  });

  it.each([
    ['nothing else', {}, 'session-handoff'],
    ['a plugin source', { sourcePlugin: { pluginId: 'p' } }, 'session-handoff'],
    ['a scheduler origin', { origin: scheduler }, 'scheduler'],
  ] as const)('attributes an automatic resume with %s to automation', async (_label, source, surface) => {
    const { actor } = await setup().steerItem('hello', { autoResume: true, ...source });
    expect(actor).toEqual({ version: 1, kind: 'automation', surface });
  });

  it.each([
    ['plugin', { sourcePlugin: { pluginId: 'p' } }],
    ['other task', { origin: fromTask }],
  ] as const)('notes the %s source on ordinary steers only', async (_label, source) => {
    expect((await setup().steerItem('hello', source)).wire).toContain('[消息来源]');
    expect((await setup().steerItem(`${TRIGGER}hello`, source)).wire).not.toContain('[消息来源]');
    expect((await setup().steerItem('hello', { ...source, autoResume: true })).wire).not.toContain('[消息来源]');
  });

  it.each([
    ['desktop', {}],
    ['mobile', { fromMobileClient: true }],
  ] as const)('still attributes the owner on %s to the owner', async (surface, source) => {
    for (const text of ['hello', `${TRIGGER}hello`]) {
      const { actor } = await setup().steerItem(text, source);
      expect(actor).toEqual({ version: 1, kind: 'owner', surface });
    }
  });

  it('attributes a direct steer without queue metadata to the owner', async () => {
    const { steerToAgent, delivered } = setup();
    await steerToAgent('session-1', 'hello', stripMainOnlySendOpts({ sourcePlugin: { pluginId: 'p' } }));
    expect(delivered().actor).toEqual({ version: 1, kind: 'owner', surface: 'desktop' });
  });
});
