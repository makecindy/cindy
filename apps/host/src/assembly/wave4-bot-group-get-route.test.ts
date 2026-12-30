import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { announceHostWindowKey } from '../../../desktop/src/main/host-delegation.js';
import { createHostWindowRoles } from '../../../desktop/src/main/hostWindowRoleCore.js';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { botGroups } from '../../../desktop/src/main/localDb/schema.js';
import { createSqliteChatHistoryStore } from '../../../desktop/src/main/maker-ipc/chatHistoryStore.js';
import { createChatThreadIndexCache } from '../../../desktop/src/main/maker-ipc/chatThreadIndexCache.js';
import { chatMigrationReceipts } from '../../../desktop/src/main/maker-ipc/chatMigrationReceipts.js';
import { ServerApiError } from '../../../desktop/src/main/serverApiClient.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createRoomFixture } from './wave4-group-rooms.fixture.js';

const channel = 'maker:bot-group:get';
const settled = 700;

function fixture(context: TestContext, topicRename?: boolean) {
  return createRoomFixture(context, (instanceId, parent) => {
    announceHostWindowKey({ instanceId, baseUrl: 'http://127.0.0.1', token: randomUUID() }, parent);
  }, (role, deny) => {
    const frame = { parent: null, isDestroyed: () => false, url: 'file:///index.html' + (role === 'secondary' ? '?secondaryWindow=1' : ''),
      send: deny };
    const sender = { mainFrame: frame, isDestroyed: () => false };
    const win = { webContents: sender, isDestroyed: () => false } as unknown as Electron.BrowserWindow;
    const roles = createHostWindowRoles({ main: () => role === 'main' ? win : null,
      fromSender: () => win, secondary: () => role === 'secondary', trusted: candidate => candidate === win,
      shell: address => address === 'file:///index.html' });
    return { ready: roles.ready, open(doc, stream, owner, born) {
      roles.capture({ sender, senderFrame: frame } as unknown as Electron.IpcMainInvokeEvent, doc);
      const proof = roles.open(doc.id, doc.abort.signal, stream, { ...owner, canEnterApp: true }, born, () => true);
      return proof?.metadata;
    } };
  }, { includeProposedPlan: true, topicRename });
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function opened(f: Fixture, role: 'main' | 'secondary') {
  const win = await f.window(role);
  const ticket = await win.start();
  const get = (groupId: string, options?: Record<string, unknown>) => win.post(channel, {
    args: options === undefined ? [groupId] : [groupId, options], documentTicket: ticket,
  });
  return { win, get };
}

function files(namespace: string) {
  const root = ownerScopedUserDataPath(namespace);
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.json')).sort();
}

const cached = () => ({ display: files('chat-history'), threads: files('host-chat-thread-index') });

async function settles<T>(read: () => T | Promise<T>, done: (value: T) => boolean, label: string) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) assert.fail(label + ': ' + JSON.stringify(value));
    // real-wait: the delayed cache writer and the room history commit run on real timers in the loopback Host
    await delay(20);
  }
}

const written = (expected: number, label: string) => settles(cached, ({ display, threads }) =>
  display.length === expected && threads.length === expected, label);

function roomHistory(f: Fixture) {
  const owner = getCurrentDbClientSnapshot();
  assert.ok(owner);
  return createSqliteChatHistoryStore(owner.client, f.endpoint(), f.self, f.self, () => true).read(f.groupId);
}

const sequences = (result: { body: { result: { group: { messages: Array<{ sequence: number }> } } } }) =>
  result.body.result.group.messages.map(message => message.sequence);

for (const supported of [true, false]) {
  test(`Host projects topic rename on the group page and untitled thread root (supported=${supported})`, async t => {
    const f = await fixture(t, supported);
    const { win, get } = await opened(f, 'main');
    const group = (await get(f.groupId)).body.result.group;
    const detail = (await win.room('maker:chat-server:thread', { groupId: f.groupId, rootId: f.rootId })).body.result;
    assert.equal(group.supportsTopicRename, supported || undefined);
    assert.equal(group.chatMode, 'topic');
    assert.equal(detail.root.id, f.rootId);
    assert.equal(detail.root.content, 'Topic');
    assert.equal(detail.replies[0].canRenameTopic, undefined);
    assert.deepEqual([group.messages[0].canRenameTopic, detail.root.canRenameTopic],
      supported ? [true, true] : [undefined, undefined]);
  });
}

