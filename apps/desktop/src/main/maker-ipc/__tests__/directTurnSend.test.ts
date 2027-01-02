import { describe, expect, it, vi } from 'vitest';
import type { SessionSendOptions, SessionSendResult, UserMessage } from '@cindy/maker-core';
import { peerSourcePlugin } from '@cindy/maker-shared/message-source';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { AgentInputCoordinator } from '../agent-input-coordinator.js';
import { orcaWorkerReadyInput, sendDirectTurn, type DirectTurnInput } from '../directTurnSend.js';
import { readTaskActionInput } from '../taskActionInput.js';

const id = 'target';
const message: UserMessage = { type: 'user', content: 'hello' };
const session = { kind: 'session' as const, senderSessionId: 'sender', displayText: 'hello' };

function setup() {
  let generation = 0;
  let running = false;
  let terminal: { kind: 'none' | 'done' | 'error'; generation?: number } = { kind: 'none' };
  let outcome: SessionSendResult | Error = { accepted: true };
  const sent: SessionSendOptions[] = [];
  const runtime = {
    id,
    instanceId: 'live',
    isTurnRunning: () => running,
    getTurnGeneration: () => generation,
    async send(_message: UserMessage, opts?: SessionSendOptions): Promise<SessionSendResult> {
      sent.push(opts!);
      generation += 1;
      running = true;
      terminal = { kind: 'none' };
      await opts?.onAccepted?.();
      opts?.onDispatching?.();
      if (outcome instanceof Error || !outcome.accepted) generation -= 1;
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  };
  let current: object | null = runtime;
  const coordinator = new AgentInputCoordinator({
    closeSessionForRebuild: async () => {}, sendToAgent: vi.fn(), steerToAgent: async () => {},
    abortSession: async () => {}, createUserMessage: vi.fn(), touchUserSend: async () => {}, emitProjection: () => {},
    isTurnRunning: () => true, isLiveTurnRunning: () => running, hasPendingInteraction: () => false, getAgentKind: () => 'acp',
    getSdkSessionId: async () => 'native', getTurnSessionIdentity: () => current,
    getTurnGeneration: () => generation, getObservedCurrentTurnTerminal: () => terminal,
  });
  return {
    coordinator, runtime, sent,
    send: (input: Partial<DirectTurnInput> = {}, opts: SessionSendOptions = {}) =>
      sendDirectTurn(coordinator, runtime, message, { clientId: 'direct', origin: session, ...input }, opts),
    scoped: () => coordinator.isActiveInputAccountScoped(id),
    key: () => readTaskActionInput(id, () => runtime as never, coordinator).key,
    end: (type: 'done' | 'error') => coordinator.onTurnEvent(id, type, undefined, undefined,
      { sessionInstanceId: 'live', sessionTurnGeneration: generation }),
    observe: (kind: 'done' | 'error') => { terminal = { kind, generation }; },
    goIdle: () => { running = false; },
    nextTurn: () => { generation += 1; },
    replaceRuntime: () => { current = { instanceId: 'replacement' }; },
    answer: (next: SessionSendResult | Error) => { outcome = next; },
  };
}

describe('direct turn input', () => {
  it.each<[string, Partial<DirectTurnInput>, object]>([
    ['another task', { autoReviewUserText: { kind: 'agent-request' } }, { kind: 'automation', surface: 'session-handoff' }],
    ['another task without a receipt', {}, { kind: 'automation', surface: 'session-handoff' }],
    ['the host after an input handoff', { clientId: 'input-handoff-result:request', origin: undefined },
      { kind: 'automation', surface: 'session-handoff' }],
    ['an Orca worker start', orcaWorkerReadyInput(id), { kind: 'automation', surface: 'session-handoff' }],
    ['a schedule', { origin: { kind: 'scheduler', scheduleId: 's', scheduleName: 'S' }, autoReviewUserText: { kind: 'agent-request' } },
      { kind: 'automation', surface: 'scheduler' }],
    ['a plugin', { origin: undefined, sourcePlugin: { pluginId: 'p' } }, { kind: 'automation', surface: 'plugin-task' }],
    ['the owner', { origin: undefined, autoReviewUserText: 'hello' }, { kind: 'owner', surface: 'desktop' }],
  ])('keeps account scope for %s and names the actor', async (_label, input, actor) => {
    const h = setup();
    await h.send(input);
    expect(h.sent[0]?.executionActor).toEqual({ version: 1, ...actor });
    expect(h.scoped()).toBe(true);
  });

  const sharedTaskAuthor: AgentInputQueuedMessage['sharedTaskAuthor'] =
    { sharedTaskId: 't', sessionId: id, memberId: 'm', accountId: 'guest', displayName: 'Guest' };
  it.each<[string, Partial<DirectTurnInput>, object]>([
    ['a shared-task guest', { sharedTaskAuthor }, { kind: 'guest', surface: 'shared-task' }],
    ['a peer inbox message', { peerInbox: { messageId: 'peer' } }, { kind: 'guest', surface: 'peer-inbox' }],
    ['a Feishu guest', { feishuGuestScope: 'mutating' }, { kind: 'guest' }],
    ['a channel guest', { channelGuestInput: true }, { kind: 'guest' }],
    ['a plugin chat guest', { sourcePlugin: { pluginId: 'p',
      relay: { platform: 'wechat', chatType: 'group', sender: { id: 'g', name: 'Guest', isOwner: false } } } },
    { kind: 'automation', surface: 'plugin-task' }],
    ['a peer plugin', { sourcePlugin: peerSourcePlugin('actor', 'Other Cindy') }, { kind: 'automation', surface: 'plugin-task' }],
  ])('never gives account scope to %s', async (_label, input, actor) => {
    const h = setup();
    await h.send(input);
    expect(h.sent[0]?.executionActor).toMatchObject({ version: 1, ...actor });
    expect(h.scoped()).toBe(false);
  });

  it.each(['done', 'error'] as const)('ends with the turn on %s', async type => {
    const h = setup();
    await h.send();
    h.end(type);
    expect(h.scoped()).toBe(false);
  });

  it.each(['done', 'error'] as const)('ends as soon as the runtime observes %s', async kind => {
    const h = setup();
    await h.send();
    h.observe(kind);
    expect(h.scoped()).toBe(false);
  });

  it('ends when the engine goes idle without reporting an end', async () => {
    const h = setup();
    await h.send();
    h.goIdle();
    expect(h.scoped()).toBe(false);
  });

  it('does not carry over to a later turn, a replaced runtime, or a cleared task', async () => {
    const later = setup();
    await later.send();
    later.nextTurn();
    expect(later.scoped()).toBe(false);

    const replaced = setup();
    await replaced.send();
    replaced.replaceRuntime();
    expect(replaced.scoped()).toBe(false);

    const cleared = setup();
    await cleared.send();
    cleared.coordinator.clearSession(id);
    expect(cleared.scoped()).toBe(false);
  });

  it('does not grant scope when the task is cleared before dispatch', async () => {
    const h = setup();
    await h.send({}, { onAccepted: () => { h.coordinator.clearSession(id); } });
    expect(h.scoped()).toBe(false);
  });

  it.each([
    ['rejected', { accepted: false, reason: 'provider-rejected-before-dispatch' } as SessionSendResult],
    ['failed', new Error('send failed')],
  ])('leaves nothing for the next turn that reuses the generation of a %s send', async (_label, outcome) => {
    const h = setup();
    h.answer(outcome);
    await h.send().catch(() => {});
    h.nextTurn();
    expect(h.runtime.getTurnGeneration()).toBe(1);
    expect(h.scoped()).toBe(false);
  });

  it('yields to a guest who steers into the turn', async () => {
    const h = setup();
    await h.send();
    await h.coordinator.steer(id, {
      clientId: 'guest', text: 'hi', persistedContent: 'hi', workingDir: '/', model: 'm', effort: '', permissionMode: 'default',
      chatMessage: { clientId: 'guest', content: 'hi', role: 'user', createdAt: new Date(0).toISOString() },
      createOpts: { agentKind: 'acp', model: 'm', workingDir: '/' }, channelGuestInput: true,
    });
    expect(h.scoped()).toBe(false);
  });

  it.each(['second', 'first'])('gives each direct turn its own action boundary (next message id: %s)', async clientId => {
    const h = setup();
    await h.send({ clientId: 'first' });
    const first = h.key();
    expect(h.key()).toBe(first);
    h.end('done');
    await h.send({ clientId });
    expect(h.key()).not.toBe(first);
  });
});
