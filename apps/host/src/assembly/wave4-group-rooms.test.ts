import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { HOST_IPC_FAMILIES, checkHostIpcValue, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { announceHostWindowKey } from '../../../desktop/src/main/host-delegation.js';
import { createHostWindowRoles } from '../../../desktop/src/main/hostWindowRoleCore.js';
import { ServerApiError } from '../../../desktop/src/main/serverApiClient.js';
import { setCurrentDbClient, getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createRoomFixture, createRoomFixtureLogs } from './wave4-group-rooms.fixture.js';
import { createWave4GroupRoomWindowCapabilities } from './wave4-group-rooms-window.js';

const family = 'wave4-group-rooms';
const entries = HOST_IPC_FAMILIES[family];
const lifetime = 'internal:document-lifetime';
const prefix = 'maker:chat-server:';
const follow = prefix + 'followThread';
const chat = ['followThread', 'listThreads', 'previewInvite', 'reactors', 'reactors-page', 'readers', 'reply', 'reply:v2', 'shareToMain', 'thread'];

test('room logs keep invite previews separate from local execution and drain warnings', () => {
  const diagnostics: string[] = [];
  const { warnings, localWarnings, hostLog, localLog } = createRoomFixtureLogs({
    diagnostic(message) { diagnostics.push(message); },
  });
  localLog.warn('execution');
  assert.deepEqual(localWarnings, ['execution']);
  assert.deepEqual(warnings, []);
  assert.deepEqual(diagnostics, []);
  hostLog.warn('preview');
  assert.deepEqual(warnings, ['preview']);
  assert.deepEqual(localWarnings, ['execution']);
  localLog.warn('drain');
  assert.deepEqual(localWarnings, ['execution', 'drain']);
  assert.deepEqual(warnings, ['preview']);
  assert.deepEqual(diagnostics, ['preview']);
});

test('cloud queries and thread writes retain their native contracts alongside the plan and group writes', () => {
  assert.deepEqual(entries.filter(e => e.channel.startsWith(prefix)).map(e => e.channel), chat.map(name => prefix + name));
  assert.deepEqual(entries.filter(e => e.channel.startsWith('maker:bot-group:')).map(e => e.channel), [
    'maker:bot-group:continue', 'maker:bot-group:create', 'maker:bot-group:delete', 'maker:bot-group:get',
    'maker:bot-group:plan-continue', 'maker:bot-group:plan-dismiss', 'maker:bot-group:plan-edit',
    'maker:bot-group:plan-retry', 'maker:bot-group:plan-start',
    'maker:bot-group:set-members', 'maker:bot-group:stop', 'maker:bot-group:update',
  ]);
  for (const entry of entries) {
    assert.equal(entry.nativeOnly, true);
    assert.equal(entry.documentScope, 'connection');
    assert.equal(entry.sender, 'trusted-app-renderer');
    assert.deepEqual(entry.audience, ['local']);
    const writes = (entry.channel.startsWith('maker:bot-group:') && entry.channel !== 'maker:bot-group:get')
      || ['followThread', 'reply', 'reply:v2', 'shareToMain', 'thread'].includes(entry.channel.slice(prefix.length));
    assert.equal(entry.access, writes ? 'write' : 'read');
    assert.equal(entry.awaitsAcceptedWork === true, writes);
  }
  for (const action of ['status', 'mask', 'mentions', 'ownedBots', 'acceptInvite', 'createInvite', 'manage', 'react', 'revokeInvite'])
    assert.equal(entries.some(entry => entry.channel === prefix + action), false);
  for (const action of ['create', 'update', 'set-members', 'delete', 'continue', 'stop'])
    assert.equal(entries.find(e => e.channel === 'maker:bot-group:' + action)?.access, 'write');
  for (const channel of [prefix + 'reply', prefix + 'reply:v2', 'maker:bot-group:plan-start', 'maker:bot-group:update']) {
    const schema = findHostIpcEntry(channel)!.result!;
    assert.equal(checkHostIpcValue(schema, {
      ok: false, errorCode: 'SLOWMODE_LIMITED', message: 'SLOWMODE_LIMITED',
      retryAt: 1700000000000, retryAfterMs: 5000, slowmodeScope: 'message',
    }), null);
    assert.notEqual(checkHostIpcValue(schema, {
      ok: false, errorCode: 'SLOWMODE_LIMITED', message: 'SLOWMODE_LIMITED', slowmodeScope: 'unknown',
    }), null);
  }
  const updateParams = findHostIpcEntry('maker:bot-group:update')!.params![0];
  assert.equal(checkHostIpcValue(updateParams, { groupId: randomUUID(), slowmodeSeconds: 30, topicPostSlowmodeSeconds: 60 }), null);
  assert.notEqual(checkHostIpcValue(updateParams, { groupId: randomUUID(), slowmodeSeconds: 1.5 }), null);
});

test('cloud group detail reads through the host path with pagination and option validation', async t => {
  const f = await fixture(t);
  const a = await f.window('main');
  const ticket = await a.start();
  const get = (groupId: string, options?: Record<string, unknown>) => a.post('maker:bot-group:get', {
    args: options === undefined ? [groupId] : [groupId, options], documentTicket: ticket,
  });
  const latest = await get(f.groupId);
  assert.equal(latest.status, 200, JSON.stringify(latest.body));
  assert.equal(latest.body.result.ok, true);
  assert.equal(latest.body.result.group.id, f.groupId);
  assert.deepEqual(latest.body.result.group.messages.map((m: { sequence: number }) => m.sequence), [2, 5, 8]);
  assert.equal(latest.body.result.group.hasMoreBefore, false);
  assert.equal(latest.body.result.group.supportsGroupThreadIndex, true);
  assert.equal(latest.body.result.group.forwardCursor, undefined);
  const older = await get(f.groupId, { beforeSequence: 8, limit: 2 });
  assert.equal(older.body.result.ok, true, JSON.stringify(older.body));
  assert.deepEqual(older.body.result.group.messages.map((m: { sequence: number }) => m.sequence), [2, 5]);
  assert.equal(older.body.result.group.hasMoreBefore, true);
  const forward = await get(f.groupId, { afterSequence: '2', limit: 2 });
  assert.equal(forward.body.result.ok, true, JSON.stringify(forward.body));
  assert.deepEqual(forward.body.result.group.messages.map((m: { sequence: number }) => m.sequence), [5, 8]);
  assert.equal(forward.body.result.group.forwardCursor, '8');
  const tail = await get(f.groupId, { afterSequence: '5', limit: 2 });
  assert.deepEqual(tail.body.result.group.messages.map((m: { sequence: number }) => m.sequence), [8]);
  assert.equal(tail.body.result.group.forwardCursor, null);
  const extras = await get(f.groupId, {
    sourceMessageIds: [randomUUID()], shownShares: [], includeHistoricalThreads: true,
  });
  assert.equal(extras.body.result.ok, true, JSON.stringify(extras.body));
  assert.deepEqual(extras.body.result.group.messages.map((m: { sequence: number }) => m.sequence), [2, 5, 8]);
  const offline = f.calls.length;
  const cached = await get(f.groupId, { cacheOnly: true });
  assert.equal(cached.status, 200, JSON.stringify(cached.body));
  assert.equal(cached.body.result.ok, true, JSON.stringify(cached.body));
  assert.equal(cached.body.result.group.id, f.groupId);
  assert.deepEqual(cached.body.result.group.messages.map((m: { sequence: number }) => m.sequence), [1, 2, 5, 8]);
  const unseen = await get(randomUUID(), { cacheOnly: true });
  assert.equal(unseen.body.result.ok, false);
  assert.equal(unseen.body.result.errorCode, 'NOT_FOUND');
  assert.deepEqual(f.calls.slice(offline), [], 'cache-only reads never reach the chat service');
  for (const options of [{ beforeSequence: -1 }, { limit: 0 }, { afterSequence: 'latest' }]) {
    const invalid = await get(f.groupId, options);
    assert.equal(invalid.status, 200, JSON.stringify(invalid.body));
    assert.equal(invalid.body.result.ok, false);
    assert.equal(invalid.body.result.errorCode, 'INVALID_PARAMS');
  }
  assert.deepEqual(f.writes, []);
});

test('cloud group detail requires the trusted session issuer and account in the human actor externalId', async t => {
  const f = await fixture(t);
  const a = await f.window('main');
  const ticket = await a.start();
  const get = () => a.post('maker:bot-group:get', { args: [f.groupId], documentTicket: ticket });
  const trusted = await get();
  assert.equal(trusted.status, 200, JSON.stringify(trusted.body));
  assert.equal(trusted.body.result.ok, true);
  assert.deepEqual(trusted.body.result.group.messages.map((m: { sequence: number }) => m.sequence), [2, 5, 8]);
  f.person.externalId = `https://other.invalid#${f.ownerId}`;
  const foreignIssuer = await get();
  assert.equal(foreignIssuer.status, 403);
  assert.equal(foreignIssuer.body.error.code, 'PERMISSION_DENIED');
  f.person.externalId = `${f.issuer}#other`;
  const foreignAccount = await get();
  assert.equal(foreignAccount.status, 403);
  assert.equal(foreignAccount.body.error.code, 'PERMISSION_DENIED');
  f.person.externalId = `${f.issuer}#${f.ownerId}`;
  const restored = await get();
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.equal(restored.body.result.ok, true);
  assert.deepEqual(restored.body.result.group.messages.map((m: { sequence: number }) => m.sequence), [2, 5, 8]);
  assert.deepEqual(f.writes, []);
});

test('cloud group detail refuses foreign tickets, devices and retired windows', async t => {
  const f = await fixture(t);
  const a = await f.window('main'), b = await f.window('secondary');
  const ticket = await a.start();
  await b.start();
  const body = { args: [f.groupId], documentTicket: ticket };
  assert.equal((await b.post('maker:bot-group:get', body, a.doc.id)).status, 403);
  assert.equal((await f.device('maker:bot-group:get', a.headers, body)).status, 403);
  assert.equal((await a.retire()).status, 200);
  assert.notEqual((await a.post('maker:bot-group:get', { args: [f.groupId] })).status, 200);
  assert.deepEqual(f.writes, []);
});

test('window capability assembly binds each registration to an isolated room grant source', async () => {
  const owner = { dataOwnerId: 'fixture', ownerGeneration: 1 };
  const make = (document: string) => ({
    connection: Symbol(document), document, owner, signal: new AbortController().signal,
  });
  const first = make('doc-a'), second = make('doc-b');
  const capabilities = createWave4GroupRoomWindowCapabilities({
    profile: '/fixture/profile', realm: () => 'global',
    admission: () => null, groupEntry: () => null,
  });
  const boundA = capabilities(first), boundB = capabilities(second);
  assert.notEqual(boundA.captureRoom, boundB.captureRoom);
  const ctx = {
    caller: 'local' as const, owner, signal: first.signal, callerDocument: first.document,
    assertCallerAuthorized() {}, registerReplyCheck() {}, onReplyFinished() {},
  };
  await assert.rejects(
    boundA.captureRoom(ctx, { registration: second, signal: second.signal, assertCurrent() {}, assertBeforeCommit() {} },
      'maker:chat-server:followThread', { groupId: randomUUID(), rootId: randomUUID(), following: true }),
    /PERMISSION_DENIED|Original group document|Group authorization/,
  );
});

function fixture(context: TestContext) {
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
  });
}