test('the original window reads through the Host route: latest and older pages, offline cache, and isolated private chats', async t => {
  const f = await fixture(t);
  const { get } = await opened(f, 'main');
  const cold = await get(f.groupId, { cacheOnly: true });
  assert.equal(cold.body.result.errorCode, 'NOT_FOUND', JSON.stringify(cold.body));
  assert.deepEqual(f.calls, [], 'a cold offline read never reaches the chat service');

  const latest = await get(f.groupId);
  assert.equal(latest.body.result.ok, true, JSON.stringify(latest.body));
  assert.deepEqual(sequences(latest), [2, 5, 8]);
  assert.equal(latest.body.result.group.threads.length, 1, 'the topic list arrives with the latest page');
  const older = await get(f.groupId, { beforeSequence: 8, limit: 2 });
  assert.deepEqual(sequences(older), [2, 5]);
  assert.equal(older.body.result.group.hasMoreBefore, true);
  const forward = await get(f.groupId, { afterSequence: '5', limit: 2 });
  assert.deepEqual(sequences(forward), [8]);
  assert.equal(forward.body.result.group.forwardCursor, null);

  const crossed = await get(f.groupId, { conversationKind: 'direct' });
  assert.equal(crossed.body.result.ok, false, 'a group never answers as a private chat');
  assert.equal(crossed.body.result.errorCode, 'NOT_FOUND');
  const privateChat = await get(f.directId, { conversationKind: 'direct' });
  assert.equal(privateChat.body.result.ok, true, JSON.stringify(privateChat.body));
  assert.equal(privateChat.body.result.group.conversationKind, 'direct');
  assert.deepEqual(sequences(privateChat), [3]);
  const asGroup = await get(f.directId);
  assert.equal(asGroup.body.result.ok, false, 'a private chat never answers as a group');
  assert.equal(asGroup.body.result.errorCode, 'NOT_FOUND');

  const offline = f.calls.length;
  const group = await get(f.groupId, { cacheOnly: true });
  assert.equal(group.body.result.ok, true, 'the group survives the crossed reads');
  assert.equal(group.body.result.group.id, f.groupId);
  const direct = await get(f.directId, { cacheOnly: true, conversationKind: 'direct' });
  assert.equal(direct.body.result.ok, true, JSON.stringify(direct.body));
  assert.equal(direct.body.result.group.conversationKind, 'direct');
  const wrongKind = await get(f.directId, { cacheOnly: true });
  assert.equal(wrongKind.body.result.errorCode, 'NOT_FOUND', 'offline reads keep the two kinds apart');
  const invalid = await get(f.groupId, { cacheOnly: true, beforeSequence: 8 });
  assert.equal(invalid.body.result.errorCode, 'INVALID_PARAMS');
  assert.deepEqual(f.calls.slice(offline), [], 'offline reads stay off the network');
  assert.deepEqual(f.writes, []);
});

test('an upgraded local group opens its cloud room through the route; an unfinished upgrade stays retryable', async t => {
  const f = await fixture(t);
  const { get } = await opened(f, 'main');
  const owner = getCurrentDbClientSnapshot();
  assert.ok(owner);
  const receipts = chatMigrationReceipts(f.endpoint(), f.self, () => true);
  const local = async (receipt: { sequence: number; version?: 2 }) => {
    const id = randomUUID();
    await owner.client.drizzle.insert(botGroups).values({ id, name: 'Local', createdAt: 1, updatedAt: 1 });
    receipts.save(id, { roomId: f.groupId, ...receipt });
    return id;
  };
  const upgraded = await local({ sequence: 0, version: 2 });
  const read = await get(upgraded);
  assert.equal(read.body.result.ok, true, JSON.stringify(read.body));
  assert.equal(read.body.result.group.id, f.groupId, 'the local id opens its cloud room');
  const pending = await local({ sequence: 0 });
  const calls = f.calls.length;
  const unfinished = await get(pending);
  assert.equal(unfinished.body.result.errorCode, 'HOST_NOT_READY');
  assert.equal(f.calls.slice(calls).some(route => route.includes(f.groupId)), false, 'an unfinished upgrade never reads the cloud room');
  const offline = f.calls.length;
  const local404 = await get(upgraded, { cacheOnly: true });
  assert.equal(local404.body.result.errorCode, 'NOT_FOUND', 'offline reads do not resolve local ids');
  assert.equal(f.calls.length, offline);
  assert.deepEqual(f.writes, []);
});

