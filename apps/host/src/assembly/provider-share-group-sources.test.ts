import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { PROVIDER_GROUP_REMOTE_CHANNEL, providerShareHostPeer } from '@cindy/device-link';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { DESK, shareGroupFixture, type ShareGroupFixture } from '../test-support/provider-share-group-fixture.ts';
import { until } from '../test-support/provider-share-relay.ts';
import type { ShareWindow } from '../test-support/provider-share-window.ts';
import { DEVICE, latch, LINK, received, request } from '../test-support/provider-share-world.ts';

const READ = 'manage-share:owned';
const CREATE = 'manage-share:create-link';
const OWNED = [{ action: 'manage-share', command: { action: 'owned', range: '7d' } }];
async function turn() { for (let round = 0; round < 32; round++) await new Promise<void>(resolve => { setImmediate(resolve); }); }

type Opened = Awaited<ReturnType<ShareGroupFixture['start']>>;
const reads = (f: ShareGroupFixture) => f.desk.asked.filter(action => action === READ).length;
const windowsFile = () => ownerScopedUserDataPath('provider-share-approval-windows.json');
const savedWatches = (file = windowsFile()) => fs.existsSync(file)
  ? (JSON.parse(fs.readFileSync(file, 'utf8')) as { watches: Array<{ hostDeviceId: string; linkId?: string }> }).watches.map(watch => [watch.hostDeviceId, watch.linkId]) : null;
const wanted = (f: ShareGroupFixture, requestId: string) => { f.desk.requests = [...f.desk.requests, { ...request(requestId), linkId: LINK }]; };

async function look(f: ShareGroupFixture, opened: Opened) {
  const before = reads(f);
  await opened.shares.current()!.refresh();
  await until(() => reads(f) > before, 'the managing computer to be asked');
}
async function shows(f: ShareGroupFixture, window: ShareWindow, expected: string[]) {
  const last = expected.at(-1);
  if (last) await until(() => f.reminders(last) > 0, `${last} to be announced`);
  assert.deepEqual(await f.watched(window), expected);
  for (const requestId of expected) assert.equal(f.reminders(requestId), 1, requestId);
}
async function asksNothing(f: ShareGroupFixture, opened: Opened) {
  const before = f.desk.asked.length;
  await opened.shares.current()!.refresh();
  await turn();
  assert.equal((await f.sources.domain.deviceLink()!.invokeRemote(DESK, PROVIDER_GROUP_REMOTE_CHANNEL, OWNED, { preSend() {} })).ok, true);
  assert.deepEqual(f.desk.asked.slice(before), [READ]);
}
async function running(t: test.TestContext) {
  const f = await shareGroupFixture(t);
  f.wireGroup();
  const opened = await f.start();
  return { f, opened, window: await f.openWindow() };
}
async function watching(t: test.TestContext) {
  const s = await running(t);
  const reply = await s.f.createLink(s.window);
  assert.equal(reply.ok, true, JSON.stringify(reply));
  await look(s.f, s.opened);
  await shows(s.f, s.window, ['request-managed']);
  return s;
}

test('a link made on another computer is watched there, each request is announced once, and deciding it withdraws it for good', async t => {
  const { f, opened, window } = await watching(t);
  assert.deepEqual([f.desk.asked, savedWatches()], [[CREATE, READ], [[DESK, LINK]]]);
  await look(f, opened);
  wanted(f, 'request-second');
  await look(f, opened);
  await shows(f, window, ['request-managed', 'request-second']);

  const listed = f.desk.requests;
  assert.equal((await f.manage(window, { action: 'approve', requestId: 'request-managed' })).ok, true);
  assert.deepEqual(await f.watched(window), ['request-second']);
  f.desk.requests = listed;
  wanted(f, 'request-third');
  await look(f, opened);
  await until(() => f.reminders('request-third') > 0, 'the newest request to be announced');
  assert.deepEqual([await f.watched(window), f.reminders('request-managed')], [['request-second', 'request-third'], 1]);
  assert.equal((await f.manage(window, { action: 'reject', requestId: 'request-second' })).ok, true);
  assert.deepEqual(await f.watched(window), ['request-third']);
});

