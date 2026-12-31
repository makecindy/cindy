import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { sharedTaskRecoveryI18nKey } from '../../../desktop/src/shared/sharedTaskRecovery.js';
import { slowFsScaledTimeout } from '../test-support/slow-fs-timeout.js';
import {
  GROUP, GUEST, HOUR, MEMBER, OTHER_GUEST, OTHER_MEMBER, OWNER, SHARE, createShareServer, groupOf, shareComputer, shareWorkspace, until, usageFileOf,
  writeDesktopDirectRecord, type ShareNetwork,
} from '../test-support/share-direct-computers.js';

async function world(t: TestContext) {
  const space = shareWorkspace(t);
  const server = createShareServer();
  const network: ShareNetwork = new Map();
  const mini = await shareComputer(space, server, network, 'mac-mini');
  const laptop = await shareComputer(space, server, network, 'laptop');
  const open = (recover = true) => shareComputer(space, server, network, OWNER, { recover, group: ['mac-mini', 'laptop'] });
  const holders = (sessionId: string, peer = GUEST) => [mini, laptop].filter(row => row.allowed(peer, sessionId)).map(row => row.device);
  return { space, server, network, mini, laptop, open, holders };
}

async function owned(t: TestContext) {
  const f = await world(t);
  return { ...f, owner: await f.open() };
}

type World = Awaited<ReturnType<typeof owned>>;
const pinned = { preferredExecutorDeviceId: 'mac-mini' };
const bytes = (f: World) => fs.readFileSync(usageFileOf(f.space), 'utf8');

function jump(t: TestContext, ms: number) {
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + ms);
}

async function recheck(t: TestContext, f: Awaited<ReturnType<typeof owned>>) {
  const checks = f.server.count('/delegations/check');
  for (let minute = 0; minute < 4 && f.server.count('/delegations/check') === checks; minute++) {
    jump(t, 61_000);
    // real-wait: 复查由每秒一次的真实计时器发起
    await new Promise(resolve => setTimeout(resolve, slowFsScaledTimeout(1_500, '复查要排队发出')));
  }
  assert.ok(f.server.count('/delegations/check') > checks);
}