test('a live window writes the display cache and topic index once the delayed write settles', async t => {
  const f = await fixture(t);
  const { get } = await opened(f, 'main');
  const latest = await get(f.groupId);
  assert.equal(latest.body.result.ok, true, JSON.stringify(latest.body));
  await written(1, 'the display cache and topic index land for the writable window');
});

test('a write queued by the original window is dropped when it retires, while another window keeps the account alive', async t => {
  const f = await fixture(t);
  const a = await opened(f, 'main');
  const b = await opened(f, 'secondary');
  const latest = await a.get(f.groupId);
  assert.equal(latest.body.result.ok, true, JSON.stringify(latest.body));
  assert.equal((await a.win.retire()).status, 200);
  assert.equal((await b.win.renew()).status, 200, 'the other window stays online');
  await f.push({ type: 'changes', scope: 'conversation:' + f.groupId, cursor: '9',
    changes: [{ type: 'message.updated', entityId: f.rootId, data: { threadRootId: null } }] });
  // real-wait: the 400 ms delayed cache writer runs on real timers in the loopback Host
  await delay(settled);
  assert.deepEqual(cached(), { display: [], threads: [] }, 'nothing queued by the retired window reaches disk, even after a later push');
  const own = await b.get(f.groupId);
  assert.equal(own.body.result.ok, true, JSON.stringify(own.body));
  await written(1, 'the live window still writes for the same account');
});

test('a window read does not depend on the execution service and never drops the room when it fails', async t => {
  const f = await fixture(t);
  const { get } = await opened(f, 'main');
  f.hooks.read = route => {
    if (/\/conversations\/[^/]+\/executions(\?|$)/.test(route)) throw new ServerApiError('UNAVAILABLE', 503, 'down');
    if (/\/conversations\/[^/]+\/plans(\?|\/|$)/.test(route)) throw new ServerApiError('NOT_FOUND', 404, 'gone');
  };
  const latest = await get(f.groupId);
  assert.equal(latest.body.result.ok, true, JSON.stringify(latest.body));
  assert.deepEqual(sequences(latest), [2, 5, 8]);
  await settles(cached, ({ display }) => display.length === 1, 'the room stays cached');
  assert.ok(await settles(() => roomHistory(f), Boolean, 'the room history stays committed'));
  assert.equal((await get(f.groupId, { cacheOnly: true })).body.result.ok, true);
  assert.deepEqual(f.writes, []);
});

test('a room left while the Host was away is cleared by the next live read and never served from the cache again', async t => {
  const f = await fixture(t);
  const { get } = await opened(f, 'main');
  assert.equal((await get(f.groupId)).body.result.ok, true);
  await settles(cached, ({ display }) => display.length === 1, 'the room is cached');
  assert.ok(await settles(() => roomHistory(f), Boolean, 'the room history was committed'));
  const self = f.members.find(member => member.id === f.self);
  assert.ok(self);
  self.state = 'left';
  const live = await get(f.groupId);
  assert.notEqual(live.status, 200, JSON.stringify(live.body));
  const offline = await get(f.groupId, { cacheOnly: true });
  assert.equal(offline.body.result.errorCode, 'NOT_FOUND', 'the left room is never served from the cache');
  await written(0, 'the display cache and topic index are removed');
  assert.equal(await roomHistory(f), undefined, 'the committed room history is cleared');
  assert.deepEqual(f.writes, []);
});

test('a departure seen without write rights never clears the committed room; the next writable read does', async t => {
  const f = await fixture(t);
  const a = await opened(f, 'main');
  const b = await opened(f, 'secondary');
  assert.equal((await a.get(f.groupId)).body.result.ok, true);
  await written(1, 'both caches land before write rights change');
  const committed = await settles(() => roomHistory(f), Boolean, 'the room history was committed');
  assert.ok(committed);
  const self = f.members.find(member => member.id === f.self);
  assert.ok(self);
  self.state = 'left';
  const refused = async (result: Awaited<ReturnType<typeof a.get>>, label: string) => {
    assert.notEqual(result.body.result?.ok, true, label + ': ' + JSON.stringify(result.body));
    // real-wait: the 400 ms delayed cache writer runs on real timers in the loopback Host
    await delay(settled);
    assert.deepEqual((await roomHistory(f))?.pages, committed.pages, label);
    assert.deepEqual([cached().display.length, cached().threads.length], [1, 1], label);
  };

  f.hold();
  await refused(await a.get(f.groupId), 'a held profile reads without write rights and keeps the room');
  f.release();
  f.hooks.snapshot = () => { f.hooks.snapshot = undefined; f.hold(); };
  await refused(await a.get(f.groupId), 'a hold that lands with the departed snapshot clears nothing');
  f.release();
  f.hooks.snapshot = async () => { f.hooks.snapshot = undefined; assert.equal((await a.win.retire()).status, 200); };
  await refused(await a.get(f.groupId), 'a window whose authorization ends with the departed snapshot clears nothing');

  const live = await b.get(f.groupId);
  assert.notEqual(live.status, 200, JSON.stringify(live.body));
  await written(0, 'the writable window clears the departed room');
  assert.equal(await roomHistory(f), undefined, 'and its committed history');
  assert.deepEqual(f.writes, []);
});

