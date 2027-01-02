import assert from 'node:assert/strict';
import test from 'node:test';
import { REMOTE_AGENT_CHANNEL } from '@cindy/device-link';
import { PROVIDER_GROUP_IPC } from '../../../../../desktop/src/shared/providerGroup.js';
import type { ProviderView } from '@cindy/model-providers';
import type { ProviderLocalLoadRoute } from '../../../../../desktop/src/main/provider-group/localLoad.js';
import {
  createProviderGroupHostInputs, type ProviderGroupHostInputSources, type ProviderGroupInputLink, type ProviderGroupOwnerServices,
} from './hostInputsCore.js';
import type { ProviderGroupGoalSource } from './ownerLoadCore.js';
import { quietFastPolicies } from '../../../test-support/quiet-fast-policies.js';

const STAMP = { dataOwnerId: 'owner-a', ownerGeneration: 3 };
const RETIRED = /Provider group owner retired/;
const CLAUDE = {
  id: 'anthropic', name: 'Claude', source: 'builtin', auth: { method: 'oauth', native: 'claude' }, agents: ['claude-code'], connected: true,
  models: { 'claude-code': [{ id: 'claude-fable-5-2', name: 'Fable', contextWindow: 200_000, efforts: [], defaultEffort: null }] }, routing: { 'claude-code': {} },
} as unknown as ProviderView;
const route = (id: string, fields: Partial<ProviderLocalLoadRoute>): ProviderLocalLoadRoute =>
  ({ id, agentKind: 'claude-code', model: null, providerId: null, agentDeviceId: null, remoteHostId: null, ...fields });

function harness() {
  const calls: string[] = [], events: unknown[] = [];
  const state = {
    live: true, broadcastCurrent: true, queued: new Set<string>(), running: new Set<string>(), hold: null as Promise<void> | null, dispatch: null as Promise<void> | null,
    routes: [] as ProviderLocalLoadRoute[], hostRunning: [] as string[], providerLists: 0,
    rows: new Map<string, { source: string; status: string }>(), paused: new Set<string>(), shared: new Set<string>(),
    goal: { ownsAutomaticRecovery: async (sessionId: string) => sessionId === 'goal' } as ProviderGroupGoalSource | null,
  };
  const services = (tag: string): ProviderGroupOwnerServices => ({
    usage: {
      async readClaudeSubscription(providerId) { calls.push(`${tag} claude ${providerId}`); await state.hold; return null; },
      async readAccount(kind, providerId) { calls.push(`${tag} account ${kind} ${providerId}`); await state.hold; return null; },
      async readCodexRateLimits(providerId) { calls.push(`${tag} limits ${providerId}`); await state.hold; return { tag } as never; },
    },
    providerConfig: { readKey(providerId, agent) { calls.push(`${tag} key ${providerId} ${agent}`); return `${tag}-key`; } },
    fastPolicies: { async notifySubscriptionFastPolicyChanged() { calls.push(`${tag} fast policy`); } },
    confirmations: { captureDocument: ((context: unknown) => { calls.push(`${tag} document`); return { context } as never; }) as never },
    agentGraph: {
      maker: {
        getSession: sessionId => (state.running.has(sessionId) ? { isTurnRunning: () => true } : undefined),
        listActiveSessions: () => [...state.running, 'idle-session'].map(id => ({ id, isTurnRunning: () => id !== 'idle-session' })),
      },
    },
  });
  const none: ProviderGroupOwnerServices = { usage: null, providerConfig: null, fastPolicies: quietFastPolicies, confirmations: null, agentGraph: null };
  let current = services('A');
  const sources: ProviderGroupHostInputSources = {
    owner: () => current,
    runtime: {
      listLocalProviders: async () => { state.providerLists++; return [CLAUDE]; }, pluginGroups: null, localDeviceName: () => 'Here', localAppVersion: () => '1',
      deviceLinkEndpoint: () => undefined, readSubscriptionPoolUsage: async () => undefined,
    },
    readProviderGroupBinding: () => null,
    async readSessionRow(sessionId) { calls.push(`row ${sessionId}`); await state.hold; return null; },
    readPoolView: async () => ({ accounts: [] }),
    async readLocalLoadRoutes(sessionIds) {
      calls.push(`routes ${sessionIds.join(',')}`);
      await state.hold;
      return state.routes.filter(route => sessionIds.includes(route.id));
    },
    eligibility: {
      isPaused: sessionId => state.paused.has(sessionId),
      async readSession(sessionId) { calls.push(`session ${sessionId}`); await state.hold; return state.rows.get(sessionId) ?? null; },
      isShared: sessionId => state.shared.has(sessionId),
      goal: () => state.goal,
      companionShadow: () => () => false,
      async readCompanion(sessionId) { calls.push(`companion ${sessionId}`); return null; },
      ownsCompanionInput: () => true,
      ownsScheduledQuotaInput: () => true,
    },
    ownerKey: () => 'owner-a',
    currentDeviceId: () => 'host-id',
    credentials: authorize => ({
      encrypt(value) { authorize(); return `sealed:${value}`; },
      decrypt(value) { authorize(); return value.replace('sealed:', ''); },
    }),
    isQueuedTurnRunning: sessionId => state.queued.has(sessionId),
    captureBroadcastScope: () => () => state.broadcastCurrent,
    publish: event => { events.push(event); },
    tapBroadcast: (channel, payload, ownerStamp) => { events.push({ tap: channel, payload, ownerStamp }); },
  };
  const inputs = createProviderGroupHostInputs(sources);
  const link: ProviderGroupInputLink = {
    getSelfDeviceId: () => 'self',
    remoteAgentTurnRunningProviders: () => state.hostRunning,
    async invokeRemoteAgent(peer, channel, args, options) {
      await state.dispatch;
      options?.beforeDispatch?.();
      calls.push(`invoke ${peer} ${channel} ${JSON.stringify(args)}`);
      return { ok: true, result: null };
    },
  };
  return {
    state, calls, events, inputs,
    open: (withLink: ProviderGroupInputLink | null = link) => inputs.open({ live: () => state.live, stamp: STAMP, link: withLink }),
    swap(tag: string) { current = services(tag); },
    empty() { current = none; },
  };
}