test('one link registers once; made again, dropped and held, it stays one watch, one question per round and one reminder', async t => {
  const { f, opened, window } = await running(t);
  const registered: unknown[] = [];
  opened.disconnect();
  f.sources.connect(f.activation, { remoteManage: {
    ...opened.remoteManage,
    onApprovalWatchRegistered(watch) { registered.push([watch.hostDeviceId, watch.linkId]); return opened.remoteManage.onApprovalWatchRegistered(watch); },
  } });
  assert.equal((await f.createLink(window)).ok, true);
  assert.deepEqual(registered, [[DESK, LINK]]);
  const round = async () => {
    const asked = f.desk.asked.length;
    await look(f, opened);
    await turn();
    assert.deepEqual([f.desk.asked.slice(asked), savedWatches()], [[READ], [[DESK, LINK]]]);
  };
  await round();
  assert.equal((await f.createLink(window)).ok, true);
  await round();
  f.relay.drop(DEVICE);
  await until(() => !f.link.current!.relay.online(), 'this computer to go offline');
  await until(() => f.link.current!.relay.online(), 'this computer to come back online');
  await round();
  f.hold();
  assert.equal(await f.release(), true);
  assert.equal(await opened.shares.current()!.settled(), true);
  await turn();
  await round();
  await shows(f, window, ['request-managed']);
  assert.deepEqual(registered, [[DESK, LINK], [DESK, LINK]]);
});

test('closing sharing withdraws the watch: the answer in flight is dropped, nothing more is asked, and starting again carries on one watch', async t => {
  const { f, opened, window } = await watching(t);
  const saved = fs.readFileSync(windowsFile(), 'utf8');
  const gate = latch();
  wanted(f, 'request-late');
  f.desk.beforeReply = async action => { if (action === READ) await gate.pass(); };
  await look(f, opened);
  await gate.reached;
  const closing = f.activation.retire();
  assert.equal(f.sources.approvals(), null);
  f.desk.beforeReply = async () => {};
  gate.release();
  await closing;
  const asked = f.desk.asked.length;
  f.notify();
  await turn();
  assert.equal((await f.createLink(window)).ok, false);
  assert.deepEqual([f.desk.asked.length, f.reminders('request-late'), fs.readFileSync(windowsFile(), 'utf8')], [asked, 0, saved]);

  const again = await f.start();
  await look(f, again);
  await until(() => f.reminders('request-late') > 0, 'the watch to carry on');
  assert.deepEqual([savedWatches(), f.reminders('request-late'), f.desk.asked.filter(action => action === CREATE).length], [[[DESK, LINK]], 1, 1]);
  assert.deepEqual(await f.watched(await f.openWindow()), ['request-managed', 'request-late']);
  await f.activation.close();
  assert.equal(f.sources.approvals(), null);
  const closed = f.desk.asked.length;
  f.notify();
  await turn();
  assert.equal(f.desk.asked.length, closed);
});

test('without running sharing to report to, making a link is refused before the other computer hears of it and nothing is saved', async t => {
  const f = await shareGroupFixture(t);
  f.wireGroup();
  const opened = await f.start();
  opened.disconnect();
  const window = await f.openWindow();
  const refusedHere = async () => {
    const asked = f.desk.asked.length;
    assert.equal((await f.createLink(window)).ok, false);
    assert.equal((await f.manage(window, { action: 'owned', range: '7d' })).ok, true);
    assert.deepEqual([f.desk.asked.slice(asked), savedWatches()], [[READ], null]);
  };
  await refusedHere();
  const disconnect = f.sources.connect(f.activation, opened);
  assert.throws(() => f.sources.connect(f.activation, opened), { code: 'PRECONDITION_FAILED' });
  disconnect();
  await refusedHere();
  f.sources.connect(f.activation, opened);
  assert.equal((await f.createLink(window)).ok, true);
  await f.activation.retire();
  assert.equal(f.sources.approvals(), null);
  assert.throws(() => f.sources.connect(f.activation, opened), { code: 'PRECONDITION_FAILED' });
});

