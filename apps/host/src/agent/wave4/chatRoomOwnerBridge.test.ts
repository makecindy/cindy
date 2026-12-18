import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { createChatRoomOperations, ChatOperationReceipts } from '../../../../desktop/src/main/maker-ipc/chatRoomOperationsCore.js';
import { createHostGroupChanges } from '../group-changes.js';
import { admitHostProfile } from '../handover-admission.js';
import type { ChatReceiptKey, ChatReceiptTransport } from '../m8/chatInviteReceipts.js';
import { createHostChatRoomOwnerBridge } from './chatRoomOwnerBridge.js';

async function setup(t: TestContext, legacy = false) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'chat-'));
  const profile = join(dir, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const source = join(dir, 'source');
  const oldDataDir = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = dir;
  t.after(() => {
    if (oldDataDir === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = oldDataDir;
  });
  await mkdir(profile, { recursive: true });
  await mkdir(source);
  const state = { held: false, generation: 0, owner: 'account', mayWrite: true, member: true, foregrounds: 0, commits: 0 };
  const occupied = await admitHostProfile(profile, dir, {
    target: profile, importSource: source, assertCurrent() {},
    verifyRetirement: async root => ({ profile: root, inventory: 'complete', writerPids: [],
      telegram: 'closed', discord: 'unused', feishu: 'closed' }),
  }, () => state.held);
  const lease = occupied.admission!;
  const admission = legacy ? { profile: lease.profile, assertCurrent: lease.assertCurrent } : lease;

  const endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\' + randomUUID() : join(dir, 'ws');
  const http = createServer();
  const server = new WebSocketServer({ server: http });
  let connected = Promise.withResolvers<void>();
  let peer: WebSocket;
  server.on('connection', ws => {
    peer = ws;
    ws.on('message', data => {
      const message = JSON.parse(data.toString());
      if (message.type === 'auth') ws.send(JSON.stringify({ type: 'ready', actorId: 'actor' }));
      if (message.type === 'subscribe') connected.resolve();
    });
  });
  http.listen(endpoint);
  await once(http, 'listening');
  const group = createHostGroupChanges({
    endpoint: () => 'http://chat.invalid', token: () => 'synthetic', current: () => true, changed() {},
    openSocket: async url => new WebSocket(url, { createConnection: () => connect(endpoint) }),
  });
  t.after(async () => {
    group.dispose();
    for (const client of server.clients) client.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await new Promise<void>(resolve => http.close(() => resolve()));
    occupied.release();
    await rm(dir, { recursive: true, force: true });
  });
  group.watchList('actor', []);
  assert.equal(group.captureConnectionLifetime(), null);
  await connected.promise;
  const windows = [1, 2].map(id => ({
    document: { id, revision: 1, assertCurrent() {} }, registrationId: randomUUID(), focusGeneration: 0,
    role: 'main' as const, visible: () => true,
    sender: { id, mainFrame: {}, isDestroyed: () => false, isFocused: () => focused === id },
  }));
  let focused = 1;
  let beforeSend = async () => {};
  let afterCommit = () => {};
  const recorded = new Map<string, { state: 'committed'; key: ChatReceiptKey; value: unknown }>();
  let uncertain = false;
  let lookupCount = 0;
  const unexpected = (): never => { throw Error('unexpected test port'); };
  const transport: ChatReceiptTransport = {
    async lookup(key, check) {
      ++lookupCount;
      check();
      return uncertain ? { state: 'unknown' } : recorded.get(key.stage + ':' + key.operationId) ?? { state: 'absent' };
    },
    commands(key) {
      async function commit<T>(check: () => void, value: T) {
        await beforeSend();
        check();
        ++state.commits;
        recorded.set(key.stage + ':' + key.operationId, { state: 'committed', key, value });
        afterCommit();
        return value;
      }
      return {
        accept: (_target, _id, check) => commit(check, { groupId: 'room' }),
        issueInvite: (_room, _id, _actor, check) => commit(check, { token: 'token', expiresAt: null }),
        shareInvite: (_room, _token, _actor, check) => commit(check, 'https://fixture.invalid/signed'),
        revoke: (_room, _token, _id, _actor, check) => commit(check, { revoked: true as const }),
        manage: unexpected, react: unexpected,
      };
    },
  };
  const receipts = new ChatOperationReceipts();
  const bridge = (receiptTransport?: ChatReceiptTransport) => createHostChatRoomOwnerBridge({
    currentSession: () => ({ owner: state.owner, generation: 1, profile, realm: 'global',
      holdGeneration: state.generation, profileHeld: state.held, admission }),
    groupEntry: () => group, currentWindow: id => windows.find(w => w.sender.id === id) ?? null, receiptTransport,
    capture: () => ({
      requestId: randomUUID(), registerReplyCheck() {},
      assertMember() { if (!state.member) throw Error('MEMBER_RETIRED'); },
      assertWritable() { if (!state.mayWrite) throw Error('WRITE_RETIRED'); },
      async registerForeground(_doc, check) { check(); ++state.foregrounds; },
      avatars: { directory: profile, scopeKey: 'account', authorize: unexpected, localBlob: unexpected, get: unexpected,
        put: unexpected, fetchPublic: unexpected, fetchFromDevice: unexpected },
      queries: {
        status: () => ({ enabled: true, connected: true }), ownedBots: () => ({ bots: [] }), joined() {}, changed() {},
        resolveToken: async (_link, check) => { check(); return 'token'; },
        preview: async (_target, check) => { check(); return { groupId: 'room', name: 'test', expiresAt: null, joined: false }; },
        projections: { mask: unexpected, mentions: unexpected, thread: unexpected, listThreads: unexpected, readers: unexpected, reactorsPage: unexpected },
        group: { cached: unexpected, hidden: unexpected, isLocal: unexpected, canDisplayCached: unexpected,
          local: unexpected, detail: unexpected, forget: unexpected, save: unexpected, missingOrDenied: unexpected },
        mutateMask: unexpected, markMentions: unexpected, markThread: unexpected, reactorPage: unexpected,
        reactorMembers: unexpected, invitation: async (_room, check) => { check(); return { actor: 'actor' }; }, notifyRevoke: unexpected,
      },
    }),
  });
  function actions(id = 1, enabled = true, cache = receipts) {
    const source = bridge(enabled ? transport : undefined)(windows[id - 1].document);
    return createChatRoomOperations(source.rooms!, source.authority, cache);
  }
  return { group, state, windows, actions, lookups: () => lookupCount, loseReceipt() { uncertain = true; },
    focus(id: number) { ++windows[focused - 1].focusGeneration; focused = id; },
    before(fn: typeof beforeSend) { beforeSend = fn; }, after(fn: typeof afterCommit) { afterCommit = fn; },
    disconnect() { peer.terminate(); }, async reconnect() {
      connected = Promise.withResolvers<void>(); group.tokenChanged(); await connected.promise;
    },
  };
}

const invite = { link: 'https://fixture.invalid/invite', clientId: 'same-id' };

test('the authorized socket retires on disconnect and reconnection cannot revive its handle', async t => {
  const f = await setup(t);
  const first = f.group.captureConnectionLifetime()!;
  assert.equal(f.group.captureConnectionLifetime()!.identity, first.identity);
  const aborted = once(first.signal, 'abort');
  f.disconnect();
  await aborted;
  assert.equal(f.group.captureConnectionLifetime(), null);
  await f.reconnect();
  const next = f.group.captureConnectionLifetime()!;
  assert.notEqual(next.identity, first.identity);
  assert.throws(first.assertCurrent);
  next.assertCurrent();
  f.group.ownerChanged();
  assert.equal(next.signal.aborted, true);
});

test('foreground registration observes focus generation, sender and original document', async t => {
  const f = await setup(t);
  const a = f.actions();
  const b = f.actions(2);
  await a.ownedBots();
  await assert.rejects(b.ownedBots(), /FOREGROUND_REQUIRED/);
  f.focus(2);
  await f.actions(2).ownedBots();
  f.focus(1);
  await assert.rejects(a.ownedBots(), /FOREGROUND_REQUIRED/);
  const current = f.actions();
  ++f.windows[0].document.revision;
  await assert.rejects(current.previewInvite(invite), /DOCUMENT_CHANGED/);
  assert.equal(f.state.foregrounds, 2);
});

test('without receipt transport preview is available and uncertain mutations never dispatch', async t => {
  const f = await setup(t);
  const api = f.actions(1, false);
  assert.equal((await api.previewInvite(invite)).groupId, 'room');
  for (let n = 0; n < 2; ++n) {
    await assert.rejects(api.acceptInvite(invite), /CHAT_RECEIPT_TRANSPORT_UNAVAILABLE/);
    await assert.rejects(api.createInvite({ groupId: 'room', clientId: invite.clientId }), /CHAT_RECEIPT_TRANSPORT_UNAVAILABLE/);
    await assert.rejects(api.revokeInvite({ ...invite, groupId: 'room' }), /CHAT_RECEIPT_TRANSPORT_UNAVAILABLE/);
    await assert.rejects(api.manage({ groupId: 'room', action: { type: 'read', messageId: 'm' } }), /CHAT_RECEIPT_TRANSPORT_UNAVAILABLE/);
    await assert.rejects(api.react({ groupId: 'room', messageId: 'm', emoji: 'x', present: true }), /CHAT_RECEIPT_TRANSPORT_UNAVAILABLE/);
  }
  assert.equal(f.lookups(), 0);
  assert.equal(f.state.commits, 0);
});

test('the original document recovers a lost reply and a second document cannot replay its ticket', async t => {
  const f = await setup(t);
  f.after(() => { throw Error('REPLY_LOST'); });
  await assert.rejects(f.actions().acceptInvite(invite), /REPLY_LOST/);
  assert.deepEqual(await f.actions().acceptInvite(invite), { groupId: 'room' });
  await assert.rejects(f.actions(2).acceptInvite(invite), /OPERATION_CONFLICT/);
  await assert.rejects(f.actions(1, false).acceptInvite(invite), /CHAT_RECEIPT_TRANSPORT_UNAVAILABLE/);
  assert.equal(f.state.commits, 1);
  assert.equal(f.lookups(), 3);
});

test('invite issuance and revocation cannot use another window receipt or resend an unknown result', async t => {
  const f = await setup(t);
  const input = { groupId: 'room', clientId: invite.clientId };
  assert.equal((await f.actions().createInvite(input)).link, 'https://fixture.invalid/signed');
  await assert.rejects(f.actions(2).createInvite(input), /OPERATION_CONFLICT/);
  assert.deepEqual(await f.actions().revokeInvite({ ...input, link: invite.link }), { revoked: true });
  await assert.rejects(f.actions(2).revokeInvite({ ...input, link: invite.link }), /OPERATION_CONFLICT/);
  f.loseReceipt();
  await assert.rejects(f.actions().acceptInvite(invite), /UNKNOWN_OUTCOME/);
  assert.equal(f.state.commits, 3);
});

for (const boundary of ['disconnect', 'owner', 'revoke'] as const) {
  test('queued mutation sends nothing after ' + boundary, async t => {
    const f = await setup(t);
    const old = f.group.captureConnectionLifetime()!;
    f.before(async () => {
      if (boundary === 'disconnect') { const aborted = once(old.signal, 'abort'); f.disconnect(); await aborted; }
      if (boundary === 'owner') f.state.owner = 'other';
      if (boundary === 'revoke') f.state.mayWrite = false;
    });
    await assert.rejects(f.actions().acceptInvite(invite));
    assert.equal(f.state.commits, 0);
  });
}

for (const legacy of [false, true]) {
  test('a hold after commit preserves delivery only with an explicit delivery lease: legacy=' + legacy, async t => {
    const f = await setup(t, legacy);
    f.after(() => { f.state.held = true; ++f.state.generation; });
    const response = f.actions().acceptInvite(invite);
    if (legacy) await assert.rejects(response, { code: 'WRITER_STILL_RUNNING' });
    else assert.deepEqual(await response, { groupId: 'room' });
    assert.equal(f.state.commits, 1);
  });
}