test('the per-owner Host services are captured when the group owner opens, and a new instance of any of them is a new generation', async () => {
  const h = harness();
  const before = h.inputs.generation();
  const owner = h.open();
  h.swap('B');
  const after = h.inputs.generation();
  assert.equal(before.length, 5);
  assert.ok(before.every((part, index) => part !== after[index]));
  await owner.quota.readCodexRateLimits('openai');
  await owner.runtime.usage?.claude?.('anthropic');
  await owner.runtime.usage?.codex?.('openai');
  await owner.runtime.usage?.codexRateLimits?.('openai-account:work');
  owner.accounts.readKey('work-key', 'codex');
  await owner.command.notifyFastPolicyChanged();
  owner.command.captureDocument({} as never, () => STAMP, {} as never);
  assert.deepEqual(h.calls, [
    'A limits openai', 'A claude anthropic', 'A account codex openai', 'A limits openai-account:work', 'A key work-key codex', 'A fast policy', 'A document',
  ]);
  h.calls.length = 0;
  await h.open().quota.readCodexRateLimits('openai');
  assert.deepEqual(h.calls, ['B limits openai']);
});

test('once its owner retires, every input refuses or stays silent and leaves the Host services untouched', async () => {
  const h = harness();
  const owner = h.open();
  const patch = owner.session.captureSessionPatch();
  const credentials = owner.accounts.credentials()!;
  h.state.live = false;
  for (const call of [
    () => owner.quota.readCodexRateLimits('openai'),
    () => owner.runtime.usage!.claude!('anthropic'),
    () => owner.runtime.usage!.codex!('openai'),
    () => owner.runtime.usage!.codexRateLimits!('openai'),
    () => owner.command.reads.readSessionRow('s1'),
    () => owner.command.invokeRemoteAgent('desk', { op: 'caps' }),
    () => owner.command.notifyFastPolicyChanged(),
    () => owner.runtime.usage!.localLoad!(),
  ]) await assert.rejects(call(), RETIRED);
  assert.equal(await owner.session.isEligible('s1'), false);
  assert.throws(() => owner.accounts.readKey('work-key', 'codex'), RETIRED);
  assert.throws(() => credentials.decrypt('sealed:x'), RETIRED);
  assert.equal(owner.accounts.credentials(), null);
  assert.equal(owner.command.captureDocument({} as never, () => STAMP, {} as never), null);
  owner.accounts.changed?.('openai');
  patch('s1', { providerGroupRebalanceEnabled: false });
  assert.deepEqual([h.calls, h.events], [[], []]);
});