for (const reason of ['shutdown', 'toggle-off'] as const) {
  test(`after the other computer closes the connection (${reason}), the late answer is dropped and the watch reopens it and carries on`, async t => {
    const { f, opened, window } = await watching(t);
    const gate = latch();
    wanted(f, 'request-late');
    f.desk.beforeReply = async action => { if (action === READ) await gate.pass(); };
    await look(f, opened);
    await gate.reached;
    const links = f.deskPeer.opened.length;
    const check = f.sources.domain.remoteManage()!.captureConnection(DESK);
    f.deskPeer.close(reason);
    await until(() => f.link.current!.getRemoteLinkCloseEpoch(DESK) === 1, 'the connection to close');
    assert.throws(check, /connection changed/);
    f.desk.beforeReply = async () => {};
    gate.release();
    await turn();
    assert.deepEqual([await f.watched(window), f.reminders('request-late')], [['request-managed'], 0]);

    await look(f, opened);
    await shows(f, window, ['request-managed', 'request-late']);
    assert.deepEqual([f.deskPeer.opened.length, f.desk.asked.filter(action => action === CREATE).length], [links + 1, 1]);
  });
}

test('losing the network pauses the watch, and coming back online continues it without making a new link', async t => {
  const { f, opened, window } = await watching(t);
  f.relay.drop(DEVICE);
  await until(() => !f.link.current!.relay.online(), 'this computer to go offline');
  wanted(f, 'request-offline');
  const asked = f.desk.asked.length;
  await opened.shares.current()!.refresh();
  await turn();
  assert.deepEqual([f.desk.asked.length, await f.watched(window)], [asked, ['request-managed']]);
  await until(() => f.link.current!.relay.online(), 'this computer to come back online');
  await look(f, opened);
  await shows(f, window, ['request-managed', 'request-offline']);
  assert.equal(f.desk.asked.filter(action => action === CREATE).length, 1);
});

test('when the group is replaced mid-read, the old check and answer are worthless and the new group carries the same watch on', async t => {
  const { f, opened, window } = await watching(t);
  const sources = f.sources.domain;
  const check = sources.remoteManage()!.captureConnection(DESK);
  const identity = sources.groupOwner()!.identity;
  check();
  assert.equal(sources.groupOwner()!.identity, identity);
  const gate = latch();
  wanted(f, 'request-late');
  f.desk.beforeReply = async action => { if (action === READ) await gate.pass(); };
  await look(f, opened);
  await gate.reached;
  f.services.groupState.codex = f.codex('codex-2');
  assert.throws(check);
  assert.notEqual(sources.groupOwner()!.identity, identity);
  f.desk.beforeReply = async () => {};
  gate.release();
  await turn();
  assert.deepEqual([await f.watched(window), f.reminders('request-late')], [['request-managed'], 0]);

  await look(f, opened);
  await shows(f, window, ['request-managed', 'request-late']);
  assert.throws(check);
});

test('a hold drops the answer in flight and asks nothing, and the same watch carries on once it ends', async t => {
  const { f, opened, window } = await watching(t);
  const file = fs.readFileSync(windowsFile(), 'utf8');
  const gate = latch();
  wanted(f, 'request-late');
  f.desk.beforeReply = async action => { if (action === READ) await gate.pass(); };
  await look(f, opened);
  await gate.reached;
  f.hold();
  f.desk.beforeReply = async () => {};
  gate.release();
  await turn();
  const asked = f.desk.asked.length;
  f.notify();
  assert.equal((await f.createLink(window)).ok, false);
  assert.equal((await f.saveFast(window, false)).ok, false);
  await turn();
  assert.deepEqual([f.desk.asked.length, f.reminders('request-late'), f.told, fs.readFileSync(windowsFile(), 'utf8')], [asked, 0, [], file]);

  assert.equal(await f.release(), true);
  assert.equal(await opened.shares.current()!.settled(), true);
  await until(() => f.reminders('request-late') > 0, 'the watch to carry on');
  await shows(f, window, ['request-managed', 'request-late']);
  assert.equal((await f.saveFast(window, false)).ok, true);
  assert.deepEqual(f.told, ['codex-1']);
});

