import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { findHostIpcEntry, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { botGroupMembers } from '../../../desktop/src/main/localDb/schema.js';
import { botGroupFolderPath } from '../../../desktop/src/main/maker-ipc/botGroupWorkDir.js';
import { MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createLocalRoomFixture, createPlanFixture } from './wave4-group-rooms.fixture.js';

const group = (action: string) => 'maker:bot-group:' + action;
const create = group('create'), update = group('update'), members = group('set-members');
const remove = group('delete'), resume = group('continue'), stop = group('stop');
const six = [create, update, members, remove, resume, stop];
const turns = async (count = 40) => { for (let turn = 0; turn < count; turn++) await new Promise(resolve => setImmediate(resolve)); };
async function until(ready: () => boolean) {
  const started = Date.now();
  while (!ready() && Date.now() - started < 10_000) await turns(5);
  assert.ok(ready());
}
type Fixture = Awaited<ReturnType<typeof createLocalRoomFixture>>;
type Page = Awaited<ReturnType<Fixture['window']>>;
const changes = (page: Page) => page.pushed.filter(event => event.channel === MAKER_PUSH.BOT_GROUP_CHANGED)
  .map(event => (event.payload as { change: string }).change).filter(change => change !== 'round' && change !== 'messages');
const roster = (f: Fixture) => f.client.drizzle.select({ botId: botGroupMembers.botId }).from(botGroupMembers).all()
  .map(row => row.botId).sort();
const argsFor = (channel: string, groupId: string) => channel === stop ? [groupId, 'all'] : [payloadFor(channel, groupId)];
const payloadFor = (channel: string, groupId: string) => channel === create ? { name: '群', botIds: ['one', 'two'] }
  : channel === update ? { groupId, name: '改名' } : channel === members ? { groupId, botIds: ['one', 'three'] } : groupId;

async function windows(t: Parameters<typeof createLocalRoomFixture>[0]) {
  const f = await createLocalRoomFixture(t);
  const a = await f.window('main'), b = await f.window('secondary');
  await Promise.all([a.start(), b.start()]);
  return { f, a, b };
}

async function created(page: Page, name = '原群') {
  const response = await page.room(create, { name, botIds: ['one', 'two'] });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return (response.body.result as { groupId: string }).groupId;
}

test('a local account runs all six group keys through two authenticated native windows', async t => {
  const { f, a, b } = await windows(t);
  const { entries } = await (await a.manifest()).json() as { entries: Array<{ channel: string; fingerprint: string }> };
  for (const channel of six) {
    const entry = findHostIpcEntry(channel)!;
    assert.ok(entry.nativeOnly && entry.documentScope === 'connection' && entry.access === 'write' && entry.awaitsAcceptedWork);
    assert.deepEqual(entries.find(item => item.channel === channel), { channel, fingerprint: hostIpcFingerprint(entry) });
  }
  const groupId = await created(a, '周末出游');
  assert.deepEqual((await b.room(update, { groupId, name: '周末计划', speakingMode: 'sequential' })).body.result, { ok: true });
  assert.deepEqual((await a.room(members, { groupId, botIds: ['one', 'two', 'three'] })).body.result, { ok: true });
  f.endRound(groupId, ['one', 'two']);
  assert.deepEqual((await b.room(resume, groupId)).body.result, { ok: true });
  await until(() => f.dispatches.length === 1);
  assert.equal(f.lanes[0].title, '群聊·one · 周末计划');
  assert.equal(await f.reply(f.dispatches[0], '我来订票'), true);
  await until(() => f.dispatches.length === 2);
  assert.equal(await f.reply(f.dispatches[1], '我查天气'), true);
  const ended = () => f.messages(groupId).filter(row => row.kind === 'round-end').length === 2;
  for (let answered = 2; !ended(); answered++) {
    await until(() => ended() || f.dispatches.length > answered);
    if (!ended()) assert.equal(await f.reply(f.dispatches[answered], 'NO_REPLY'), true);
  }
  assert.deepEqual(f.messages(groupId).filter(row => row.authorKind === 'bot').map(row => [row.authorBotId, row.content]),
    [['one', '我来订票'], ['two', '我查天气']]);
  assert.deepEqual((await a.room(stop, groupId)).body.result, { ok: true });
  const folder = botGroupFolderPath(ownerScopedUserDataPath(), groupId);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'notes.md'), 'keep');
  assert.deepEqual((await b.room(remove, groupId)).body.result, { ok: true });
  assert.equal(fs.existsSync(path.dirname(folder)), false);
  const bin = path.join(ownerScopedUserDataPath(), 'bot-groups-recycled');
  const [recycled] = fs.readdirSync(bin);
  assert.ok(recycled.startsWith(groupId));
  assert.equal(fs.readFileSync(path.join(bin, recycled, 'files', 'notes.md'), 'utf8'), 'keep');
  assert.deepEqual(f.groups(), []);
  await until(() => changes(a).length === 4 && changes(b).length === 4);
  assert.deepEqual(changes(a), ['created', 'updated', 'updated', 'deleted']);
  assert.ok(a.pushed.some(event => event.type === 'group_resource_changed' && event.groupId === groupId));
  assert.deepEqual(f.warnings, []);
});