test('an owner that retires while a Host service is still answering does not deliver that answer', async () => {
  const h = harness();
  const owner = h.open();
  let release!: () => void;
  h.state.hold = new Promise(resolve => { release = resolve; });
  h.state.running.add('s1');
  h.state.rows.set('s1', { source: 'user', status: 'active' });
  const reads = [
    owner.quota.readCodexRateLimits('openai'),
    owner.runtime.usage!.claude!('anthropic'),
    owner.runtime.usage!.codex!('openai'),
    owner.command.reads.readSessionRow('s1'),
    owner.runtime.usage!.localLoad!(),
  ];
  const eligible = owner.session.isEligible('s1');
  h.state.live = false;
  release();
  for (const read of reads) await assert.rejects(read, RETIRED);
  assert.equal(await eligible, false);
  assert.equal(h.calls.length, 6);
});

test('per-owner services that are not ready refuse plainly; without a Codex runtime there is nothing to tell about a fast policy change', async () => {
  const h = harness();
  h.empty();
  const owner = h.open(null);
  await assert.rejects(owner.quota.readCodexRateLimits('openai'), /^Error: \[PRECONDITION_FAILED\] Host usage service unavailable$/);
  await assert.rejects(owner.runtime.usage!.claude!('anthropic'), /Host usage service unavailable/);
  assert.throws(() => owner.accounts.readKey('work-key', 'codex'), /^Error: \[PRECONDITION_FAILED\] Provider settings unavailable$/);
  await assert.rejects(owner.command.invokeRemoteAgent('desk', { op: 'caps' }), /^Error: \[PRECONDITION_FAILED\] Device link unavailable$/);
  await owner.command.notifyFastPolicyChanged();
  assert.equal(owner.command.captureDocument({} as never, () => STAMP, {} as never), null);
  assert.equal(owner.command.selfDeviceId(), 'host-id');
  h.state.queued.add('s1');
  assert.deepEqual([owner.session.isTurnRunning('s1'), owner.session.isTurnRunning('s2')], [true, false]);
});

test('remote agent requests go over the remote agent channel of the link the owner opened with, which also names this computer', async () => {
  const h = harness();
  const owner = h.open();
  assert.deepEqual(await owner.command.invokeRemoteAgent('desk', { op: 'caps' }), { ok: true, result: null });
  assert.deepEqual(h.calls, [`invoke desk ${REMOTE_AGENT_CHANNEL} [{"op":"caps"}]`]);
  assert.deepEqual([owner.command.selfDeviceId(), owner.command.reads.localDeviceId()], ['self', 'self']);

  let release!: () => void;
  h.state.dispatch = new Promise(resolve => { release = resolve; });
  const waiting = owner.command.invokeRemoteAgent('desk', { op: 'caps' });
  h.state.live = false;
  release();
  await assert.rejects(waiting, RETIRED);
  assert.equal(h.calls.length, 1);
});

