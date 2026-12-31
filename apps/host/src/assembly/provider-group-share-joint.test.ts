import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { setImmediate as nextTick, setTimeout as delay } from 'node:timers/promises';
import type { HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { PROVIDER_SHARE_HOST_COMMAND as COMMAND, PROVIDER_SHARE_IPC } from '@cindy/maker-shared/provider-share-host-contract';
import { activeOwnerScopeKey, commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { providerFastPolicy } from '../../../desktop/src/main/maker-host/provider-fast-policy-store.js';
import { providerGroupMemberKey, type ProviderGroupConfig, type ProviderGroupMember } from '../../../desktop/src/shared/providerGroup.js';
import { activeHostSubscriptionAccounts } from '../agent/subscriptionAccountsCore.js';
import { PROVIDER_GROUP_COMMAND_IPC, providerGroupCommandBindings } from '../ipc-bindings/provider-group.js';
import { cutoverHost, type CutoverHostOptions } from '../test-support/provider-share-cutover-host.js';
import { GUEST_DEVICE, makeProviderView, MODEL_ALLOWED } from '../test-support/provider-share-device-link-owner.js';
import { startSharePeer } from '../test-support/provider-share-relay.js';
import { startSharer } from '../test-support/provider-share-sharer.js';
import { serveShareEntry } from '../test-support/provider-share-window.js';
import { DEVICE, LINK, PROVIDER, received } from '../test-support/provider-share-world.js';
import { createHostNativeOwnerEvents } from './manifest.js';
import { createProviderShareFamily } from './provider-share.js';

const unix = { timeout: 60_000, skip: process.platform === 'win32' ? 'Fixture uses POSIX executable scripts' : false };
const LOCAL: ProviderGroupConfig = {
  strategy: 'order', autoSwitch: false,
  members: [{ key: 'local', kind: 'local', agentDeviceId: null, providerId: PROVIDER, paused: false, limit: 4, weight: 1 }],
};
const subscription = { ...makeProviderView(PROVIDER, [MODEL_ALLOWED]), auth: { method: 'oauth', native: 'claude' } } as never;

async function localGroup(t: TestContext, options: CutoverHostOptions = {}, group: ProviderGroupConfig = LOCAL) {
  const h = await cutoverHost(t, { agents: { main: {}, second: {} }, ...options, change: { listProviders: async () => [subscription], ...options.change } });
  await h.groupCutover.storage.groups.writeProviderGroup(PROVIDER, group);
  return h;
}

type JointHost = Awaited<ReturnType<typeof cutoverHost>>;
const GROUP_COMMAND: HostIpcEntry = { ...PROVIDER_GROUP_COMMAND_IPC, nativeOnly: true, documentScope: 'connection' };

async function serveWindows(t: TestContext, h: JointHost) {
  const family = createProviderShareFamily(h.cutover.entry);
  return serveShareEntry(t, {
    confirmations: h.f.confirmations, held: () => h.f.state.held, events: h.f.hub, requiresNativeOwnerEvent: createHostNativeOwnerEvents([family]),
    entry: {
      entries: [...PROVIDER_SHARE_IPC, GROUP_COMMAND],
      bindings: { ...family.bind(), ...providerGroupCommandBindings({ providerGroupCommand: () => h.groupCutover.owner()?.providerGroupCommand() ?? null }) },
    },
  });
}

async function openWindow(t: TestContext, h: JointHost) {
  const window = await (await serveWindows(t, h))();
  for (let tries = 0; ; tries++) {
    const listed = await window.send(COMMAND, [{ action: 'owned', range: '7d' }]);
    if (listed.ok && (listed.result as { ready: boolean }).ready) return window;
    assert.ok(tries < 2_000, 'the share list was never ready');
    await delay(5);
  }
}

const listeners = (t: TestContext) => {
  const { facts } = activeHostSubscriptionAccounts()!;
  const listen = facts.onAccountChange;
  const live = { count: 0, facts };
  t.mock.method(facts, 'onAccountChange', (listener: Parameters<typeof listen>[0]) => {
    const off = listen(listener);
    live.count++;
    return () => { live.count--; off(); };
  });
  return live;
};

test('a guest starts a task with a built-in model through the real provider group, on an account signed in on this computer', unix, async t => {
  const h = await localGroup(t);
  await h.begin();
  const guest = await h.guest(GUEST_DEVICE);
  await guest('session-1');
  assert.deepEqual(h.agents!.turns(), ['main']);
});

test('the provider group decides whether a guest may run here: with its only member paused the guest gets no turn', unix, async t => {
  const h = await localGroup(t, {}, { ...LOCAL, members: LOCAL.members.map(member => ({ ...member, paused: true })) });
  await h.begin();
  const guest = await h.guest(GUEST_DEVICE);
  await assert.rejects(guest('session-1'));
  assert.deepEqual(h.agents!.turns(), []);
});

test('guest tasks, the share quota page and the account choice of the provider group all follow one account source', unix, async t => {
  const h = await localGroup(t);
  await h.begin();
  const window = await openWindow(t, h);
  const quota = async () => {
    const reply = await window.send(COMMAND, [{ action: 'quota-account', providerId: PROVIDER }]);
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return (reply.result as { windows?: { remainingPercent: number }[] } | null)?.windows?.map(row => row.remainingPercent) ?? [];
  };
  const group = () => h.groupCutover.owner()!.pool!.readSubscriptionPoolModelAvailability(PROVIDER, MODEL_ALLOWED);
  await (await h.guest(GUEST_DEVICE))('session-1');
  assert.deepEqual([await quota(), await group(), h.agents!.turns()], [[90, 90], true, ['main']]);

  const { facts } = activeHostSubscriptionAccounts()!;
  for (const id of ['default', h.agents!.second]) facts.rejectCredential('anthropic', id, { owner: activeOwnerScopeKey() });
  assert.deepEqual([await quota(), await group()], [[], false]);
  await assert.rejects((await h.guest(GUEST_DEVICE + '-2'))('session-2'));
  assert.deepEqual(h.agents!.turns(), ['main']);
});

test('once the provider group reports that an account can no longer sign in, guests are not run on that account either', unix, async t => {
  const h = await localGroup(t);
  await h.begin();
  const guest = await h.guest(GUEST_DEVICE);
  await guest('session-1');
  assert.deepEqual(h.agents!.turns(), ['main']);
  h.groupCutover.owner()!.pool!.accountFacts.rejectCredential('anthropic', 'default', { owner: activeOwnerScopeKey() });
  await guest('session-2');
  assert.deepEqual(h.agents!.turns(), ['main', 'second']);
});

async function sharedPlace(t: TestContext, h: JointHost, sessionId: string) {
  const sharer = await startSharer(t, { relay: h.relay, profile: h.f.profile, guestDevice: DEVICE, share: received });
  const agentDeviceId = 'share:' + received.shareId;
  const now = Date.now();
  getCurrentDbClientSnapshot()!.client.drizzle.insert(sessions).values({
    id: sessionId, title: sessionId, workingDir: h.f.profile, agentKind: 'cc', model: MODEL_ALLOWED, providerId: PROVIDER,
    status: 'active', workspaceKind: 'project', createdAt: now, updatedAt: now,
  }).run();
  const member: ProviderGroupMember = { key: providerGroupMemberKey(agentDeviceId, PROVIDER), kind: 'share', agentDeviceId, providerId: PROVIDER, paused: false, limit: 4, weight: 1 };
  const { handoff } = h.sharedModelGroup;
  const pick = () => handoff.admit({ kind: 'member', member, resolved: [] } as never,
    { sessionId, agentKind: 'cc', model: MODEL_ALLOWED, exclude: new Set(), controller: null });
  return {
    sharer, pick,
    async runTurn() {
      let picked = pick();
      for (let tries = 0; picked.kind !== 'share'; tries++, picked = pick()) {
        assert.ok(tries < 2_000, 'the shared model was never reachable: ' + JSON.stringify(picked));
        await delay(5);
      }
      assert.equal(await handoff.handoff(sessionId, picked, () => {}, new AbortController().signal), true);
      const task = await h.tasks.startDeviceAgentSession({ deviceId: agentDeviceId, agentKind: 'claude-code',
        options: { sessionId, workingDir: h.f.profile, model: MODEL_ALLOWED, providerId: PROVIDER } });
      const events = task.events()[Symbol.asyncIterator]();
      await task.send({ type: 'user', content: 'hello' });
      for (;;) {
        const event = await events.next();
        assert.equal(event.done, false, 'the task ended before its reply');
        if (event.value.type === 'done') return { task, events };
        assert.notEqual(event.value.type, 'error', JSON.stringify(event.value));
      }
    },
  };
}

test('a write hold ends a task running on another person’s model, and after it the same task takes one place again and gives it back once', unix, async t => {
  const h = await localGroup(t);
  await h.begin();
  const shared = await sharedPlace(t, h, 'session-shared');
  const first = await shared.runTurn();
  assert.deepEqual(shared.sharer.counts(), [1, 0, 1]);

  h.hold();
  assert.deepEqual(shared.pick(), { kind: 'refused', reason: 'unreachable' });
  await assert.rejects(async () => first.task.send({ type: 'user', content: 'during the hold' }));
  await h.release();
  await assert.rejects(async () => first.task.send({ type: 'user', content: 'on the old place' }));

  const second = await shared.runTurn();
  assert.deepEqual([shared.sharer.counts(), shared.sharer.maker.runs.map(run => run.sends.length)], [[2, 0, 1], [1, 1]]);
  await second.task.close();
  await h.tasks.returnPlaces();
  assert.deepEqual(shared.sharer.counts(), [2, 1, 0]);
});

test('switching to another account stops the group and sharing of the old one, and each account comes back with its own group', unix, async t => {
  const h = await localGroup(t, { agents: undefined });
  const first = h.f.state.owner;
  const owner = h.groupCutover.owner()!;
  const stored = () => h.groupCutover.storage.groups.readProviderGroup(PROVIDER)?.members.map(member => member.key) ?? null;
  const enter = async (account: string) => {
    await h.tasks.returnPlaces();
    await h.cutover.retire();
    await h.groupCutover.retire();
    await h.f.enter(account);
  };
  await h.begin();
  const window = await openWindow(t, h);
  await (await h.guest(GUEST_DEVICE))('session-1');
  assert.deepEqual([stored(), h.maker.runs.length], [['local'], 1]);

  const old = owner.providerGroup();
  await enter(first + '-other');
  assert.deepEqual([owner.providerGroup() === old, h.cutover.entry(), stored()], [false, null, null]);
  assert.equal((await window.send(COMMAND, [{ action: 'owned', range: '7d' }])).ok, false);
  await h.begin();
  assert.ok(owner.providerGroup());
  assert.equal((await window.send(COMMAND, [{ action: 'owned', range: '7d' }])).ok, false);
  await (await h.guest(GUEST_DEVICE + '-2'))('session-2');
  assert.deepEqual([stored(), h.maker.runs.length], [null, 2]);

  await enter(first);
  await h.begin();
  await openWindow(t, h);
  assert.deepEqual([h.groupCutover.owner() === owner, stored()], [true, ['local']]);
});

async function fastHost(t: TestContext, stored: (h: JointHost) => void = () => {}) {
  const told: boolean[] = [];
  const codex = { fastPolicies: { async notifySubscriptionFastPolicyChanged() { told.push(providerFastPolicy.allows(PROVIDER)); } }, codexHistory: {} };
  let host: JointHost | null = null;
  const h = host = await localGroup(t, {
    agents: undefined,
    change: { pushes: { providerChanged() {}, catalogChanged: () => stored(host!) } },
    group: { codexRuntime: () => codex as never },
  });
  await h.begin();
  const window = await openWindow(t, h);
  return { h, told, save: (allowFast: boolean) => window.send(COMMAND, [{ action: 'set-fast-policy', providerId: PROVIDER, allowFast }]) };
}

test('saving the Fast policy on the share page tells the running provider group once, after the new value is stored', async t => {
  const { told, save } = await fastHost(t);
  assert.equal((await save(false)).ok, true);
  assert.deepEqual(told, [false]);
  assert.equal((await save(false)).ok, true);
  assert.deepEqual(told, [false]);
  assert.equal((await save(true)).ok, true);
  assert.deepEqual(told, [false, true]);
});

test('when the provider group goes away between storing the Fast policy and telling it, the save is not reported as done', async t => {
  const { told, save } = await fastHost(t, h => { void h.groupCutover.close(); });
  const reply = await save(false);
  t.diagnostic(JSON.stringify(reply));
  assert.deepEqual([reply.ok, told, providerFastPolicy.allows(PROVIDER)], [false, [], false]);
});

test('a write hold stops the group and sharing together, and after it ends each listens to the accounts exactly once again', unix, async t => {
  const h = await localGroup(t);
  const live = listeners(t);
  await h.begin();
  const guest = await h.guest(GUEST_DEVICE);
  await guest('session-1');
  assert.equal(live.count, 1);
  h.hold();
  assert.equal(h.groupCutover.owner()!.providerGroup(), null);
  await assert.rejects(guest('session-2'));
  await h.release();
  await nextTick();
  assert.ok(h.groupCutover.owner()!.providerGroup());
  await (await h.guest(GUEST_DEVICE + '-2'))('session-3');
  assert.deepEqual([live.count, h.agents!.turns()], [2, ['main', 'main']]);
  h.hold();
  await h.release();
  await (await h.guest(GUEST_DEVICE + '-3'))('session-4');
  assert.equal(live.count, 2);
});

test('signing out leaves nothing running that fails later, and signing in again connects the group and sharing once to the new account source', unix, async t => {
  const h = await localGroup(t);
  const first = listeners(t);
  await h.begin();
  await (await h.guest(GUEST_DEVICE))('session-1');
  const owner = h.groupCutover.owner()!;
  const user = h.f.state.owner;

  await h.cutover.retire();
  await h.groupCutover.retire();
  await h.agents!.signOut();
  commitVolatileAppSession('signed-out', null, true);
  for (let turn = 0; turn < 20; turn++) await nextTick();
  assert.deepEqual([owner.providerGroup(), first.count], [null, 0]);

  commitVolatileAppSession('cloud', user, true);
  await h.agents!.signIn();
  const second = listeners(t);
  assert.notEqual(second.facts, first.facts);
  assert.equal(second.count, 0);
  await h.begin();
  assert.equal(h.groupCutover.owner(), owner);
  await (await h.guest(GUEST_DEVICE + '-2'))('session-2');
  assert.deepEqual([first.count, second.count, h.agents!.turns()], [0, 2, ['main', 'main']]);
});

test('pausing a member from a signed window of the group page stops the next guest task, and an unproven window can neither read nor change the group', unix, async t => {
  const h = await localGroup(t);
  await h.begin();
  await (await h.guest(GUEST_DEVICE))('session-1');
  const windows = await serveWindows(t, h);
  const signed = await windows(), unproven = await windows({ unproven: true });
  const config = { ...LOCAL, members: LOCAL.members.map(member => ({ ...member, paused: true })) };
  const save = [{ action: 'save', providerId: PROVIDER, config }];
  for (const command of [[{ action: 'list' }], save]) {
    assert.deepEqual([(await unproven.send(GROUP_COMMAND.channel, command)).ok, (await signed.send(GROUP_COMMAND.channel, command, { document: null })).ok], [false, false]);
  }
  const stored = () => h.groupCutover.storage.groups.readProviderGroup(PROVIDER)!.members.map(member => member.paused);
  assert.deepEqual(stored(), [false]);

  const saved = await signed.send(GROUP_COMMAND.channel, save);
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.deepEqual(stored(), [true]);
  await assert.rejects((await h.guest(GUEST_DEVICE + '-2'))('session-2'));
  assert.deepEqual(h.agents!.turns(), ['main']);
});

test('a share link made on another computer through the group page is watched by sharing here, and is refused before it is sent while sharing is stopped', async t => {
  const DESK = 'managed-desk';
  const asked: string[] = [];
  const h = await localGroup(t, { agents: undefined });
  await startSharePeer(t, h.relay.wsUrl, DEVICE, DESK, async ({ args }) => {
    const { command } = args[0] as { command: { action: string } };
    asked.push(command.action);
    const respondedAt = Date.now();
    return command.action === 'create-link'
      ? { result: { link: 'https://share.invalid/join', linkId: LINK, expiresAt: new Date(respondedAt + 600_000).toISOString() }, respondedAt }
      : { result: { ready: true, shares: [] }, respondedAt };
  });
  await h.begin();
  const window = await openWindow(t, h);
  const createLink = () => window.send(GROUP_COMMAND.channel, [
    { action: 'remote-manage', deviceId: DESK, request: { action: 'manage-share', command: { action: 'create-link', providerId: PROVIDER } } },
  ]);
  const watches = () => {
    const file = ownerScopedUserDataPath('provider-share-approval-windows.json');
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as { watches: { hostDeviceId: string; linkId?: string }[] }).watches.map(watch => [watch.hostDeviceId, watch.linkId]) : [];
  };
  const made = await createLink();
  assert.equal(made.ok, true, JSON.stringify(made));
  assert.deepEqual([asked[0], watches()], ['create-link', [[DESK, LINK]]]);

  await h.cutover.retire();
  const before = asked.length;
  assert.equal(h.cutover.approvals(), null);
  assert.equal((await createLink()).ok, false);
  assert.equal(asked.length, before);
});