test('two authenticated streams exercise the public cloud family and preserve the thread cursor', async t => {
  const f = await fixture(t);
  const { groupId, rootId, writes } = f;
  const a = await f.window('main'), b = await f.window('secondary');
  await Promise.all([a.start(), b.start()]);
  const topic = { groupId, rootId };
  const seen = new Set<string>();
  async function invoke(page: typeof a, name: string, payload: object) {
    const result = await page.room(prefix + name, payload);
    assert.equal(result.status, 200, name + JSON.stringify(result.body));
    assert.equal(result.body.result.ok, true);
    seen.add(name);
    return result.body.result;
  }
  const link = 'T'.repeat(43);
  assert.equal((await b.room(prefix + 'previewInvite', { link, groupId })).status, 400);
  assert.equal(f.calls.length, 0);
  const preview = await invoke(b, 'previewInvite', { link });
  assert.equal(preview.groupId, groupId);
  assert.equal(preview.joined, false);
  assert.deepEqual(f.calls, ['/me', '/me', '/actors', '/invite-links/preview']);
  const [list, readers] = await Promise.all([invoke(a, 'listThreads', { groupId }),
    invoke(b, 'readers', { groupId, messageId: rootId })]);
  assert.equal(list.threads[0].rootId, rootId);
  assert.equal(readers.readers.readers[0].actorId, f.self);
  assert.equal((await invoke(b, 'reactors', { groupId, messageId: rootId, emoji: '👍' })).reactors[0].isSelf, true);
  const pageStart = f.calls.length;
  assert.equal((await invoke(b, 'reactors-page', { groupId, messageId: rootId, emoji: '👍' })).reactors[0].isSelf, true);
  assert.deepEqual(f.calls.slice(pageStart).filter(route => route.startsWith(`/conversations/${groupId}/`)), [
    `/conversations/${groupId}/snapshot`,
    `/conversations/${groupId}/messages/${rootId}/reactions?emoji=%F0%9F%91%8D&limit=100`,
  ]);
  assert.equal((await invoke(a, 'thread', { ...topic, markRead: false })).root.id, rootId);
  assert.equal(writes.length, 0);
  assert.equal((await invoke(b, 'thread', { ...topic, markRead: true })).readBefore, 11);
  assert.equal(writes[0].readSeq, '14');
  await invoke(a, 'thread', { ...topic, markRead: true, before: 20 });
  assert.equal(writes.length, 1);
  assert.equal((await invoke(a, 'followThread', { ...topic, following: false })).following, false);
  assert.equal(writes[1].following, false);
  const reply = { ...topic, clientId: randomUUID(), text: 'reply', mentions: { all: false, botIds: [] } };
  const { messageId } = await invoke(b, 'reply', reply);
  assert.ok(messageId);
  assert.equal(writes[2].operationId, reply.clientId);
  assert.equal((await invoke(b, 'reply', reply)).messageId, messageId);
  assert.equal(writes.length, 3);
  const shared = await invoke(a, 'shareToMain', { groupId, messageId });
  assert.ok(shared.messageId && !shared.alreadyShared);
  assert.equal(writes.length, 4);
  const pluginCard = { type: 'card', namespace: 'cindy.plugin', schemaRevision: 1,
    data: { pluginId: 'c' + 'p'.repeat(24), scope: 'public' }, fallback: '[插件] GitHub' };
  assert.ok((await invoke(b, 'reply:v2', { ...reply, clientId: randomUUID(), text: '', pluginCard })).messageId);
  assert.deepEqual(writes[4].content, [pluginCard]);
  assert.deepEqual([...seen].sort(), chat);
});