test('foreign documents, missing streams, browser origins, device callers and stale contracts never reach the group writer', async t => {
  const { f, a, b } = await windows(t);
  const groupId = await created(a);
  const before = f.groups().length;
  for (const channel of six) {
    const body = { args: argsFor(channel, groupId), documentTicket: a.ticket };
    assert.equal((await b.post(channel, body, a.doc.id)).status, 403, channel);
    assert.equal((await a.post(channel, { ...body, documentTicket: b.ticket }, a.doc.id)).status, 403, channel);
    assert.equal((await a.post(channel, body, a.doc.id, '')).status, 403, channel);
    assert.equal((await a.post(channel, body, a.doc.id, undefined, 'https://invalid.example')).status, 403, channel);
    assert.equal((await f.device(channel, a.headers, body)).status, 403, channel);
  }
  assert.equal(f.groups().length, before);
  assert.deepEqual(f.groups().map(row => row.name), ['原群']);
  assert.deepEqual(f.dispatches, []);
});

test('a hold before the write commits nothing, dispatches nothing and notifies nobody', async t => {
  const { f, a } = await windows(t);
  const groupId = await created(a);
  f.endRound(groupId, ['one']);
  await until(() => changes(a).length === 1);
  f.hold();
  for (const channel of six) assert.notEqual((await a.invoke(channel, argsFor(channel, groupId))).status, 200, channel);
  await turns();
  assert.deepEqual(f.groups().map(row => row.name), ['原群']);
  assert.deepEqual(f.dispatches, []);
  assert.deepEqual(changes(a), ['created']);
});

test('a hold during a running round refuses the late reply with no write, next dispatch or event', async t => {
  const { f, a } = await windows(t);
  const groupId = await created(a);
  f.endRound(groupId, ['one', 'two']);
  assert.deepEqual((await a.room(resume, groupId)).body.result, { ok: true });
  await until(() => f.dispatches.length === 1);
  await turns();
  const seen = a.pushed.length;
  f.hold();
  assert.equal(await f.reply(f.dispatches[0], '迟到'), false);
  f.unhold();
  assert.equal(await f.reply(f.dispatches[0], '迟到'), false);
  await turns();
  assert.equal(f.dispatches.length, 1);
  assert.deepEqual(f.messages(groupId).filter(row => row.authorKind === 'bot'), []);
  assert.equal(a.pushed.length, seen);
});

test('a write committed before a hold still reaches its caller without notifying anyone', async t => {
  const { f, a } = await windows(t);
  f.txHooks.after = name => { if (name === 'botGroups.create') f.hold(); };
  const response = await a.room(create, { name: '已提交', botIds: ['one', 'two'] });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const { groupId } = response.body.result as { ok: true; groupId: string };
  assert.deepEqual(f.groups().map(row => [row.id, row.name]), [[groupId, '已提交']]);
  await turns();
  assert.deepEqual(changes(a), []);
});

test('a hold released right after the commit still withholds the stale notification', async t => {
  const { f, a } = await windows(t);
  f.txHooks.after = name => { if (name === 'botGroups.create') { f.hold(); f.unhold(); } };
  const response = await a.room(create, { name: '短暂暂停', botIds: ['one', 'two'] });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  f.txHooks.after = undefined;
  const { groupId } = response.body.result as { ok: true; groupId: string };
  await turns();
  assert.deepEqual(changes(a), []);
  assert.deepEqual((await a.room(update, { groupId, name: '恢复后' })).body.result, { ok: true });
  await until(() => changes(a).length === 1);
  assert.deepEqual(changes(a), ['updated']);
});