test('only the cutover execution loads the shared execution assemblies', () => {
  const root = path.join(import.meta.dirname, '..');
  const readers = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') &&
    /provider-share-(direct|executor)-guest|providerShare(DirectSources|ExecutorSources|ExecutorGuest)Core/.test(fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(readers.sort(), ['agent/wave4/providerShareExecutorSourcesCore.ts', 'assembly/provider-share-cutover-execution.ts', 'assembly/provider-share-direct-guest.ts',
    'assembly/provider-share-executor-guest.ts'].map(file => path.normalize(file)));
  for (const file of readers) assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'), /registerHost|hostIpcEntries|hostIpcDomains/);
});

test('a guest task runs on another computer of the owner, which nobody else may use, and its usage reaches the owner once', async t => {
  const f = await owned(t);
  assert.equal((await f.owner.allocate('session-1'))?.deviceId, 'mac-mini');
  assert.deepEqual(f.holders('session-1'), ['mac-mini']);
  assert.deepEqual(f.holders('session-1', OTHER_GUEST), []);
  const chat = await f.mini.converse(GUEST, 'session-1');
  await chat.send('turn-1');
  await until(() => f.owner.tokens() > 0, 'usage');
  await f.mini.direct.refresh();
  assert.equal(f.owner.tokens(), 15);
  assert.deepEqual(f.mini.texts(), ['turn-1']);
  assert.deepEqual(f.owner.link.received, ['direct-usage']);
  await assert.rejects(f.mini.converse(OTHER_GUEST, 'session-1'), /refused/);
  await assert.rejects(f.laptop.converse(GUEST, 'session-1'), /refused/);
  assert.deepEqual(f.laptop.link.received, []);
});

test('a delegated guest may only use the task and the model it was granted', async t => {
  const f = await owned(t);
  await f.owner.allocate('session-1');
  await assert.rejects(f.mini.converse(GUEST, 'session-2'), /not authorized/);
  await assert.rejects(f.mini.converse(GUEST, 'session-1', 'other-model'), /PROVIDER_NOT_ALLOWED/);
  assert.deepEqual(f.mini.engine.starts, []);
});

test('usage kept while the owner computer is unreachable is delivered once, and dropped after an account change', async t => {
  const f = await owned(t);
  await f.owner.allocate('session-1');
  const chat = await f.mini.converse(GUEST, 'session-1');
  f.owner.link.online = false;
  await chat.send('turn-1');
  await until(() => f.mini.texts().length === 1, 'turn');
  await f.mini.direct.refresh();
  assert.equal(f.owner.tokens(), 0);
  f.owner.link.online = true;
  await until(() => { void f.mini.direct.refresh(); return f.owner.tokens() > 0; }, 'usage retry');
  await f.mini.direct.refresh();
  assert.equal(f.owner.tokens(), 15);
  f.owner.link.online = false;
  await chat.send('turn-2');
  await until(() => f.mini.texts().length === 2, 'second turn');
  f.mini.state.owner = 'u2';
  f.owner.link.online = true;
  await f.mini.direct.refresh();
  assert.equal(f.owner.tokens(), 15);
});

test('a turn that ends just after its lease expired is still charged to the guest, but no new turn starts', async t => {
  const f = await owned(t);
  await f.owner.allocate('session-1');
  const chat = await f.mini.converse(GUEST, 'session-1');
  const finish = Promise.withResolvers<void>();
  f.mini.engine.pace.finish = finish.promise;
  await chat.send('turn-1');
  await until(() => f.mini.engine.pace.listening > 0, 'the task to start');
  jump(t, 21 * 60_000);
  assert.deepEqual(f.holders('session-1'), []);
  finish.resolve();
  await until(() => f.owner.tokens() > 0, 'late usage');
  assert.equal(f.owner.tokens(), 15);
  await assert.rejects(chat.send('turn-2'));
  assert.deepEqual(f.mini.texts(), ['turn-1']);
});

test('a turn that outlives the lease it started with is charged under the renewed one', async t => {
  const f = await owned(t);
  await f.owner.allocate('session-1');
  const chat = await f.mini.converse(GUEST, 'session-1');
  const finish = Promise.withResolvers<void>();
  f.mini.engine.pace.finish = finish.promise;
  await chat.send('turn-1');
  await until(() => f.mini.engine.pace.listening > 0, 'the task to start');
  jump(t, 14 * 60_000);
  await f.owner.allocate('session-1');
  await recheck(t, f);
  jump(t, 20 * 60_000);
  assert.deepEqual(f.holders('session-1'), []);
  finish.resolve();
  await until(() => f.owner.tokens() > 0, 'late usage');
  assert.equal(f.owner.tokens(), 15);
});

test('a guest removed while the owner cannot reach the computer running the task is stopped by the next check', async t => {
  const f = await owned(t);
  await f.owner.allocate('session-1');
  const chat = await f.mini.converse(GUEST, 'session-1');
  await chat.send('turn-1');
  await recheck(t, f);
  f.server.state.down = true;
  await recheck(t, f);
  assert.deepEqual(f.holders('session-1'), ['mac-mini']);
  f.server.state.down = false;
  f.mini.link.online = false;
  f.server.grants.clear();
  await recheck(t, f);
  await until(() => f.holders('session-1').length === 0, 'the task to be withdrawn');
  await until(() => f.mini.host.activeControllers().length === 0, 'the task to be closed');
  await assert.rejects(chat.send('turn-2'));
  assert.deepEqual(f.mini.texts(), ['turn-1']);
});

test('a renewal that fails halfway is repaired and the session goes on', async t => {
  const f = await owned(t);
  await f.owner.allocate('session-1');
  f.server.state.onGrant = () => { f.mini.link.online = false; };
  assert.equal(await f.owner.allocate('session-1'), null);
  f.server.state.onGrant = null;
  f.mini.link.online = true;
  await f.owner.direct.refresh();
  assert.equal((await f.owner.allocate('session-1'))?.deviceId, 'mac-mini');
  assert.deepEqual(f.holders('session-1'), ['mac-mini']);
});

test('a guest device the owner has blocked gets no task on another computer and cannot renew one', async t => {
  const f = await owned(t);
  await f.owner.allocate('session-1');
  const grants = f.server.count('/delegations');
  f.owner.state.settings = { remoteControlEnabled: true, agentNetEnabled: false, revokedControllers: ['guest-pc'] };
  assert.equal(await f.owner.allocate('session-1'), null);
  assert.equal(await f.owner.allocate('session-2'), null);
  assert.equal(f.server.count('/delegations'), grants);
  f.owner.state.settings = { remoteControlEnabled: true, agentNetEnabled: false, revokedControllers: [] };
  assert.equal((await f.owner.allocate('session-1'))?.deviceId, 'mac-mini');
});

test('a guest of a share that is still being withdrawn gets no task on another computer and loses the one it has', async t => {
  const f = await owned(t);
  f.owner.state.withdrawing = 'another-share';
  await f.owner.allocate('session-1');
  await f.owner.direct.refresh();
  assert.deepEqual(f.holders('session-1'), ['mac-mini']);
  f.owner.state.withdrawing = SHARE;
  assert.equal(await f.owner.allocate('session-2'), null);
  await f.owner.direct.refresh();
  assert.deepEqual(f.holders('session-1'), []);
});

test('an unreachable computer is skipped and the task goes to the next one', async t => {
  const f = await owned(t);
  f.mini.link.online = false;
  assert.equal((await f.owner.allocate('session-1'))?.deviceId, 'laptop');
  assert.deepEqual(f.holders('session-1'), ['laptop']);
});

test('one session asked for twice at once, or while its computer is unreachable, never runs on two computers', async t => {
  const f = await owned(t);
  const replies = await Promise.all([f.owner.allocate('session-1'), f.owner.allocate('session-1')]);
  assert.deepEqual(replies.map(row => row?.deviceId), ['mac-mini', 'mac-mini']);
  f.mini.link.online = false;
  assert.equal(await f.owner.allocate('session-1'), null);
  await assert.rejects(f.owner.direct.direct.acceptRelay(GUEST, 'session-1', true));
  assert.deepEqual(f.laptop.link.received, []);
  assert.deepEqual(f.holders('session-1'), ['mac-mini']);
});

test('moving a session stops the first computer, even one that was unreachable at that moment', async t => {
  const f = await owned(t);
  const { direct } = f.owner.direct;
  for (const [sessionId, online] of [['session-1', true], ['session-2', false]] as const) {
    const first = await f.owner.allocate(sessionId);
    const chat = await f.mini.converse(GUEST, sessionId);
    const offer = await direct.switch(GUEST, { op: 'direct-switch', sessionId, generation: first!.generation! });
    assert.ok(offer.token);
    f.mini.link.online = online;
    assert.equal(await direct.switched(GUEST, sessionId, offer.token), true);
    assert.equal(f.server.grants.size, 0);
    f.mini.link.online = true;
    await f.owner.direct.refresh();
    assert.deepEqual(f.holders(sessionId), []);
    await assert.rejects(chat.send('late'));
  }
  assert.deepEqual(f.mini.texts(), []);
});

test('an old session continues on the same computer after its lease expires', async t => {
  const f = await owned(t);
  const first = await f.owner.allocate('session-1');
  const chat = await f.mini.converse(GUEST, 'session-1');
  await chat.send('turn-1');
  jump(t, HOUR);
  await assert.rejects(chat.send('expired'));
  assert.deepEqual(f.holders('session-1'), []);
  const again = await f.owner.allocate('session-1');
  assert.equal(again?.deviceId, 'mac-mini');
  assert.notEqual(again?.generation, first?.generation);
  await (await f.mini.converse(GUEST, 'session-1')).send('turn-2');
  assert.deepEqual(f.mini.texts(), ['turn-1', 'turn-2']);
  assert.deepEqual(f.laptop.link.received, []);
});

test('an old session continues on the same computer after the owner computer restarts', async t => {
  const f = await owned(t);
  await f.owner.allocate('session-1');
  await f.owner.stop();
  await assert.rejects(f.owner.direct.direct.allocate(GUEST, { op: 'allocate', sessionId: 'session-1', model: 'gpt', agentKind: 'codex' }), /not ready/);
  const restarted = await f.open();
  assert.deepEqual(f.holders('session-1'), ['mac-mini']);
  assert.equal((await restarted.direct.direct.locate(GUEST, { op: 'direct-locate', sessionId: 'session-1' }))?.deviceId, 'mac-mini');
  assert.equal((await restarted.allocate('session-1'))?.deviceId, 'mac-mini');
  assert.deepEqual(f.laptop.link.received, []);
});

test('a revoked guest loses every task at once and cannot start another', async t => {
  const f = await owned(t);
  await f.owner.allocate('session-1');
  await f.owner.allocate('session-2', OTHER_GUEST);
  const chat = await f.mini.converse(GUEST, 'session-1');
  delete f.owner.state.joined[MEMBER];
  await f.owner.gate.refresh('membership');
  await f.owner.direct.refresh();
  assert.deepEqual(f.holders('session-1'), []);
  assert.deepEqual(f.holders('session-2', OTHER_GUEST), ['mac-mini']);
  assert.deepEqual(f.owner.saved().map(row => row.sessionId), ['session-2']);
  await assert.rejects(chat.send('late'));
  assert.equal(await f.owner.allocate('session-3'), null);
  await assert.rejects(f.owner.allocate('session-1', GUEST, pinned));
  assert.deepEqual(f.mini.texts(), []);
});

for (const [name, change] of [
  ['another owner signs in', f => { f.owner.state.owner = 'u2'; }],
  ['writes are held', f => { f.owner.state.held = true; }],
  ['the access policy changes', f => { f.owner.state.policy++; }],
] as Array<[string, (f: World) => void]>) {
  test(`${name}: a request already under way is dropped before it is granted and nothing more is written`, async t => {
    const f = await owned(t);
    await f.owner.allocate('session-1');
    const block = Promise.withResolvers<void>();
    f.mini.link.block = block.promise;
    const pending = f.owner.allocate('session-2');
    await until(() => f.mini.link.received.filter(op => op === 'caps').length === 2, 'second request');
    const before = bytes(f);
    change(f);
    block.resolve();
    assert.equal(await pending, null);
    assert.equal(bytes(f), before);
    assert.deepEqual(f.holders('session-2'), []);
    assert.equal(f.owner.direct.direct.sessionAllowed(GUEST, 'session-1'), false);
    assert.equal(f.server.count('/delegations'), 1);
  });
}

for (const [name, change] of [
  ['another owner signs in', f => { f.mini.state.owner = 'u2'; }],
  ['writes are held', f => { f.mini.state.held = true; }],
] as Array<[string, (f: World) => void]>) {
  test(`${name} on the computer running the task: the conversation stops there`, async t => {
    const f = await owned(t);
    await f.owner.allocate('session-1');
    const chat = await f.mini.converse(GUEST, 'session-1');
    change(f);
    await assert.rejects(chat.send('late'));
    await assert.rejects(f.mini.converse(GUEST, 'session-1'), /refused/);
    assert.deepEqual(f.mini.texts(), []);
  });
}

for (const [name, lose, restore] of [
  ['device settings', f => { f.owner.state.settings = null; }, f => { f.owner.state.settings = { remoteControlEnabled: true, agentNetEnabled: false, revokedControllers: [] }; }],
  ['group file', f => { f.owner.state.group = 'unreadable'; }, f => { f.owner.state.group = groupOf('mac-mini', 'laptop'); }],
] as Array<[string, (f: World) => void, (f: World) => void]>) {
  test(`an unreadable ${name} refuses new tasks as unavailable without taking the running one away`, async t => {
    const f = await owned(t);
    const first = await f.owner.allocate('session-1');
    const chat = await f.mini.converse(GUEST, 'session-1');
    lose(f);
    assert.equal(await f.owner.allocate('session-2'), null);
    await assert.rejects(f.owner.allocate('session-1', GUEST, pinned), error => {
      assert.match(String(error), /REMOTE_AGENT_UNAVAILABLE/);
      assert.doesNotMatch(String(error), /denied|history/);
      return true;
    });
    await f.owner.direct.refresh();
    assert.equal(f.server.count('/revoke'), 0);
    await chat.send('turn-1');
    assert.deepEqual(f.mini.texts(), ['turn-1']);
    restore(f);
    assert.deepEqual(f.owner.saved().map(row => row.generation), [first?.generation]);
    assert.equal((await f.owner.allocate('session-2'))?.deviceId, 'mac-mini');
  });
}

test('tasks shared from this computer still start while its executor session is not connected, and work for others is refused', async t => {
  const f = await owned(t);
  f.owner.state.delegationReady = false;
  assert.equal((await f.owner.allocate('session-1'))?.deviceId, 'mac-mini');
  const { direct } = f.owner.direct;
  assert.equal(direct.sessionDelegated(GUEST, 'session-1'), false);
  await assert.rejects(direct.delegate('laptop', {
    op: 'delegate', action: 'revoke', shareId: SHARE, memberId: MEMBER, guestDeviceId: 'guest-pc', providerId: GROUP, model: 'gpt', sessionId: 'session-1', generation: 'g',
  }), /not ready/);
  await f.owner.direct.close();
  assert.equal(direct.sessionAllowed(GUEST, 'session-1'), false);
});

test('an encrypted share is refused while encrypted authorization is not connected and never falls back to the plain one', async t => {
  const f = await owned(t);
  f.owner.state.encryptedShare = true;
  f.owner.state.settings!.agentNetEnabled = true;
  assert.equal(await f.owner.allocate('session-1'), null);
  assert.equal(await f.owner.allocate('session-1', GUEST, { prepareStandby: true }), null);
  await assert.rejects(f.owner.allocate('session-1', GUEST, { preferredExecutorDeviceId: 'mac-mini' }),
    error => sharedTaskRecoveryI18nKey(error) === 'sharedTaskRecovery.reason.unsupported');
  assert.equal(f.server.count('/delegations'), 0);
  assert.deepEqual(f.holders('session-1'), []);
  await (await f.owner.converse(GUEST, 'session-1')).send('still served by the computer that shares');
  assert.deepEqual([f.owner.texts(), f.mini.texts(), f.laptop.texts()], [['still served by the computer that shares'], [], []]);
});

for (const online of [true, false]) {
  test(`a direct record left by the desktop version does not lock guests out while its computer is ${online ? 'online' : 'offline'}`, async t => {
    const f = await world(t);
    const old = await writeDesktopDirectRecord(f.space, f.server, 'old-pc', 'old-session');
    if (online) await writeDesktopDirectRecord(f.space, f.server, 'mac-mini', 'kept-session');
    f.mini.link.online = online;
    const owner = await f.open(false);
    await assert.rejects(owner.guests.admission.recover(), /reconciliation incomplete/);
    await owner.guests.admission.recover();
    assert.equal(owner.guests.admission.state().phase, 'ready');
    const target = online ? f.mini : f.laptop;
    assert.equal((await owner.allocate('new-session'))?.deviceId, target.device);
    await (await target.converse(GUEST, 'new-session')).send('new');
    if (online) {
      assert.equal((await owner.allocate('kept-session'))?.deviceId, 'mac-mini');
      await (await f.mini.converse(GUEST, 'kept-session')).send('kept');
    }
    assert.deepEqual(target.texts(), online ? ['new', 'kept'] : ['new']);
    assert.equal(await owner.allocate('old-session'), null);
    assert.ok(f.server.calls.some(row => row.path.endsWith('/revoke') && row.body.generation === old.route.generation));
    await owner.direct.refresh();
    assert.ok(owner.saved().every(row => row.executorDeviceId === 'old-pc' || !!row.delegationSource));
  });
}

test('a desktop record of a computer that left the group is withdrawn', async t => {
  const f = await world(t);
  await writeDesktopDirectRecord(f.space, f.server, 'mac-mini', 'old-session');
  const owner = await f.open(false);
  owner.state.group = groupOf('laptop');
  await owner.guests.admission.recover();
  assert.deepEqual(owner.saved(), []);
  assert.equal(f.server.grants.size, 0);
  assert.equal((await owner.allocate('new-session'))?.deviceId, 'laptop');
});

test('a session moved away from a computer the owner cannot reach is stopped there by the next check, and every turn is charged once', async t => {
  const f = await owned(t);
  const { direct } = f.owner.direct;
  const first = await f.owner.allocate('session-1');
  const chat = await f.mini.converse(GUEST, 'session-1');
  await chat.send('turn-1');
  await until(() => f.owner.tokens() === 15, 'usage of the first turn');
  const offer = await direct.switch(GUEST, { op: 'direct-switch', sessionId: 'session-1', generation: first!.generation! });
  f.mini.link.online = false;
  assert.equal(await direct.switched(GUEST, 'session-1', offer.token!), true);
  assert.equal((await f.owner.allocate('session-1'))?.deviceId, 'laptop');
  await chat.send('turn-2');
  await (await f.laptop.converse(GUEST, 'session-1')).send('turn-3');
  await until(() => f.owner.tokens() === 45, 'usage of both computers');
  await recheck(t, f);
  await until(() => f.holders('session-1').join() === 'laptop', 'the first computer to stop');
  await assert.rejects(chat.send('turn-4'));
  await assert.rejects(f.mini.converse(GUEST, 'session-1'), /refused/);
  f.mini.link.online = true;
  await Promise.all([f.owner.direct.refresh(), f.mini.direct.refresh(), f.laptop.direct.refresh()]);
  assert.equal(f.owner.tokens(), 45);
  assert.deepEqual([f.mini.texts(), f.laptop.texts()], [['turn-1', 'turn-2'], ['turn-3']]);
});

test('a moved session is taken off the first computer in the first round that reaches it, whatever else fails, and its other session stays', async t => {
  const f = await owned(t);
  const { direct } = f.owner.direct;
  const first = await f.owner.allocate('session-1');
  await f.owner.allocate('session-2');
  const offer = await direct.switch(GUEST, { op: 'direct-switch', sessionId: 'session-1', generation: first!.generation! });
  f.mini.link.online = false;
  assert.equal((await f.owner.allocate('other', OTHER_GUEST))?.deviceId, 'laptop');
  assert.equal(await direct.switched(GUEST, 'session-1', offer.token!), true);
  assert.equal((await f.owner.allocate('session-1'))?.deviceId, 'laptop');
  await recheck(t, f);
  assert.deepEqual([f.holders('session-1'), f.holders('session-2')], [['mac-mini', 'laptop'], ['mac-mini']]);
  await f.owner.models.set(GROUP, ['other-model'], OTHER_MEMBER, () => {});
  f.laptop.link.online = false;
  f.mini.link.online = true;
  await f.owner.direct.refresh();
  assert.deepEqual([f.holders('session-1'), f.holders('session-2')], [['laptop'], ['mac-mini']]);
  assert.deepEqual(f.holders('other', OTHER_GUEST), ['laptop']);
});

test('usage on two computers adds up for one guest, and a new usage budget takes the guest off both of them', async t => {
  const f = await owned(t);
  await f.owner.allocate('session-1');
  f.mini.link.online = false;
  await f.owner.allocate('session-2');
  f.mini.link.online = true;
  assert.deepEqual([f.holders('session-1'), f.holders('session-2')], [['mac-mini'], ['laptop']]);
  const chats = [await f.mini.converse(GUEST, 'session-1'), await f.laptop.converse(GUEST, 'session-2')];
  for (const chat of chats) await chat.send('turn-1');
  await until(() => f.owner.tokens() === 30, 'usage of both computers');
  await f.owner.models.set(GROUP, null, MEMBER, () => {}, {
    basis: 'member-input-output-7d', enabled: true, recommendedModel: null, rules: [{ id: 'all', models: ['gpt'], maxPercent: 50 }],
  });
  assert.equal(await f.owner.allocate('session-1'), null);
  assert.equal(await f.owner.allocate('session-3'), null);
  await f.owner.direct.refresh();
  assert.deepEqual([f.holders('session-1'), f.holders('session-2')], [[], []]);
  for (const chat of chats) await assert.rejects(chat.send('turn-2'));
  assert.deepEqual([f.mini.texts(), f.laptop.texts()], [['turn-1'], ['turn-1']]);
  assert.equal(f.owner.tokens(), 30);
  assert.equal((await f.owner.allocate('session-1', OTHER_GUEST))?.deviceId, 'mac-mini');
});

test('a token limit added while one computer is unreachable stops the others at once and that one at its next check', async t => {
  const f = await owned(t);
  await f.owner.allocate('session-1');
  f.mini.link.online = false;
  await f.owner.allocate('session-2');
  const chats = [await f.mini.converse(GUEST, 'session-1'), await f.laptop.converse(GUEST, 'session-2')] as const;
  await f.owner.models.setTokenLimit(GROUP, MEMBER, { basis: 'member-input-output-30d', enabled: true, maxTokens: 20 }, () => {});
  await f.owner.direct.refresh();
  assert.deepEqual([f.holders('session-1'), f.holders('session-2')], [['mac-mini'], []]);
  await assert.rejects(chats[1].send('turn-1'));
  await chats[0].send('turn-1');
  await until(() => f.owner.tokens() === 15, 'usage of the unreachable computer');
  await recheck(t, f);
  await until(() => f.holders('session-1').length === 0, 'the unreachable computer to stop');
  await assert.rejects(chats[0].send('turn-2'));
  assert.equal(await f.owner.allocate('session-1'), null);
  assert.equal(f.owner.tokens(), 15);
});

test('the owner can prove who runs a share while one guest uses two computers, and a withdrawal only ends the proof taken before it', async t => {
  const f = await owned(t);
  const { executors, withdraw } = f.owner.executor;
  await f.owner.allocate('session-1');
  f.mini.link.online = false;
  await f.owner.allocate('session-2');
  assert.deepEqual([f.holders('session-1'), f.holders('session-2')], [['mac-mini'], ['laptop']]);
  const epoch = executors.epoch(SHARE)!;
  assert.equal(executors.delegations(epoch)?.rows.length, 2);
  assert.equal(f.owner.prove(), 'legacy');
  withdraw(SHARE);
  const next = executors.epoch(SHARE)!;
  assert.notEqual(next, epoch);
  assert.equal(executors.delegations(epoch), null);
  assert.equal(f.owner.prove(), 'legacy');
  f.owner.state.encryptedShare = true;
  assert.equal(executors.epoch(SHARE), null);
  assert.equal(f.owner.prove(), 'unknown');
});