test('foreign tickets, missing streams, device callers, replaced roles and retired documents cannot post', async t => {
  const f = await fixture(t);
  const a = await f.window('main'), b = await f.window('secondary');
  const input = { groupId: f.groupId, rootId: f.rootId, following: true };
  assert.equal((await a.post(lifetime, { ...a.open,
    windowBinding: { ...a.open.windowBinding, windowRole: 'secondary' } })).status, 403);
  const ticket = await a.start();
  await b.start();
  const body = { args: [input], documentTicket: ticket };
  assert.equal((await b.post(follow, body, a.doc.id)).status, 403);
  assert.equal((await a.post(follow, body, a.doc.id, '')).status, 403);
  assert.equal((await f.device(follow, a.headers, body)).status, 403);
  assert.equal((await a.retire()).status, 200);
  assert.notEqual((await a.room(follow, input)).status, 200);
  assert.deepEqual(f.calls, []);
  assert.equal((await b.room(follow, input)).status, 200);
  assert.equal(f.writes.length, 1);
});

test('main window preview checks its own document before rejecting malformed input and permits a corrected link', async t => {
  const f = await fixture(t);
  const a = await f.window('main'), b = await f.window('secondary');
  const ticket = await a.start();
  await b.start();
  const channel = prefix + 'previewInvite';
  const input = { link: 'not-a-valid-invite' };
  const forged = await b.post(channel, { args: [input], documentTicket: ticket }, a.doc.id);
  assert.equal(forged.status, 403);
  assert.deepEqual(f.calls, []);
  const invalid = await a.room(channel, input);
  assert.equal(invalid.status, 200);
  assert.deepEqual(invalid.body.result, { ok: false, errorCode: 'INVALID_INPUT' });
  assert.deepEqual(f.calls, ['/me']);
  const valid = await a.room(channel, { link: 'T'.repeat(43) });
  assert.equal(valid.body.result.ok, true);
  assert.equal(valid.body.result.joined, false);
  assert.deepEqual(f.calls.slice(1), ['/me', '/me', '/actors', '/invite-links/preview']);
  assert.deepEqual(f.writes, []);
});