test('account changes and session patches are published for the owner that made them, and only while it and the broadcast scope are current', () => {
  const h = harness();
  const owner = h.open();
  owner.accounts.changed?.('openai');
  assert.deepEqual(h.events, [
    { type: 'plugin_push', channel: PROVIDER_GROUP_IPC.CHANGED, payload: { providerId: 'openai' }, ownerStamp: STAMP },
    { tap: PROVIDER_GROUP_IPC.CHANGED, payload: {}, ownerStamp: STAMP },
  ]);
  h.events.length = 0;
  const patch = owner.session.captureSessionPatch();
  patch('s1', { providerGroupRebalanceEnabled: false });
  h.state.broadcastCurrent = false;
  patch('s2', { providerGroupRebalanceEnabled: true });
  assert.deepEqual(h.events, [{ type: 'session_changed', sessionId: 's1', patch: { providerGroupRebalanceEnabled: false }, ownerStamp: STAMP }]);
  owner.command.publish('channel', { x: 1 }, STAMP);
  assert.deepEqual(h.events.at(-1), { type: 'plugin_push', channel: 'channel', payload: { x: 1 }, ownerStamp: STAMP });
});

test('a turn counts as running when the live session or the input queue says so, and no rebalance is offered while Host cannot move sessions', async () => {
  const h = harness();
  const owner = h.open();
  h.state.running.add('live');
  h.state.queued.add('queued');
  assert.deepEqual(['live', 'queued', 'idle'].map(owner.session.isTurnRunning), [true, true, false]);
  assert.equal(owner.session.movesSessions(), false);
  assert.equal(owner.accounts.credentials()!.decrypt(owner.accounts.credentials()!.encrypt('secret')), 'secret');
});

test('running counts per provider come from the owner captured agent graph turns by saved or implicit provider and the turns this computer runs for other devices', async () => {
  const h = harness();
  h.state.running = new Set(['saved', 'implicit-1', 'implicit-2', 'remote', 'unbound']);
  h.state.routes = [
    route('saved', { providerId: 'anthropic' }),
    route('implicit-1', { model: 'claude-fable-5-2' }),
    route('implicit-2', { model: 'retired-model' }),
    route('remote', { providerId: 'anthropic', agentDeviceId: 'desk' }),
    route('idle-session', { providerId: 'anthropic' }),
  ];
  h.state.hostRunning = ['anthropic', 'openai'];
  const owner = h.open();
  assert.deepEqual([...await owner.runtime.usage!.localLoad!()].sort(), [['anthropic', 3], ['openai', 1]]);
  assert.deepEqual(h.calls, ['routes saved,implicit-1,implicit-2,remote,unbound']);
  assert.equal(h.state.providerLists, 1);
  assert.deepEqual([...await h.open(null).runtime.usage!.localLoad!()], [['anthropic', 2]]);
  assert.equal(h.state.providerLists, 2);
});

test('rebalance is offered only to a live, unpaused, unshared session no goal is recovering, and a missing or failing goal check, a bot or a vanished row keeps it put', async () => {
  const h = harness();
  const owner = h.open();
  for (const id of ['plain', 'paused', 'shared', 'goal']) h.state.rows.set(id, { source: 'user', status: 'active' });
  h.state.rows.set('bot', { source: 'bot', status: 'active' });
  h.state.paused.add('paused');
  h.state.shared.add('shared');
  const ids = ['plain', 'paused', 'shared', 'goal', 'bot', 'gone'];
  const answers = async () => Promise.all(ids.map(id => owner.session.isEligible(id)));
  assert.deepEqual(await answers(), [true, false, false, false, false, false]);
  assert.ok(!h.calls.some(call => call.startsWith('companion')), String(h.calls));
  h.state.goal = { ownsAutomaticRecovery: async () => { throw new Error('goal store unreadable'); } };
  assert.deepEqual(await answers(), [false, false, false, false, false, false]);
  h.state.goal = null;
  assert.deepEqual(await answers(), [false, false, false, false, false, false]);
});