for (const [name, change, lasting] of [
  ['a lost lease', (f: Fixture) => f.releaseLease(), true],
  ['another account', (f: Fixture) => configureHostOwner({ userDataDir: f.profile, ownerId: 'successor', mode: 'cloud' }), true],
  ['a replaced database', () => { const { client, userId } = getCurrentDbClientSnapshot()!; clearCurrentDbClient(client);
    setCurrentDbClient(client, userId); }, true],
  ['a retired owner', (f: Fixture) => f.retireOwner(), true],
] as const) {
  test(`${name} before the write refuses the commit and every later local group key`, async t => {
    const { f, a } = await windows(t);
    const groupId = await created(a);
    f.endRound(groupId, ['one']);
    await until(() => changes(a).length === 1);
    f.txHooks.before = () => change(f);
    assert.notEqual((await a.room(members, { groupId, botIds: ['one', 'three'] })).status, 200);
    f.txHooks.before = undefined;
    assert.deepEqual(roster(f), ['one', 'two']);
    if (lasting) for (const channel of six)
      assert.notEqual((await a.invoke(channel, argsFor(channel, groupId))).status, 200, channel);
    await turns();
    assert.deepEqual(f.groups().map(row => row.name), ['原群']);
    assert.deepEqual(roster(f), ['one', 'two']);
    assert.deepEqual(f.dispatches, []);
    assert.deepEqual(changes(a), ['created']);
  });
}

test('a retired window document cannot reach the group writer while the other window still can', async t => {
  const { f, a, b } = await windows(t);
  const groupId = await created(a);
  assert.equal((await a.retire()).status, 200);
  for (const channel of six) assert.notEqual((await a.invoke(channel, argsFor(channel, groupId))).status, 200, channel);
  assert.deepEqual(f.groups().map(row => row.name), ['原群']);
  assert.deepEqual((await b.room(update, { groupId, name: '仍可用' })).body.result, { ok: true });
  assert.deepEqual(f.groups().map(row => row.name), ['仍可用']);
});

type Cloud = Awaited<ReturnType<typeof createPlanFixture>>;
const cloudPayload = (f: Cloud, channel: string) => channel === create ? { name: '云群', botIds: ['one', 'two'] }
  : channel === update ? { groupId: f.groupId, name: '云群改名' } : channel === members ? { groupId: f.groupId, botIds: ['one'] }
    : f.groupId;
const cloudArgs = (f: Cloud, channel: string) => [cloudPayload(f, channel)];
const cloudAsk = (page: Awaited<ReturnType<Cloud['window']>>, f: Cloud, channel: string) => page.invoke(channel, cloudArgs(f, channel));
const running = (f: Cloud) => f.executions.push({ id: randomUUID(), status: 'running', bot_id: f.bots[0].id, requester_id: f.self,
  plan_id: null, source_message_id: f.rootId });
async function cloudWindows(t: Parameters<typeof createPlanFixture>[0]) {
  const f = await createPlanFixture(t);
  const a = await f.window('main'), b = await f.window('secondary');
  await Promise.all([a.start(), b.start()]);
  running(f);
  return { f, a, b };
}
const writeRoutes = (f: Cloud) => f.calls.filter(route => route.startsWith('/conversations') && !route.endsWith('/snapshot')
  && !route.includes('?') && !route.endsWith('/executions') && !route.endsWith('/plans'));

test('cloud stop all is denied without controlling an execution, while a single argument stops it once', async t => {
  const { f, a, b } = await cloudWindows(t);
  const controls = () => f.calls.filter(route => route.endsWith('/control'));
  for (const page of [a, b]) {
    const denied = await page.invoke(stop, [f.groupId, 'all']);
    assert.equal(denied.status, 200, JSON.stringify(denied.body));
    assert.deepEqual({
      ok: denied.body.result.ok, errorCode: denied.body.result.errorCode,
      controls: controls(), writes: f.writes.length, status: f.executions[0].status,
    }, { ok: false, errorCode: 'PERMISSION_DENIED', controls: [], writes: 0, status: 'running' });
  }
  assert.deepEqual((await a.room(stop, f.groupId)).body.result, { ok: true });
  assert.deepEqual(controls(), ['/conversations/' + f.groupId + '/executions/' + f.executions[0].id + '/control']);
  assert.equal(f.writes.length, 1);
  assert.equal(f.executions[0].status, 'stopping');
});