test('preview returns only safe invitation failures and keeps service and transport errors distinct', async t => {
  const f = await fixture(t);
  const a = await f.window('main');
  await a.start();
  const preview = (link = 'T'.repeat(43)) => a.room(prefix + 'previewInvite', { link });
  for (const errorCode of ['INVITATION_NOT_FOUND', 'INVITATION_UNAVAILABLE', 'ADDRESS_NOT_FOUND', 'ADDRESS_UNAVAILABLE']) {
    const address = errorCode.startsWith('ADDRESS_');
    f.hooks.preview = allowed => {
      assert.ok(allowed.includes(errorCode));
      assert.ok(!allowed.includes(address ? 'INVITATION_NOT_FOUND' : 'ADDRESS_NOT_FOUND'));
      throw new ServerApiError(errorCode, 404, 'private detail');
    };
    const result = await preview(address ? 'cindy://public-group/open-room' : undefined);
    assert.deepEqual(result.body.result, { ok: false, errorCode });
  }
  const retryAt = Date.now() + 60_000;
  f.hooks.preview = () => { throw new ServerApiError('RATE_LIMITED', 429, 'private detail', retryAt); };
  assert.deepEqual((await preview()).body.result, { ok: false, errorCode: 'RATE_LIMITED', retryAt });
  f.hooks.preview = () => ({ name: 'private detail' });
  assert.deepEqual((await preview()).body.result, { ok: false, errorCode: 'CHAT_RESPONSE_INVALID' });
  assert.deepEqual((await preview()).body.result, { ok: false, errorCode: 'CHAT_RESPONSE_INVALID' });
  f.hooks.preview = () => { throw new ServerApiError('NETWORK_ERROR', 0, 'private detail'); };
  assert.deepEqual((await preview()).body.result, { ok: false, errorCode: 'REQUEST_FAILED' });
  for (const [status, errorCode] of [[401, 'AUTH_REQUIRED'], [403, 'FORBIDDEN'], [503, 'REQUEST_FAILED']] as const) {
    f.hooks.preview = () => { throw new ServerApiError('INVALID_INPUT', status, 'private detail'); };
    assert.deepEqual((await preview()).body.result, { ok: false, errorCode });
  }
  f.hooks.preview = () => { throw new Error('private detail'); };
  const unexpected = await preview();
  assert.equal(unexpected.status, 500);
  assert.equal(unexpected.body.error.code, 'INTERNAL');
  assert.doesNotMatch(JSON.stringify(unexpected.body), /private detail/);
  assert.deepEqual(f.warnings, ['Chat invite preview failed during query: CHAT_RESPONSE_INVALID']);
  assert.deepEqual(f.localWarnings, []);
});