test('a write lease that ends with the departed snapshot clears nothing, and later reads without the lease are refused', async t => {
  const f = await fixture(t);
  const { get } = await opened(f, 'main');
  assert.equal((await get(f.groupId)).body.result.ok, true);
  await written(1, 'both caches land before write rights change');
  const committed = await settles(() => roomHistory(f), Boolean, 'the room history was committed');
  assert.ok(committed);
  const self = f.members.find(member => member.id === f.self);
  assert.ok(self);
  self.state = 'left';
  f.hooks.snapshot = () => { f.hooks.snapshot = undefined; f.releaseLease(); };
  for (const label of ['the lease ends with the departed snapshot', 'the lease is already gone']) {
    const result = await get(f.groupId);
    assert.notEqual(result.body.result?.ok, true, label + ': ' + JSON.stringify(result.body));
    // real-wait: the 400 ms delayed cache writer runs on real timers in the loopback Host
    await delay(settled);
    assert.deepEqual((await roomHistory(f))?.pages, committed.pages, label);
    assert.deepEqual([cached().display.length, cached().threads.length], [1, 1], label);
  }
});

test('a hold that lands after a departure read the saved history and before clearing it leaves the history for the next writable read', async t => {
  const f = await fixture(t);
  const { get } = await opened(f, 'main');
  assert.equal((await get(f.groupId)).body.result.ok, true);
  await written(1, 'both caches land before write rights change');
  const committed = await settles(() => roomHistory(f), Boolean, 'the room history was committed');
  assert.ok(committed);
  f.hold();
  f.release();
  const self = f.members.find(member => member.id === f.self);
  assert.ok(self);
  self.state = 'left';
  const owner = getCurrentDbClientSnapshot();
  assert.ok(owner);
  const tx = owner.client.tx.bind(owner.client);
  let armed = true;
  owner.client.tx = (async (...args: Parameters<typeof tx>) => {
    const result = await tx(...args);
    const [name, input] = args as unknown as [string, { action?: string; room?: string }];
    if (armed && name === 'chatCache.execute' && input?.action === 'read' && input.room === f.groupId) {
      armed = false;
      f.hold();
    }
    return result;
  }) as typeof owner.client.tx;
  t.after(() => { owner.client.tx = tx; });
  const held = await get(f.groupId);
  assert.notEqual(held.body.result?.ok, true, JSON.stringify(held.body));
  assert.equal(armed, false, 'the hold landed after the departure read the saved history');
  await written(0, 'the departure had already removed the caches before the hold');
  assert.deepEqual((await roomHistory(f))?.pages, committed.pages, 'the clear stops once the hold lands');
  f.release();
  assert.notEqual((await get(f.groupId)).status, 200);
  assert.equal(await roomHistory(f), undefined, 'the next writable read finishes the clear');
  assert.deepEqual(f.writes, []);
});

const topicIndex = 'host-chat-thread-index';

async function reopenedTopicIndex(f: Fixture) {
  const reopened = createChatThreadIndexCache(f.endpoint(), () => f.self, () => true, topicIndex);
  try { return await reopened.load(f.groupId); } finally { reopened.dispose(); }
}

