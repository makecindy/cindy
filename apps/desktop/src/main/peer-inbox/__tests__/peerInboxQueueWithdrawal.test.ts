import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ScriptTarget, transpileModule } from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAccountPreferences, type AccountPreferenceRequest } from '../../account-preferences/accountPreferencesCore.js';
import { AgentInputCoordinator, type AgentInputCoordinatorDeps } from '../../maker-ipc/agent-input-coordinator.js';
import { bindTaskActionInput } from '../../maker-ipc/taskActionAuthorization.js';
import { createPeerInboxHolder, type PeerInboxHost } from '../peerInboxHolderCore.js';
import { bindPeerInboxTurnOutcome, discardPeerInboxQueuedInput, matchesPeerInboxClaim } from '../peerInboxTurn.js';

const LIN = '00000000-0000-4000-8000-000000000002';
const MESSAGE = '10000000-0000-4000-8000-000000000001';
const TASK = 'task-lin';
const TEXT = 'Is the build green?';
const cleanups: Array<() => Promise<void> | void> = [];

function productDiscardCallback(): NonNullable<AgentInputCoordinatorDeps['onDiscardedQueuedMessage']> {
  const bindings = {
    discardPeerInboxQueuedInput,
    settleTaskActionInput: async () => {}, notePluginTaskLifecycle: () => {},
    saveCancelledInputDelivery: async () => {}, log: { warn: () => {} }, welcomeDispatchReceipts: { settle: () => {} },
    rollbackAgentIslandUserPrompt: () => {}, discardQueuedAttachmentOwnership: () => {},
    orcaInterAgentDispatcher: { discardQueuedOrcaInterAgentAcceptedCallback: () => {} },
    orcaTeamServiceForEvents: undefined, settleUndispatchedInterruptedAutoResume: () => {},
    finalizeUndispatchedClaimedRetry: () => {}, schedulerQueuedPromptDiscardWatchers: new Map(),
    schedulerQueuedPromptPreparations: new Map(),
  };
  const source = readFileSync(path.resolve(__dirname, '../../maker-ipc/register.ts'), 'utf8');
  const start = source.indexOf('    onDiscardedQueuedMessage: (sessionId, item, opts) => {');
  const end = source.indexOf('    hasPendingCredentialSwitch: createDeferredRestartQueueGate(', start);
  if (start < 0 || end < start) throw new Error('Main discard callback unavailable');
  return new Function(...Object.keys(bindings), transpileModule(
    `return ({${source.slice(start, end)}}).onDiscardedQueuedMessage;`,
    { compilerOptions: { target: ScriptTarget.ES2022 } },
  ).outputText)(...Object.values(bindings));
}

function createServer() {
  return {
    message: {
      id: MESSAGE, seq: '1', threadId: MESSAGE, fromId: LIN, toId: 'me', replyToId: null, text: TEXT,
      createdAt: '2026-12-17T00:00:00.000Z', recalled: false, state: 'new', handledAt: null as string | null,
      outcome: null as string | null, requestedAt: null as string | null, attempts: 0, claimed: false,
    },
    epoch: 0,
    settled: [] as string[],
  };
}