for (const change of ['account', 'connection', 'window'] as const)
  test('preview failure is withheld after a change of ' + change, async t => {
    const f = await fixture(t);
    const a = await f.window('main');
    await a.start();
    f.hooks.preview = async () => {
      if (change === 'account') configureHostOwner({ userDataDir: f.profile, ownerId: 'another' });
      if (change === 'connection') await f.disconnect();
      if (change === 'window') await a.retire();
      throw new ServerApiError('INVITATION_NOT_FOUND', 404, 'private detail');
    };
    const result = await a.room(prefix + 'previewInvite', { link: 'T'.repeat(43) });
    assert.equal(f.calls.at(-1), '/invite-links/preview');
    assert.notEqual(result.status, 200);
    assert.equal(result.body.result, undefined);
  });

test('listThreads delivers the service retry deadline and defers the next index request', async t => {
  const f = await fixture(t);
  const a = await f.window('main');
  await a.start();
  const retryAt = Date.now() + 60_000;
  f.hooks.retryAt = retryAt;
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await a.room(prefix + 'listThreads', { groupId: f.groupId });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.result, { ok: false, errorCode: 'RATE_LIMITED', retryAt });
  }
  assert.equal(f.calls.filter(path => path.includes('/threads?')).length, 1);
});

test('lost cursor and reply responses cannot trigger a second dispatch', async t => {
  const f = await fixture(t);
  const a = await f.window('main');
  await a.start();
  const topic = { groupId: f.groupId, rootId: f.rootId };
  f.hooks.after = () => { throw new Error('Connection lost after dispatch'); };
  const page = await a.room(prefix + 'thread', { ...topic, markRead: true });
  assert.equal(page.status, 200);
  assert.equal(page.body.result.readBefore, 11);
  assert.equal(f.writes.length, 1);
  const input = { ...topic, clientId: randomUUID(), text: 'once', mentions: { all: false, botIds: [] } };
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await a.room(prefix + 'reply', input);
    assert.equal(result.body.error?.code, 'RESULT_UNKNOWN', JSON.stringify(result.body));
    assert.equal(f.writes.length, 2);
  }
});