test('switching accounts leaves the first account’s watch behind: its answer, its hooks and its file never touch the second account', async t => {
  const { f, opened, window } = await watching(t);
  const firstFile = windowsFile(), saved = fs.readFileSync(firstFile, 'utf8');
  const gate = latch();
  wanted(f, 'request-late');
  f.desk.beforeReply = async action => { if (action === READ) await gate.pass(); };
  await look(f, opened);
  await gate.reached;
  await f.enter('share-group-second');
  assert.equal(f.sources.approvals(), null);
  f.desk.beforeReply = async () => {};
  gate.release();
  await f.activation.retire();
  await f.retireGroup();
  const again = await f.start();
  const second = await f.openWindow();
  opened.remoteManage.onApprovalWatchRegistered({ hostDeviceId: DESK, providerId: 'anthropic', linkId: LINK, until: Date.now() + 60_000, readShares: () => assert.fail('an old account was read') });
  await asksNothing(f, again);
  assert.deepEqual([await f.watched(second), f.reminders('request-late'), savedWatches()], [[], 0, null]);
  assert.equal((await f.createLink(window)).ok, false);

  f.desk.linkId = 'b'.repeat(64);
  f.desk.requests = [{ ...request('request-second'), linkId: f.desk.linkId }];
  assert.equal((await f.createLink(second)).ok, true);
  await look(f, again);
  await shows(f, second, ['request-second']);
  opened.disconnect();
  assert.ok(f.sources.approvals());
  assert.deepEqual([savedWatches(), fs.readFileSync(firstFile, 'utf8')], [[[DESK, f.desk.linkId]], saved]);
  const owner = getActiveDataOwnerPushStamp().dataOwnerId;
  assert.ok(f.events.filter(event => JSON.stringify(event).includes('request-second')).every(event => event.ownerStamp?.dataOwnerId === owner));
});

test('a changed Fast policy tells the group in charge exactly once, and is refused before saving while no group can be told', async t => {
  const { f, window } = await running(t);
  const policy = () => JSON.stringify(Object.entries(f.files()).filter(([file]) => /fast/i.test(file)));
  assert.equal((await f.saveFast(window, false)).ok, true);
  assert.deepEqual(f.told, ['codex-1']);
  assert.equal((await f.saveFast(window, false)).ok, true);
  assert.deepEqual(f.told, ['codex-1']);

  let saved = policy();
  f.services.groupState.codex = f.codex('codex-2');
  assert.equal((await f.saveFast(window, true)).ok, false);
  assert.deepEqual([policy(), f.told], [saved, ['codex-1']]);
  await f.retireGroup();
  assert.equal((await f.saveFast(window, true)).ok, true);
  assert.deepEqual(f.told, ['codex-1', 'codex-2']);

  await f.closeGroup();
  saved = policy();
  const { identity } = f.sources.domain.groupOwner()!;
  assert.notEqual(f.sources.domain.groupOwner()!.identity, identity);
  assert.equal(f.sources.domain.remoteManage(), null);
  assert.equal((await f.saveFast(window, false)).ok, false);
  assert.deepEqual([policy(), f.told], [saved, ['codex-1', 'codex-2']]);
  f.group.host = null;
  assert.equal(f.sources.domain.remoteManage(), null);
  assert.equal((await f.saveFast(window, false)).ok, false);
  assert.equal(policy(), saved);
  assert.equal(f.told.length, 2);
});