async function harness(options: { failFirstDelivery?: boolean; revocable?: boolean } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'peer-inbox-withdrawal-'));
  const servers = new Map<string, ReturnType<typeof createServer>>();
  let owner = 'owner-a';
  const server = () => {
    const existing = servers.get(owner) ?? createServer();
    servers.set(owner, existing);
    return existing;
  };
  const stateFile = () => path.join(dir, `${owner}.json`);
  let sends = 0;
  let running = true;
  let authorized = true;
  let synced = Promise.withResolvers<void>();
  const settlements: Promise<void>[] = [];
  const sendToAgent = vi.fn(async () => { throw new Error('The task stays busy in this fixture'); });
  const createCoordinator = () => new AgentInputCoordinator({
    closeSessionForRebuild: async () => {},
    sendToAgent,
    steerToAgent: async () => {}, abortSession: async () => {},
    isTurnRunning: () => running, hasPendingInteraction: () => false,
    getAgentKind: () => 'codex', getSdkSessionId: async () => 'sdk-fixture',
    createUserMessage: async () => ({} as never), touchUserSend: async () => {},
    emitProjection: () => {},
    onDiscardedQueuedMessage: productDiscardCallback(),
  });
  let coordinator = createCoordinator();
  const request: AccountPreferenceRequest = async (route, init) => {
    init.assertCurrent?.();
    const current = server();
    const { message } = current;
    if (route === '/inbox/settings') {
      return { enabled: true, deviceId: 'studio', thisDevice: 'studio', revision: 1, seenAt: null, unseen: 0 };
    }
    if (route.startsWith('/inbox/messages?box=in')) {
      return { messages: [{ ...message }], people: { [LIN]: { id: LIN, name: 'Lin' } }, nextBefore: null };
    }
    if (route.startsWith('/inbox/messages?box=out')) return { messages: [], people: {} };
    if (route === '/inbox/contacts') return [];
    if (route.endsWith('/request')) {
      message.requestedAt = new Date().toISOString();
      return { requested: true };
    }
    if (route.endsWith('/claim')) {
      if ((init.body as { epoch?: number }).epoch === undefined) {
        current.epoch += 1;
        message.attempts += 1;
      }
      message.claimed = true;
      return { epoch: current.epoch };
    }
    if (route.endsWith('/release')) {
      current.settled.push('release');
      Object.assign(message, { claimed: false, requestedAt: null });
      return { released: true };
    }
    if (route.endsWith('/state')) {
      const { state, outcome } = init.body as { state: string; outcome?: string };
      current.settled.push(outcome ?? state);
      Object.assign(message, { state, outcome: outcome ?? null, claimed: false, requestedAt: null });
      return { state };
    }
    throw new Error(`Unexpected fixture request: ${route}`);
  };
  const send: PeerInboxHost['send'] = async input => {
    sends += 1;
    if (options.failFirstDelivery && sends === 1) return { ok: false, errorCode: 'TARGET_UNAVAILABLE' };
    const item: Parameters<AgentInputCoordinator['enqueue']>[1] = {
      clientId: input.clientId, text: input.message, persistedContent: input.message,
      peerInbox: input.peerInbox, sourcePlugin: input.sourcePlugin,
      model: 'gpt-fixture', effort: 'medium', permissionMode: 'default', workingDir: dir,
      chatMessage: { clientId: input.clientId, role: 'user', content: input.message, createdAt: new Date().toISOString() },
      createOpts: {
        agentKind: 'codex', model: 'gpt-fixture', effort: 'medium', permissionMode: 'default', workingDir: dir, userPrompt: '',
      },
    };
    if (options.revocable) {
      bindTaskActionInput(TASK, item, async () => { if (!authorized) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED'); });
    }
    coordinator.enqueue(TASK, item);
    return { ok: true, targetSessionId: TASK };
  };
  const createHolder = () => createPeerInboxHolder({
    host: {
      send,
      isSessionUsable: async sessionId => sessionId === TASK,
      hasPendingInput: async (sessionId, messageId, clientId) =>
        coordinator.hasQueuedItemWhere(sessionId, item => matchesPeerInboxClaim(item, messageId, clientId), { includeRecovery: true }),
      defaultRoute: () => ({ agentKind: 'codex', model: 'gpt-fixture' }),
      taskTitle: name => `Message from ${name}`,
      broadcast: () => { synced.resolve(); },
    },
    request,
    preferences: {
      ...createAccountPreferences({ request, operationPrefix: 'peer-inbox' }),
      read: async () => ({ value: { people: { [LIN]: { arrival: 'now' } } }, revision: 1 }),
    },
    subscribePreferenceChanges: () => () => {},
    bindTurnOutcome: sink => bindPeerInboxTurnOutcome((...outcome) => { settlements.push(Promise.resolve(sink(...outcome))); }),
    ownerKey: () => owner,
    localStateFile: stateFile,
    deviceName: () => 'Studio',
    warn: () => {},
  });
  let holder = createHolder();
  const start = async () => {
    synced = Promise.withResolvers<void>();
    holder.inbox();
    await synced.promise;
    await holder.inbox().sync();
  };
  cleanups.push(async () => {
    holder.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return {
    server, start, sendToAgent,
    coordinator: () => coordinator,
    queue: () => coordinator.getProjection(TASK).pendingQueue.map(item => item.text),
    settled: async () => {
      await vi.waitFor(() => expect(settlements.length).toBeGreaterThan(0));
      await Promise.all(settlements.splice(0));
    },
    withdraw: async () => {
      const [queued] = coordinator.getProjection(TASK).pendingQueue;
      coordinator.remove(TASK, queued!.clientId);
      await Promise.all(settlements.splice(0));
    },
    revokeAndDrain: () => {
      authorized = false;
      running = false;
      coordinator.wakeSession(TASK, 'authorization-fixture');
    },
    restoreBusyTask: () => { authorized = true; running = true; },
    passDebounce: async () => {
      synced = Promise.withResolvers<void>();
      holder.noteChanged();
      vi.advanceTimersByTime(250);
      await synced.promise;
      await holder.inbox().sync();
    },
    handle: () => holder.inbox().act({ kind: 'handle', messageId: MESSAGE }),
    restart: async () => {
      holder.dispose();
      coordinator = createCoordinator();
      holder = createHolder();
      await start();
    },
    switchOwner: async (next: string) => {
      owner = next;
      coordinator = createCoordinator();
      await start();
    },
    withdrawn: async () => (JSON.parse(await fs.readFile(stateFile(), 'utf8')) as { withdrawn?: string[] }).withdrawn ?? [],
    writeState: (state: unknown) => fs.writeFile(stateFile(), JSON.stringify(state)),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(run => run()));
  vi.useRealTimers();
});

describe('withdrawing a queued Cindy message', () => {
  it('releases the claim and keeps the message out of the queue', async () => {
    const h = await harness();
    await h.start();
    expect(h.queue()).toEqual([TEXT]);

    await h.withdraw();
    expect(h.queue()).toEqual([]);
    expect(h.server().message.claimed).toBe(false);
    expect(h.server().settled).toEqual(['release']);

    await h.passDebounce();
    expect(h.queue(), 'a withdrawn message must not return to the queue by itself').toEqual([]);
    expect(h.server().message).toMatchObject({ state: 'new', outcome: null, attempts: 1 });
  });

  it('still retries a message whose delivery actually failed', async () => {
    const h = await harness({ failFirstDelivery: true });
    await h.start();
    await h.passDebounce();
    expect(h.queue()).toEqual([TEXT]);
    expect(h.server().settled).toEqual(['release']);
    expect(await h.withdrawn()).toEqual([]);
  });

  it('remembers the withdrawal after a restart', async () => {
    const h = await harness();
    await h.start();
    await h.withdraw();
    await h.restart();
    expect(h.queue()).toEqual([]);
    await h.passDebounce();
    expect(h.queue()).toEqual([]);
    expect(await h.withdrawn()).toEqual([MESSAGE]);
  });

  it('delivers from a saved state that predates withdrawals', async () => {
    const h = await harness();
    await h.writeState({ threads: {}, sessions: {}, outbound: {}, autoRuns: {}, claims: {}, lastScheduleAt: null });
    await h.start();
    expect(h.queue()).toEqual([TEXT]);
  });

  it('keeps withdrawals separate between accounts', async () => {
    const h = await harness();
    await h.start();
    await h.withdraw();

    await h.switchOwner('owner-b');
    expect(h.queue()).toEqual([TEXT]);
    expect(await h.withdrawn()).toEqual([]);

    await h.switchOwner('owner-a');
    expect(h.queue()).toEqual([]);
    expect(await h.withdrawn()).toEqual([MESSAGE]);
  });

  it('delivers again when the user asks, and clears the withdrawal', async () => {
    const h = await harness();
    await h.start();
    await h.withdraw();
    await h.passDebounce();
    expect(h.queue()).toEqual([]);

    await h.handle();
    expect(h.queue()).toEqual([TEXT]);
    expect(await h.withdrawn()).toEqual([]);

    await h.withdraw();
    await h.passDebounce();
    expect(h.queue()).toEqual([]);
    expect(await h.withdrawn()).toEqual([MESSAGE]);
  });

  it.each(['stop', 'clear'] as const)('leaves the retry after a task %s unchanged', async action => {
    const h = await harness();
    await h.start();
    if (action === 'stop') h.coordinator().stop(TASK);
    else h.coordinator().clearSession(TASK);
    await h.settled();
    expect(h.queue()).toEqual([]);
    expect(h.server().settled).toEqual(['release']);
    expect(await h.withdrawn()).toEqual([]);

    await h.passDebounce();
    expect(h.queue()).toEqual([TEXT]);
  });

  it('leaves the retry after an expired authorization unchanged', async () => {
    const h = await harness({ revocable: true });
    await h.start();
    h.revokeAndDrain();
    await h.settled();
    h.restoreBusyTask();
    expect(h.queue()).toEqual([]);
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(h.server().settled).toEqual(['release']);
    expect(await h.withdrawn()).toEqual([]);

    await h.passDebounce();
    expect(h.queue()).toEqual([TEXT]);
  });
});