test('local stop all closes the running lane and rejects its late reply', async t => {
  const { f, a, b } = await windows(t);
  const groupId = await created(a);
  f.endRound(groupId, ['one', 'two']);
  assert.deepEqual((await a.room(resume, groupId)).body.result, { ok: true });
  await until(() => f.dispatches.length === 1);
  assert.deepEqual((await b.invoke(stop, [groupId, 'all'])).body.result, { ok: true });
  assert.deepEqual(f.stopped, ['close:' + f.dispatches[0].targetSessionId]);
  assert.equal(await f.reply(f.dispatches[0], '迟到'), false);
  assert.equal(f.dispatches.length, 1);
});

test('a cloud account routes the same six keys to the original cloud room through the room grant', async t => {
  const { f, a, b } = await cloudWindows(t);
  const base = '/conversations/' + f.groupId;
  const created = await a.room(create, cloudPayload(f, create));
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.match((created.body.result as { groupId: string }).groupId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(f.writes.at(-1)?.participants, f.bots.map(bot => bot.id));
  assert.deepEqual((await b.room(update, { groupId: f.groupId, name: '云群改名', slowmodeSeconds: 15, topicPostSlowmodeSeconds: 60 })).body.result, { ok: true });
  assert.equal(f.writes.at(-1)?.name, '云群改名');
  assert.equal(f.writes.at(-1)?.slowmodeSeconds, 15);
  assert.equal(f.writes.at(-1)?.topicPostSlowmodeSeconds, 60);
  assert.deepEqual((await a.room(members, cloudPayload(f, members))).body.result, { ok: true });
  assert.deepEqual((await b.room(resume, f.groupId)).body.result, { ok: true });
  assert.deepEqual((await cloudAsk(a, f, stop)).body.result, { ok: true });
  assert.equal(f.executions[0].status, 'stopping');
  assert.deepEqual((await b.room(remove, f.groupId)).body.result, { ok: true });
  const routes = writeRoutes(f);
  assert.deepEqual(routes.filter(route => !route.startsWith(base)), ['/conversations']);
  for (const tail of ['', '/messages/' + f.rootId + '/continue', '/executions/' + f.executions[0].id + '/control'])
    assert.ok(routes.includes(base + tail), tail);
  assert.ok(f.writes.every(body => typeof body.operationId === 'string'));
});

for (const channel of six)
  test(`a cloud hold before ${channel} reaches the server commits nothing and refuses every later key`, async t => {
    const { f, a } = await cloudWindows(t);
    f.hooks.before = f.hold;
    assert.notEqual((await cloudAsk(a, f, channel)).status, 200);
    delete f.hooks.before;
    for (const later of six) assert.notEqual((await cloudAsk(a, f, later)).status, 200, later);
    assert.equal(f.writes.length, 0);
    assert.equal(f.executions[0].status, 'running');
  });

for (const channel of six)
  test(`a lost cloud receipt for ${channel} reports RESULT_UNKNOWN without resending`, async t => {
    const { f, a } = await cloudWindows(t);
    f.hooks.after = () => { throw new Error('Lost group response'); };
    const answer = await cloudAsk(a, f, channel);
    assert.equal(answer.body.error?.code, 'RESULT_UNKNOWN', JSON.stringify(answer.body));
    assert.equal(f.writes.length, 1);
  });

for (const channel of six)
  test(`a revoked cloud grant after ${channel} commits refuses delivery of the result`, async t => {
    const { f, a } = await cloudWindows(t);
    f.hooks.after = channel === create ? () => configureHostOwner({ userDataDir: f.profile, ownerId: 'another' })
      : () => f.membershipChange(true);
    const answer = await cloudAsk(a, f, channel);
    assert.notEqual(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.result, undefined);
    assert.equal(f.writes.length, 1);
  });

test('a cloud window from another account or a retired document never reaches the cloud room', async t => {
  const { f, a, b } = await cloudWindows(t);
  assert.equal((await a.retire()).status, 200);
  for (const channel of six) {
    assert.notEqual((await cloudAsk(a, f, channel)).status, 200, channel);
    const body = { args: cloudArgs(f, channel), documentTicket: b.ticket };
    assert.equal((await a.post(channel, body, b.doc.id)).status, 403, channel);
    assert.equal((await b.post(channel, body, b.doc.id, '')).status, 403, channel);
    assert.equal((await b.post(channel, body, b.doc.id, undefined, 'https://invalid.example')).status, 403, channel);
    assert.equal((await f.device(channel, b.headers, body)).status, 403, channel);
  }
  assert.equal(f.writes.length, 0);
});