test('snapshot invalidation and hold prevent outbound writes and new admission', async t => {
  const f = await fixture(t);
  const a = await f.window('main');
  await a.start();
  const topic = { groupId: f.groupId, rootId: f.rootId };
  f.hooks.snapshot = () => f.revoke(true);
  assert.notEqual((await a.room(follow, { ...topic, following: true })).status, 200);
  assert.deepEqual(f.calls, ['/me', '/conversations/' + f.groupId + '/snapshot']);
  delete f.hooks.snapshot;
  f.hooks.before = f.hold;
  assert.notEqual((await a.room(prefix + 'thread', { ...topic, markRead: true })).status, 200);
  const count = f.calls.length;
  assert.notEqual((await a.room(follow, { ...topic, following: false })).status, 200);
  assert.equal(f.calls.length, count);
  assert.equal(f.writes.length, 0);
});

for (const change of ['hold', 'demotion', 'removal', 'database', 'account', 'generation', 'lease', 'connection', 'window'] as const)
  test('public followThread checks the committed reply across ' + change, async t => {
    const f = await fixture(t);
    const a = await f.window('main');
    await a.start();
    f.hooks.after = async () => {
      switch (change) {
        case 'hold': return f.hold();
        case 'demotion': return f.revoke(true);
        case 'removal': return f.revoke();
        case 'database': return setCurrentDbClient(getCurrentDbClientSnapshot()!.client, 'fixture');
        case 'account': return configureHostOwner({ userDataDir: f.profile, ownerId: 'another' });
        case 'generation': return configureHostOwner({ userDataDir: f.profile, ownerId: 'fixture' });
        case 'lease': return f.releaseLease();
        case 'connection': return f.disconnect();
        case 'window': assert.equal((await a.retire()).status, 200);
      }
    };
    const result = await a.room(follow, { groupId: f.groupId, rootId: f.rootId, following: true });
    assert.equal(f.writes.length, 1);
    if (change === 'hold') {
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(result.body.result.following, true);
    } else {
      assert.notEqual(result.status, 200);
      assert.equal(result.body.result, undefined);
    }
  });