test('sharing gets only named ports, and its one way out reads nothing but the shares managed on a computer of the same account', async t => {
  const { f } = await running(t);
  const link = f.sources.domain.deviceLink()!;
  assert.deepEqual(Object.keys(link).sort(), ['abortProviderShareReshare', 'createReceivedCatalogInvoke', 'getKnownDeviceName', 'invokeRemote', 'providerShareRuns', 'state']);
  assert.deepEqual(Object.keys(f.group.host!.owner.shareGroup()!).sort(), ['captureWatchConnection', 'notifyFastPolicyChanged']);
  let checked = 0;
  const preSend = () => { checked++; };
  const unsupported = { code: 'UNSUPPORTED_CAPABILITY' }, refused = { code: 'PRECONDITION_FAILED' }, denied = { code: 'PERMISSION_DENIED' };
  const rejected: Array<[Parameters<typeof link.invokeRemote>, object]> = [
    [[DESK, 'maker:provider:list', OWNED, { preSend }], unsupported],
    [[DESK, PROVIDER_GROUP_REMOTE_CHANNEL, [], { preSend }], unsupported],
    [[DESK, PROVIDER_GROUP_REMOTE_CHANNEL, [...OWNED, {}], { preSend }], unsupported],
    [[DESK, PROVIDER_GROUP_REMOTE_CHANNEL, [{ action: 'manage-share', command: { action: 'owned', range: '30d' } }], { preSend }], unsupported],
    [[DESK, PROVIDER_GROUP_REMOTE_CHANNEL, [{ action: 'manage-share', command: { action: 'create-link', providerId: 'anthropic' } }], { preSend }], unsupported],
    [[DESK, PROVIDER_GROUP_REMOTE_CHANNEL, OWNED], refused],
    [[DEVICE, PROVIDER_GROUP_REMOTE_CHANNEL, OWNED, { preSend }], denied],
    [[providerShareHostPeer(received.shareId, received.hostDeviceId), PROVIDER_GROUP_REMOTE_CHANNEL, OWNED, { preSend }], denied],
  ];
  for (const [args, error] of rejected) await assert.rejects(link.invokeRemote(...args), error, JSON.stringify(args));
  assert.deepEqual([f.desk.asked, f.deskPeer.opened.length, checked], [[], 0, 0]);
  await assert.rejects(link.invokeRemote(DESK, PROVIDER_GROUP_REMOTE_CHANNEL, OWNED, { preSend() { throw new Error('the watch ended'); } }), /the watch ended/);
  assert.deepEqual([f.desk.asked, f.deskPeer.opened.length], [[], 0]);
  assert.equal((await link.invokeRemote(DESK, PROVIDER_GROUP_REMOTE_CHANNEL, OWNED, { preSend })).ok, true);
  assert.deepEqual([f.desk.asked, checked > 0], [[READ], true]);
});

test('only the cutover loads the group sources, and only the group assembly loads their core', () => {
  const root = path.join(import.meta.dirname, '..');
  const users = (pattern: RegExp) => fs.readdirSync(root, { recursive: true }).map(String)
    .filter(file => /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') && pattern.test(fs.readFileSync(path.join(root, file), 'utf8'))).sort();
  const own = path.join('assembly', 'provider-share-group-sources.ts');
  assert.deepEqual(users(/from '[^']*provider-share-group-sources\.js'/), [path.join('assembly', 'provider-share-cutover.ts')]);
  assert.deepEqual(users(/from '[^']*providerShareGroupSourcesCore\.js'/), [path.join('assembly', 'provider-group-owner.ts'), path.join('assembly', 'provider-share-cutover-execution.ts'), own]);
  assert.deepEqual(users(/\bshareApprovals: /).filter(file => file !== path.join('assembly', 'provider-group', 'provider-group-host.ts')), ['main.ts']);
});
