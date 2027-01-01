import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  GUEST, OWNER, SHARE, createShareServer, shareComputer, shareWorkspace, until, type ShareNetwork,
} from '../test-support/share-direct-computers.js';

async function away(t: TestContext) {
  const space = shareWorkspace(t);
  const server = createShareServer();
  const network: ShareNetwork = new Map();
  const mini = await shareComputer(space, server, network, 'mac-mini');
  const laptop = await shareComputer(space, server, network, 'laptop');
  await mini.connectStandby().connected();
  await laptop.connectStandby().connected();
  const back = () => shareComputer(space, server, network, OWNER, { group: ['mac-mini', 'laptop'] });
  const members = () => fs.readFileSync(path.join(laptop.dir, 'provider-share-standby-members.json'), 'utf8');
  return { server, mini, laptop, back, members };
}

test('while the owner computer is away the assigned standby computer carries on, and the owner imports its usage once', async t => {
  const f = await away(t);
  f.server.state.assignments = [f.server.assign('laptop', 'session-1')];
  const chat = await f.laptop.converse(GUEST, 'session-1');
  await chat.send('turn-1');
  assert.deepEqual(f.laptop.texts(), ['turn-1']);
  await until(() => f.server.count('/complete') === 1, 'turn completion');
  assert.ok(f.server.count('/accept') >= 1);
  await until(() => f.server.state.usage.length === 1, 'usage report');
  await f.laptop.executor.usage.flush();
  assert.equal(f.server.state.usage.length, 1);
  await assert.rejects(f.mini.converse(GUEST, 'session-1'), /refused/);
  const owner = await f.back();
  await owner.executor.usage.import(SHARE);
  await owner.executor.usage.import(SHARE);
  assert.equal(owner.tokens(), 15);
});

test('a turn reassigned to another computer is not run by the first one', async t => {
  const f = await away(t);
  f.server.state.assignments = [f.server.assign('laptop', 'session-1')];
  const chat = await f.laptop.converse(GUEST, 'session-1');
  f.server.state.assignments = [f.server.assign('mac-mini', 'session-1')];
  await assert.rejects(chat.send('turn-1'), /another computer/);
  assert.deepEqual(f.laptop.texts(), []);
  await (await f.mini.converse(GUEST, 'session-1')).send('turn-1');
  assert.deepEqual([f.laptop.texts(), f.mini.texts()], [[], ['turn-1']]);
  await f.laptop.executor.usage.flush();
  assert.equal(f.laptop.allowed(GUEST, 'session-1'), false);
});

test('a guest removed while the owner is away is stopped and cleaned up, and may use the computer again after joining again', async t => {
  const f = await away(t);
  f.server.state.assignments = [f.server.assign('laptop', 'session-1')];
  const chat = await f.laptop.converse(GUEST, 'session-1');
  assert.match(f.members(), /joinedAt/);
  Object.assign(f.server.state, { joinedAt: null, assignments: [] });
  await f.laptop.executor.usage.flush();
  assert.equal(f.laptop.allowed(GUEST, 'session-1'), false);
  await assert.rejects(chat.send('late'));
  assert.doesNotMatch(f.members(), /joinedAt/);
  assert.equal(f.laptop.executor.factory.fence(GUEST), 'none');
  Object.assign(f.server.state, { joinedAt: 9, assignments: [f.server.assign('laptop', 'session-1')] });
  await (await f.laptop.converse(GUEST, 'session-1')).send('again');
  assert.deepEqual(f.laptop.texts(), ['again']);
});

for (const [name, lose, restore] of [
  ['share list', f => { f.laptop.state.rosterReadable = false; }, f => { f.laptop.state.rosterReadable = true; }],
  ['device settings', f => { f.laptop.state.settings = null; }, f => { f.laptop.state.settings = { remoteControlEnabled: true, agentNetEnabled: false, revokedControllers: [] }; }],
] as Array<[string, (f: Awaited<ReturnType<typeof away>>) => void, (f: Awaited<ReturnType<typeof away>>) => void]>) {
  test(`a standby computer that cannot read its ${name} refuses without asking the server, and works again once it can`, async t => {
    const f = await away(t);
    f.server.state.assignments = [f.server.assign('laptop', 'session-1')];
    lose(f);
    await assert.rejects(f.laptop.converse(GUEST, 'session-1'), /refused/);
    assert.equal(f.server.count('/prepare'), 0);
    restore(f);
    await (await f.laptop.converse(GUEST, 'session-1')).send('turn-1');
    assert.deepEqual(f.laptop.texts(), ['turn-1']);
  });
}

test('an unreadable standby member file blocks the guest instead of counting as a new one', async t => {
  const f = await away(t);
  f.server.state.assignments = [f.server.assign('laptop', 'session-1')];
  const file = path.join(f.laptop.dir, 'provider-share-standby-members.json');
  fs.writeFileSync(file, '{broken');
  assert.equal(f.laptop.executor.factory.fence(GUEST), 'unreadable');
  await assert.rejects(f.laptop.converse(GUEST, 'session-1'), /refused/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
});

test('an encrypted share gets no standby through the plain service', async t => {
  const f = await away(t);
  f.server.state.assignments = [f.server.assign('laptop', 'session-1')];
  f.laptop.state.encryptedShare = true;
  await assert.rejects(f.laptop.converse(GUEST, 'session-1'), /refused/);
  await f.laptop.executor.usage.import(SHARE);
  assert.deepEqual(f.server.calls, []);
});

test('the computer that shares never prepares itself as its own standby', async t => {
  const f = await away(t);
  const owner = await f.back();
  owner.connectStandby();
  f.server.state.assignments = [f.server.assign(OWNER, 'session-1')];
  await assert.rejects(owner.session.standby.prepare(GUEST, 'session-1', {
    signal: new AbortController().signal, current() {}, check() {},
  }).then(() => { if (!owner.allowed(GUEST, 'session-1')) throw new Error('not prepared'); }), /not prepared/);
  assert.equal(f.server.count('/prepare'), 0);
});
