import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { HOST_IPC_FAMILIES, checkHostIpcValue, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { announceHostWindowKey } from '../../../desktop/src/main/host-delegation.js';
import { createHostWindowRoles } from '../../../desktop/src/main/hostWindowRoleCore.js';
import { setCurrentDbClient, getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { ServerApiError } from '../../../desktop/src/main/serverApiClient.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createRoomFixture } from './wave4-group-rooms.fixture.js';
import { createWave4GroupRoomWindowCapabilities } from './wave4-group-rooms-window.js';

const family = 'wave4-group-rooms';
const entries = HOST_IPC_FAMILIES[family];
const lifetime = 'internal:document-lifetime';
const prefix = 'maker:chat-server:';
const follow = prefix + 'followThread';
const chat = ['followThread', 'listThreads', 'previewInvite', 'reactors', 'readers', 'reply', 'shareToMain', 'thread'];

test('cloud queries and thread writes retain their native contracts alongside the five plan writes', () => {
  assert.deepEqual(entries.filter(e => e.channel.startsWith(prefix)).map(e => e.channel), chat.map(name => prefix + name));
  for (const entry of entries) {
    assert.equal(entry.nativeOnly, true);
    assert.equal(entry.documentScope, 'connection');
    assert.equal(entry.sender, 'trusted-app-renderer');
    assert.deepEqual(entry.audience, ['local']);
    const writes = entry.channel.startsWith('maker:bot-group:plan-')
      || ['followThread', 'reply', 'shareToMain', 'thread'].includes(entry.channel.slice(prefix.length));
    assert.equal(entry.access, writes ? 'write' : 'read');
    assert.equal(entry.awaitsAcceptedWork === true, writes);
  }
  for (const action of ['status', 'mask', 'mentions', 'ownedBots', 'acceptInvite', 'createInvite', 'manage', 'react', 'revokeInvite'])
    assert.equal(findHostIpcEntry(prefix + action), undefined);
  for (const action of ['create', 'update', 'set-members', 'delete', 'continue', 'stop'])
    assert.equal(findHostIpcEntry('maker:bot-group:' + action), undefined);
  for (const channel of [prefix + 'reply', 'maker:bot-group:plan-start']) {
    const schema = findHostIpcEntry(channel)!.result!;
    assert.equal(checkHostIpcValue(schema, {
      ok: false, errorCode: 'SLOWMODE_LIMITED', message: 'SLOWMODE_LIMITED',
      retryAt: 1700000000000, retryAfterMs: 5000, slowmodeScope: 'message',
    }), null);
    assert.notEqual(checkHostIpcValue(schema, {
      ok: false, errorCode: 'SLOWMODE_LIMITED', message: 'SLOWMODE_LIMITED', slowmodeScope: 'unknown',
    }), null);
  }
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
  assert.deepEqual(f.calls, []);
  const preview = await invoke(b, 'previewInvite', { link });
  assert.equal(preview.groupId, groupId);
  assert.equal(preview.joined, false);
  assert.deepEqual(f.calls, ['/me', '/me', '/actors', '/invite-links/preview']);
  const [list, readers] = await Promise.all([invoke(a, 'listThreads', { groupId }),
    invoke(b, 'readers', { groupId, messageId: rootId })]);
  assert.equal(list.threads[0].rootId, rootId);
  assert.equal(readers.readers.readers[0].actorId, f.self);
  assert.equal((await invoke(b, 'reactors', { groupId, messageId: rootId, emoji: '👍' })).reactors[0].isSelf, true);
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

test('previewInvite answers unusable invitations with the native refusal codes and keeps other failures opaque', async t => {
  const f = await fixture(t);
  const a = await f.window('main');
  await a.start();
  const preview = prefix + 'previewInvite';
  const malformed = await a.room(preview, { link: 'not-a-valid-invite' });
  assert.equal(malformed.status, 200, JSON.stringify(malformed.body));
  assert.deepEqual(malformed.body.result, { ok: false, errorCode: 'INVALID_INPUT' });
  assert.equal(f.calls.includes('/invite-links/preview'), false);
  const refusals = [
    ['INVITATION_NOT_FOUND', 404, 'T'.repeat(43), '/invite-links/preview'],
    ['INVITATION_UNAVAILABLE', 410, 'T'.repeat(43), '/invite-links/preview'],
    ['ADDRESS_NOT_FOUND', 404, 'cindy://public-group/open-room', '/public-addresses/preview'],
    ['ADDRESS_UNAVAILABLE', 410, 'cindy://public-group/open-room', '/public-addresses/preview'],
  ] as const;
  for (const [code, status, link, route] of refusals) {
    f.hooks.invite = reached => {
      assert.equal(reached, route);
      throw new ServerApiError(code, status, 'invitation detail ' + link);
    };
    const refused = await a.room(preview, { link });
    assert.equal(refused.status, 200, code + JSON.stringify(refused.body));
    assert.deepEqual(refused.body.result, { ok: false, errorCode: code });
  }
  f.hooks.invite = () => { throw new ServerApiError('INVITE_STORE_CORRUPT', 409, 'internal invitation detail'); };
  const internal = await a.room(preview, { link: 'T'.repeat(43) });
  assert.notEqual(internal.status, 200);
  assert.equal(internal.body.result, undefined);
  assert.doesNotMatch(JSON.stringify(internal.body), /INVITE_STORE_CORRUPT|internal invitation detail|T{43}/);
  delete f.hooks.invite;
  assert.equal((await a.retire()).status, 200);
  const retired = await a.room(preview, { link: 'not-a-valid-invite' });
  assert.notEqual(retired.status, 200);
  assert.equal(retired.body.result, undefined);
});

test('previewInvite refusals cross the redacting HTTP client while unknown codes and other routes stay redacted', async t => {
  const f = await fixture(t);
  const a = await f.window('main');
  await a.start();
  const preview = prefix + 'previewInvite';
  const token = 'T'.repeat(43);
  const detail = 'internal invitation detail';
  const reply = (status: number, code: string) => new Response(JSON.stringify({ error: { code, message: detail + ' ' + token } }),
    { status, headers: { 'content-type': 'application/json' } });
  const refusals = [
    ['INVITATION_NOT_FOUND', 404, token, '/invite-links/preview'],
    ['INVITATION_UNAVAILABLE', 410, token, '/invite-links/preview'],
    ['ADDRESS_NOT_FOUND', 404, 'cindy://public-group/open-room', '/public-addresses/preview'],
    ['ADDRESS_UNAVAILABLE', 410, 'cindy://public-group/open-room', '/public-addresses/preview'],
  ] as const;
  for (const [code, status, link, route] of refusals) {
    f.hooks.http = reached => reached === route ? reply(status, code) : undefined;
    const refused = await a.room(preview, { link });
    assert.equal(refused.status, 200, code + JSON.stringify(refused.body));
    assert.deepEqual(refused.body.result, { ok: false, errorCode: code });
    assert.ok(f.calls.includes(route));
  }
  f.hooks.http = reached => reached === '/invite-links/preview' ? reply(409, 'INVITE_STORE_CORRUPT') : undefined;
  const unknown = await a.room(preview, { link: token });
  assert.notEqual(unknown.status, 200);
  assert.equal(unknown.body.result, undefined);
  assert.doesNotMatch(JSON.stringify(unknown.body), /INVITE_STORE_CORRUPT|HTTP_409|internal invitation detail|T{43}/);
  const threads = '/conversations/' + f.groupId + '/threads?';
  f.hooks.http = reached => reached.startsWith(threads) ? reply(404, 'INVITATION_NOT_FOUND') : undefined;
  const other = await a.room(prefix + 'listThreads', { groupId: f.groupId });
  assert.ok(f.calls.some(route => route.startsWith(threads)));
  assert.notEqual(other.body.result?.ok, true);
  assert.doesNotMatch(JSON.stringify(other.body), /INVITATION_NOT_FOUND|internal invitation detail/);
  assert.ok(f.httpLogs.some(line => line.includes('code=HTTP_404')));
  assert.ok(f.httpLogs.some(line => line.includes('code=HTTP_409')));
  for (const line of f.httpLogs) assert.doesNotMatch(line, /internal invitation detail|T{43}|INVITE_STORE_CORRUPT/);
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