for (const generation of ['the same', 'a later'] as const) {
  test('a topic index write already renaming when the room is left never restores it after ' + generation + ' Host generation clears it', async t => {
    const f = await fixture(t);
    const a = await opened(f, 'main');
    const b = await opened(f, 'secondary');
    const prefix = ownerScopedUserDataPath(topicIndex) + path.sep;
    const indexFile = (file: unknown) => String(file).startsWith(prefix) && String(file).endsWith('.json');
    const gate = Promise.withResolvers<void>();
    const order: string[] = [];
    let target = '';
    const { rename, rm } = fs.promises;
    const renames = t.mock.method(fs.promises, 'rename', async (from: string, to: string) => {
      if (!indexFile(to)) return rename(from, to);
      order.push('renaming');
      target ||= to;
      await gate.promise;
      await rename(from, to);
      order.push('renamed');
    });
    const removals = t.mock.method(fs.promises, 'rm', async (file: string, options?: fs.RmOptions) => {
      await rm(file, options);
      if (indexFile(file)) order.push('removed');
    });
    syncBuiltinESMExports();
    try {
      const latest = await a.get(f.groupId);
      assert.equal(latest.body.result.ok, true);
      assert.equal(latest.body.result.group.threads.length, 1);
      await settles(() => target, Boolean, 'the original window topic index write reaches the rename');
      assert.ok(await settles(() => roomHistory(f), Boolean, 'the room history was committed'));
      if (generation === 'a later') { f.hold(); f.release(); }
      const self = f.members.find(member => member.id === f.self);
      assert.ok(self);
      self.state = 'left';
      const departed = await b.get(f.groupId);
      assert.notEqual(departed.body.result?.ok, true, JSON.stringify(departed.body));
      assert.deepEqual(order, ['renaming'], 'the clear waits for the write already renaming');
      gate.resolve();
      await settles(() => [...order], seen => seen.includes('removed'), 'the clear runs once that write lands');
      assert.deepEqual(order, ['renaming', 'renamed', 'removed']);
      assert.equal(fs.existsSync(target), false, 'the earlier write does not undo the departure');
      assert.equal(await reopenedTopicIndex(f), null, 'a reopened topic index has nothing for the left room');
      assert.equal((await b.get(f.groupId, { cacheOnly: true })).body.result.errorCode, 'NOT_FOUND');
      assert.equal(await roomHistory(f), undefined);

      self.state = 'joined';
      const rejoined = await b.get(f.groupId);
      assert.equal(rejoined.body.result.ok, true, JSON.stringify(rejoined.body));
      const cleared = order.length;
      await settles(() => order.slice(cleared), seen => seen.includes('renamed'), 'the rejoined room writes its topic index again');
      assert.ok((await reopenedTopicIndex(f))?.entries[f.rootId], 'a reopened topic index reads the rejoined room');
      assert.equal(fs.existsSync(target), true);
      assert.deepEqual(order.slice(cleared).filter(step => step === 'removed'), [], 'no late clear follows the new write');
      assert.deepEqual(f.writes, []);
    } finally {
      gate.resolve();
      renames.mock.restore();
      removals.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

const churn = ['account', 'hold', 'departure', 'connection', 'reset', 'window'] as const;
for (const change of churn) {
  test('a late group read commits nothing across ' + change, async t => {
    const f = await fixture(t);
    const a = await opened(f, 'main');
    const page = '/conversations/' + f.groupId + '/messages?';
    let fired = false;
    f.hooks.read = async route => {
      if (fired || !route.startsWith(page)) return;
      fired = true;
      switch (change) {
        case 'account': configureHostOwner({ userDataDir: f.profile, ownerId: 'another' }); return;
        case 'hold': f.hold(); f.release(); return;
        case 'departure': await f.membershipChange(true); return;
        case 'connection': await f.disconnect(); return;
        case 'reset': await f.push({ type: 'scope_error', scope: 'conversation:' + f.groupId,
          error: { code: 'RESET_REQUIRED', details: { head: '1' } } }); return;
        case 'window': assert.equal((await a.win.retire()).status, 200);
      }
    };
    const before = await roomHistory(f);
    const result = await a.get(f.groupId);
    assert.ok(fired);
    if (change === 'hold') assert.equal(result.body.result.errorCode, 'HOST_NOT_READY', JSON.stringify(result.body));
    else assert.notEqual(result.status, 200, JSON.stringify(result.body));
    // real-wait: the 400 ms delayed cache writer runs on real timers in the loopback Host
    await delay(settled);
    assert.deepEqual(cached(), { display: [], threads: [] }, 'no display cache or topic index lands');
    if (change !== 'account') {
      const after = await roomHistory(f);
      assert.deepEqual(after?.pages ?? {}, before?.pages ?? {}, 'the late page is not stored in the room history');
    }
    assert.deepEqual(f.writes, []);
  });
}
