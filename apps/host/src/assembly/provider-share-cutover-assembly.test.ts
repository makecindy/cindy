import '../boot-settings.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PROVIDER_SHARE_HOST_COMMAND as COMMAND, PROVIDER_SHARE_IPC } from '@cindy/maker-shared/provider-share-host-contract';
import { activeHostSubscriptionAccounts } from '../agent/subscriptionAccountsCore.js';
import { getDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { bindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { NEAR_RESERVE_USAGE_TTL_MS } from '../../../desktop/src/main/subscription-accounts/poolSchedulingCore.js';
import { defaultPool, updatePool } from '../../../desktop/src/main/subscription-accounts/store.js';
import { subscriptionUsageFingerprint } from '../../../desktop/src/main/subscription-accounts/usageFingerprint.js';
import { writeStoredAccountUsage } from '../../../desktop/src/main/usage/accountUsageStorage.js';
import { cutoverHost, type CutoverHostOptions } from '../test-support/provider-share-cutover-host.js';
import { GUEST_DEVICE, makeProviderView, MODEL_ALLOWED } from '../test-support/provider-share-device-link-owner.js';
import { until } from '../test-support/provider-share-relay.js';
import { serveShareEntry } from '../test-support/provider-share-window.js';
import { DEVICE, MEMBER, PROVIDER } from '../test-support/provider-share-world.js';
import { createHostNativeOwnerEvents } from './manifest.js';
import { createProviderShareFamily } from './provider-share.js';
import type { HostProviderShareCutoverDeps } from './provider-share-cutover.js';

async function shareWindow(t: TestContext, h: Awaited<ReturnType<typeof cutoverHost>>) {
  const family = createProviderShareFamily(h.cutover.entry);
  const open = await serveShareEntry(t, {
    confirmations: h.f.confirmations, held: () => h.f.state.held, events: h.f.hub, requiresNativeOwnerEvent: createHostNativeOwnerEvents([family]),
    entry: { entries: PROVIDER_SHARE_IPC, bindings: family.bind() },
  });
  return open();
}

async function sharesReady(window: Awaited<ReturnType<typeof shareWindow>>) {
  for (let tries = 0; ; tries++) {
    const listed = await window.send(COMMAND, [{ action: 'owned', range: '7d' }]);
    assert.equal(listed.ok, true, JSON.stringify(listed));
    if ((listed.result as { ready: boolean }).ready) return;
    assert.ok(tries < 2_000, 'the share list was never ready');
    await delay(5);
  }
}

function clockOf(t: TestContext) {
  const now = Date.now;
  let ahead = 0;
  t.mock.method(Date, 'now', () => now() + ahead);
  return (ms: number) => { ahead += ms; };
}

async function claudeAccountHost(t: TestContext, used: number, change: CutoverHostOptions['change'] = {}) {
  const account = { email: 'owner@example.invalid', used, readable: true, reads: [] as number[] };
  const h = await cutoverHost(t, { reserve: { percent: 20 }, change, claude: {
    runClaudeCliLogin: async () => assert.fail('no sign-in'), refreshClaudeCliLoginStatus: async () => ({ loggedIn: true, email: account.email }) as never,
    async readClaudeCliPlanUsage() {
      account.reads.push(account.used);
      if (!account.readable) throw new Error('usage is unreachable');
      return { rateLimits: { five_hour: { utilization: account.used, resets_at: new Date(Date.now() + 3_600_000).toISOString() } } } as never;
    },
  } });
  bindNativeProviderAuth('anthropic');
  return { h, account };
}

async function guestOfClaudeAccount(t: TestContext, used: number) {
  const { h, account } = await claudeAccountHost(t, used);
  await h.begin();
  const later = clockOf(t);
  return { h, account, accounts: h.accounts, later, guest: await h.guest(GUEST_DEVICE) };
}

test('the assembled cutover serves a guest, and keeps serving and announcing connection changes after its device link is rebuilt', async t => {
  const h = await cutoverHost(t);
  const online: boolean[] = [];
  h.cutover.boundary.relay.onChanged(() => { online.push(h.cutover.boundary.relay.online()); });

  await h.begin();
  assert.deepEqual([h.links.length, h.cutover.activeAdapterState()], [1, { closed: false, generation: 1, bound: true, attached: true }]);
  assert.equal(h.attachedWhenServerIsAsked.includes(false), false);
  await (await h.guest(GUEST_DEVICE))('first');
  assert.equal(h.maker.runs.length, 1);

  await h.cutover.retire();
  assert.deepEqual([h.link(), h.cutover.entry(), h.cutover.boundary.relay.online(), h.maker.runs[0]!.closed], [null, null, false, true]);
  await h.begin();
  assert.equal(h.links.length, 2);
  await (await h.guest(GUEST_DEVICE + '-2'))('second');
  assert.equal(h.maker.runs.length, 2);

  assert.equal(h.cutover.boundary.relay.online(), true);
  online.length = 0;
  h.relay.drop(DEVICE);
  await until(() => online.includes(false), 'the rebuilt link to announce it went offline');
  await until(() => online.at(-1) === true, 'the rebuilt link to announce it is back');
});

test('when sharing cannot be put together, what had already started is stopped and the next try serves guests', async t => {
  let broken = true;
  const retries = new Set<unknown>(), open = globalThis.setInterval, stop = globalThis.clearInterval;
  t.mock.method(globalThis, 'setInterval', ((...args: Parameters<typeof open>) => {
    const timer = open(...args);
    if (new Error().stack?.includes('createHostShareDeletion')) retries.add(timer);
    return timer;
  }) as typeof open);
  t.mock.method(globalThis, 'clearInterval', ((timer: NodeJS.Timeout) => { retries.delete(timer); stop(timer); }) as typeof stop);
  const h = await cutoverHost(t, { change: { invitationApp() {
    assert.equal(retries.size, 1);
    if (broken) throw new Error('the app is not known yet');
    return 'cindy';
  } } });
  await h.cutover.begin().catch(() => undefined);
  await until(() => retries.size === 0, 'the withdrawal retries of the failed attempt to stop');
  assert.equal(h.cutover.entry(), null);
  broken = false;
  await h.cutover.retire();
  await h.begin();
  assert.equal(retries.size, 1);
  await (await h.guest(GUEST_DEVICE))('served');
  assert.equal(h.maker.runs.length, 1);
  await h.cutover.retire();
  assert.equal(retries.size, 0);
});

test('with no provider group on this computer sharing never starts: the plain device link comes up, and guests, windows and the share server get nothing', async t => {
  const h = await cutoverHost(t, { change: { groupOwner: () => null } });
  const reads = h.f.seen.reads, files = h.f.files([h.f.profile]);
  assert.deepEqual(h.cutover.decide(), { state: 'refused', reason: 'group-not-switched' });
  await h.cutover.begin();
  await until(() => h.link()?.state().status === 'online', 'the plain device link to come online');
  assert.deepEqual([h.links.length, h.cutover.entry(), h.cutover.activeAdapterState(), h.attachedWhenServerIsAsked], [1, null, null, []]);
  await assert.rejects(h.guest(GUEST_DEVICE), /the guest was never admitted/);
  const window = await shareWindow(t, h);
  for (const command of [{ action: 'owned', range: '7d' }, { action: 'set-fast-policy', providerId: PROVIDER, allowFast: false }]) {
    assert.equal((await window.send(COMMAND, [command])).ok, false, command.action);
  }
  assert.deepEqual([h.f.seen.reads, h.f.files([h.f.profile]), h.maker.runs.length], [reads, files, 0]);
});

test('saving which models of a plugin engine are shared looks up the current models of that engine first', async t => {
  const ENGINE = 'acp-plugin:sample-plugin:main';
  const asked: unknown[] = [];
  const h = await cutoverHost(t, { plugins: { async listForAdmission(target) {
    asked.push(target);
    return [{ providerId: ENGINE, name: 'Sample', models: [{ id: 'fixed' }, { id: 'found-later' }] }] as never;
  } } });
  await h.begin();
  const window = await shareWindow(t, h);
  await sharesReady(window);
  const reply = await window.send(COMMAND, [{ action: 'set-model-access', providerId: ENGINE, models: ['found-later'] }]);
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.deepEqual((reply.result as { availableModels: { id: string }[] }).availableModels.map(model => model.id), ['fixed', 'found-later']);
  assert.deepEqual(asked, [{ selection: 'all', providerId: ENGINE }]);
});

test('once the shared account is down to the quota its owner keeps back, a guest message is refused before the engine sees it and names no account detail', async t => {
  const asked: unknown[][] = [];
  let below: false | 'belowReserve' = false;
  const h = await cutoverHost(t, { reserve: { percent: 20, below: (...args) => { asked.push(args); return below; } } });
  await h.begin();
  const guest = await h.guest(GUEST_DEVICE);
  await guest('above-reserve');
  assert.equal(h.maker.runs[0]!.sends.length, 1);
  assert.deepEqual([asked.length, asked[0]![0], asked[0]![2], asked[0]![3]], [1, PROVIDER, MODEL_ALLOWED, 20]);

  below = 'belowReserve';
  const shown = await guest.refused('below-reserve');
  assert.match(shown, /REMOTE_AGENT_UNAVAILABLE/);
  assert.match(shown, /owner quota reserve/);
  assert.doesNotMatch(shown, /MODEL_SELECTION_UNAVAILABLE|belowReserve/);
  assert.deepEqual([asked.length, h.maker.runs.length, h.maker.runs[1]!.sends.length], [2, 2, 0]);
});

test('every guest message is checked against what the shared account itself has left, read again within 30 seconds once that nears the reserve', async t => {
  const { h, account, later, guest } = await guestOfClaudeAccount(t, 75);
  const say = await guest.talk('task');
  await say(/reply:1/);
  account.used = 85;
  await say(/reply:2/);
  assert.deepEqual(account.reads, [75]);

  later(NEAR_RESERVE_USAGE_TTL_MS + 1);
  assert.match(await say(/quota reserve/), /owner quota reserve/);
  assert.match(await guest.refused('new-task'), /owner quota reserve/);
  assert.deepEqual([account.reads, h.maker.runs.map(run => run.sends.length)], [[75, 85], [2, 0]]);
});

test('while the shared account cannot be read, only the usage last saved for this very login lets a guest message out', async t => {
  const { h, account, guest } = await guestOfClaudeAccount(t, 0);
  account.readable = false;
  await getDbClient().exec('CREATE TABLE account_usage_snapshots (agent_kind TEXT PRIMARY KEY, snapshot TEXT, updated_at INTEGER NOT NULL)');
  const save = (identity: string, used: number) => writeStoredAccountUsage('anthropic', 'default', { updatedAt: Date.now(), scoped: [], sevenDay: null,
    fiveHour: { utilization: used, resetsAt: Math.floor(Date.now() / 1000) + 3_600 }, rateLimitStatus: null, representativeClaim: null,
    accountFingerprint: subscriptionUsageFingerprint('anthropic', { identity }) });
  const say = await guest.talk('task');
  const refused = async () => assert.match(await say(/quota reserve/), /owner quota reserve/);
  await refused();
  await save('someone-else@example.invalid', 50);
  await refused();
  assert.equal(h.maker.runs[0]!.sends.length, 0);
  await save(account.email, 50);
  await say(/reply:1/);
  await save(account.email, 85);
  await refused();
  assert.equal(h.maker.runs[0]!.sends.length, 1);
});

test('after the owner signs in to another account, the next guest message is judged by that account at once', async t => {
  const { h, account, accounts, guest } = await guestOfClaudeAccount(t, 10);
  await updatePool('anthropic', () => defaultPool());
  const say = await guest.talk('task');
  await say(/reply:1/);
  Object.assign(account, { email: 'other@example.invalid', used: 85 });
  accounts.loginChanged('anthropic');
  assert.match(await say(/quota reserve/), /owner quota reserve/);
  Object.assign(account, { email: 'owner@example.invalid', used: 10 });
  accounts.loginChanged('anthropic');
  await say(/reply:2/);
  assert.deepEqual([account.reads, h.maker.runs[0]!.sends.length], [[10, 85, 10], 2]);
});

test('a guest the owner pauses cannot send another message, however much quota is left', async t => {
  const { h, account, guest } = await guestOfClaudeAccount(t, 10);
  const window = await shareWindow(t, h);
  await sharesReady(window);
  const say = await guest.talk('task');
  await say(/reply:1/);
  h.f.state.members = h.f.state.members.map(row => ({ ...row, status: 'paused' as const }));
  const paused = await window.send(COMMAND, [{ action: 'set-member', memberId: MEMBER, status: 'pause' }]);
  assert.equal(paused.ok, true, JSON.stringify(paused));
  await assert.rejects(say(/reply:2/));
  assert.deepEqual([account.reads, h.maker.runs.map(run => run.sends.length)], [[10], [1]]);
});

for (const pooled of [false, true]) {
  test(`the share quota page and the reserve check of a guest message come from one reading of ${pooled ? 'an account in the account list' : 'the only login'}`, async t => {
    const view = { ...makeProviderView(PROVIDER, [MODEL_ALLOWED]), auth: { method: 'oauth', native: 'claude' } } as Awaited<ReturnType<HostProviderShareCutoverDeps['listProviders']>>[number];
    const { h, account } = await claudeAccountHost(t, 10, { listProviders: async () => [view] });
    if (pooled) await updatePool('anthropic', () => defaultPool());
    await h.begin();
    const window = await shareWindow(t, h);
    await sharesReady(window);
    const shown = async () => {
      const reply = await window.send(COMMAND, [{ action: 'quota-account', providerId: PROVIDER }]);
      assert.equal(reply.ok, true, JSON.stringify(reply));
      return (reply.result as { windows: { remainingPercent: number }[] }).windows.map(row => row.remainingPercent);
    };
    const guest = await h.guest(GUEST_DEVICE);
    const say = await guest.talk('task');

    await say(/reply:1/);
    assert.deepEqual([await shown(), account.reads], [[90], [10]]);
    account.used = 85;
    h.accounts.loginChanged('anthropic');
    assert.deepEqual([await shown(), account.reads], [[15], [10, 85]]);
    assert.match(await say(/quota reserve/), /owner quota reserve/);
    assert.deepEqual(account.reads, [10, 85]);
  });
}

test('stopping sharing ends only its own listening: the account source keeps answering, and serves sharing again after a restart', async t => {
  const { h, account } = await claudeAccountHost(t, 10);
  const { facts } = activeHostSubscriptionAccounts()!;
  const listen = facts.onAccountChange;
  let sharing = 0;
  t.mock.method(facts, 'onAccountChange', (listener: Parameters<typeof listen>[0]) => {
    const off = listen(listener);
    sharing++;
    return () => { sharing--; off(); };
  });
  const heard: string[] = [];
  t.after(listen(change => { heard.push(change.reason); }));
  await h.begin();
  assert.equal(sharing, 1);
  await (await h.guest(GUEST_DEVICE))('first');

  await h.cutover.retire();
  assert.equal(sharing, 0);
  h.accounts.loginChanged('anthropic');
  assert.deepEqual([(await facts.facts('anthropic', 'default', () => {}))?.authenticated, heard], [true, ['login']]);

  await h.begin();
  assert.equal(sharing, 1);
  await (await h.guest('guest-after-restart'))('second');
  assert.equal(account.reads.length, 2);
});

test('while this computer has no account source sharing stays off and the plain device link still comes up', async t => {
  const h = await cutoverHost(t);
  await h.accounts.close();
  await h.cutover.begin();
  await until(() => h.link()?.state().status === 'online', 'the plain device link to come online');
  assert.deepEqual([h.links.length, h.cutover.entry(), h.cutover.activeAdapterState(), h.attachedWhenServerIsAsked], [1, null, null, []]);
});
