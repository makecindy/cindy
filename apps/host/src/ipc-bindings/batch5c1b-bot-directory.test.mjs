import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { checkHostIpcValue, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { createServerApiClient } from '../../../desktop/src/main/serverApiClient.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostGroupChatRequest } from '../agent/group-chat-request.ts';
import { createHostGroupEntry } from '../agent/group-entry.ts';
import { holdError } from '../agent/profile-hold.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostIpcBindings } from './index.ts';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';

const CHANNEL = 'maker:bot-group:list';
const INSTANCE = 'bot-directory-fixture';
const TOKEN = 'bot-directory-loopback';
const NOW = 1_800_000_000_000;
const TIME = new Date(NOW).toISOString();
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OWNER_ACTOR = id(9_000);
const COMPANION = id(9_001);
const message = {
  id: id(9_002), seq: '5', authorId: COMPANION, author: { kind: 'bot', name: '伴侣' },
  content: [{ type: 'text', text: 'fixture preview' }], createdAt: TIME, deleted: false, threadRootId: null,
};
const makeRoom = (n, fields = {}) => ({
  id: id(n), name: `群 ${n}`, state: 'joined', kind: 'group', archived: false,
  dissolved_at: null, topic: 'fixture topic', description: '', response_mode: 'all',
  speaking_mode: 'auto', created_at: TIME, updated_at: TIME, revision: 3, ...fields,
});

function snapshot(room) {
  return {
    room, cursor: '5',
    members: [{
      id: COMPANION, kind: 'bot', name: '伴侣', displayName: '伴侣', state: 'joined',
      role: 'member', nickname: null, avatar: null, ownerActorId: OWNER_ACTOR,
      ownerName: 'owner', guestAccess: 'none', accessRevision: 1,
    }],
    messages: [message],
    reads: [{ thread_key: 'main', read_seq: '2', notification_scope: 'mentions' }],
  };
}

const respond = (response, code, data, headers) => {
  response.sendDate = false;
  response.writeHead(code, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(data));
};

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function fixture(t, chat, { socket, changed, me, legacy = false } = {}) {
  t = lifoCleanup(t);
  const profile = mkdtempSync(path.join(tmpdir(), 'cindy-bot-directory-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const sentinel = path.join(profile, 'fixture-state.json');
  writeFileSync(sentinel, '{"unchanged":true}');
  configureUserDataDir(profile);
  const setOwner = ownerId => configureHostOwner({ userDataDir: profile, ownerId });
  setOwner('group-list-owner');
  t.after(() => setOwner(null));

  const calls = [];
  const chatUrl = await listen(t, createServer(async (request, response) => {
    const { pathname, searchParams } = new URL(request.url, 'http://127.0.0.1');
    const route = pathname.slice('/v1'.length);
    calls.push({ method: request.method, route, after: searchParams.get('after') });
    if (request.method !== 'GET' || !pathname.startsWith('/v1/')) return respond(response, 405, {});
    if (route === '/me') return respond(response, 200, {
      actor: { id: OWNER_ACTOR }, capabilities: { conversationListStateVersion: 1, groupNotificationSettings: 1 },
      ...me,
    });
    if (route === '/actors') return respond(response, 200, [{
      id: COMPANION, kind: 'bot', externalId: 'companion-profile', homeDeviceId: 'companion-device',
    }]);
    try {
      const result = await chat(route, searchParams.get('after'));
      return respond(response, result.status ?? 200, result.body ?? result, result.headers);
    } catch {
      return respond(response, 500, {});
    }
  }));

  const authEffects = [];
  const chatRequest = createHostGroupChatRequest({
    endpoint: () => chatUrl,
    serverApi: createServerApiClient({
      fetch, locale: () => 'en', log: { debug() {}, warn() {}, error() {} },
      auth: {
        getAccessToken: () => TOKEN,
        async refresh() { authEffects.push('refresh'); return false; },
        async invalidateSession() { authEffects.push('invalidate'); },
      },
    }),
  });
  let held = false;
  let now = NOW;
  const entry = createHostGroupEntry({
    translate: key => key,
    captureAccess: () => { throw new Error('Local IPC used the remote write channel'); },
    profileHeld: () => held,
    profileHoldGeneration: () => Number(held),
    now: () => now,
    request: (...args) => chatRequest(chatUrl, ...args),
    ...(socket ? {
      endpoint: () => chatUrl,
      token: () => TOKEN,
      openSocket: async () => socket,
      changed,
    } : {}),
  });
  t.after(() => entry.dispose());

  const events = [];
  const replies = [];
  const assertWritable = () => { if (held) throw holdError('desktop-handover'); };
  const route = createHostIpcRoute({
    instanceId: INSTANCE,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    assertWritable,
    log: event => events.push(event),
    bindings: createHostIpcBindings({
      readDesktopGroups: () => entry.listDesktopGroups(),
      skillhub: {
        getMaker: () => null, getManagedSkillRoots: () => [], isOwnerCurrent: () => true,
        isOwnerBoundaryPending: () => false, assertWritable, profileHoldGeneration: () => 0, fetch: () => async () => ({}),
      },
    }, testAssemblyContext({ profileDir: profile, assertWritable })),
  });
  const getAuthState = () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true });
  const server = createHostServer({
    token: TOKEN,
    instanceId: INSTANCE,
    probe: () => ({ runtime: { state: 'ready' } }),
    isOwnerReady: () => true,
    ipcRoute: route,
    getAuthState,
  });
  const baseUrl = await listen(t, server);
  const proxy = createHostIpcProxy({
    baseUrl, token: TOKEN, instanceId: INSTANCE,
    readOwner: getAuthState, applyAuthState() {},
    async fetch(input, options) {
      const response = await fetch(input, options);
      if (legacy && String(input).endsWith('/control/ipc-manifest')) {
        const manifest = await response.json();
        return Response.json({ ...manifest, entries: manifest.entries.filter(row => row.channel !== CHANNEL + ':v2') });
      }
      if (String(input).startsWith(baseUrl + '/api/ipc/')) {
        replies.push({ status: response.status, body: await response.clone().json() });
      }
      return response;
    },
  });
  return {
    calls, events, replies, setOwner, authEffects,
    advance: ms => { now += ms; },
    readDesktopGroups: () => entry.listDesktopGroups(),
    hold: () => { held = true; },
    files: () => ({
      entries: readdirSync(profile, { recursive: true }).sort(),
      contents: readFileSync(sentinel, 'utf8'),
      mtime: statSync(sentinel).mtimeMs,
    }),
    invoke: () => proxy.invoke(findHostIpcEntry(CHANNEL), []),
    assertValidResult: () => assert.deepEqual(events.filter(event => event.outcome === 'result_mismatch'), []),
  };
}

test('the Host roster paginates joined groups and serves the same read-only summary during a hold', async t => {
  const active = makeRoom(1);
  const hidden = makeRoom(2);
  const archived = makeRoom(101, { archived: true, topic: undefined, description: undefined });
  const dissolved = makeRoom(102, { dissolved_at: TIME });
  const page = [archived, active, hidden, ...Array.from({ length: 97 }, (_, offset) => makeRoom(offset + 4, { kind: 'direct' }))];
  const h = await fixture(t, (route, after) => {
    if (route === '/conversation-list-state') return [{ conversationId: hidden.id, hidden: true, revision: 1 }];
    if (route === '/conversations' && !after) return page;
    if (route === '/conversations' && after === id(100)) return [dissolved, makeRoom(103, { state: 'left' })];
    if (route === `/conversations/${active.id}/snapshot`) return snapshot(active);
    if (route === `/conversations/${hidden.id}/snapshot`) return snapshot(hidden);
    throw new Error('Unexpected Chat read');
  });
  h.hold();
  const before = h.files();
  const result = await h.invoke();
  assert.equal(result.ok, true);
  assert.deepEqual(result.groups.map(group => group.id), [active.id, archived.id, dissolved.id]);
  assert.equal(result.groups[0].lastMessage.preview, 'fixture preview');
  assert.equal(result.groups[0].members[0].botId, 'companion-profile');
  assert.equal(result.groups[0].notificationMode, 'mentions');
  assert.equal(result.groups[0].supportsMemberAvatar, false);
  assert.equal(result.groups[0].supportsGroupAssistant, undefined);
  assert.deepEqual(result.groups[0].serverUnread, { count: 1, mentioned: false });
  assert.deepEqual(result.groups[0].unreadReadPositions, [{ root: '', seq: '2' }]);
  assert.deepEqual(result.groups[0].unreadEvents, [{ id: message.id, seq: '5', root: '', mentioned: false, listed: true }]);
  const schema = findHostIpcEntry(CHANNEL + ':v2').result;
  assert.equal(checkHostIpcValue(schema, result), null);
  for (const bad of [
    { unreadEvents: [{ ...result.groups[0].unreadEvents[0], seq: 5 }] },
    { unreadReadPositions: [{ root: '', seq: '2', unknown: true }] },
    { unreadEventsTruncated: 'true' },
  ]) {
    assert.ok(checkHostIpcValue(schema, { ...result, groups: [{ ...result.groups[0], ...bad }] }));
  }
  assert.equal(result.groups[1].archived, true);
  assert.equal(result.groups[1].topic, '');
  assert.equal(result.groups[1].description, '');
  assert.equal(result.groups[2].archived, true);
  assert.equal(result.groups[2].dissolvedAt, TIME);
  for (const group of result.groups.slice(1)) {
    assert.deepEqual(group.members, []);
    assert.equal(group.canInvite, false);
    assert.deepEqual(group.teammateActivity, { phase: 'idle' });
  }
  assert.deepEqual(h.calls.filter(call => call.route === '/conversations').map(call => call.after), [null, id(100)]);
  assert.deepEqual(h.calls.filter(call => call.route.endsWith('/snapshot')).map(call => call.route),
    [`/conversations/${active.id}/snapshot`]);
  assert.ok(h.calls.every(call => call.method === 'GET'));
  assert.deepEqual(h.files(), before);
  h.assertValidResult();
});

test('desktop rows preserve advertised settings and an explicitly disabled assistant', async t => {
  const room = makeRoom(1, { assistant: false, avatar: 'https://cdn.example.org/new.jpg' });
  const h = await fixture(t, route => {
    if (route === '/conversation-list-state') return [];
    if (route === '/conversations') return [room];
    if (route.endsWith('/snapshot')) return snapshot(room);
    throw new Error('Unexpected Chat read');
  }, { me: {
    groupAssistantActorId: id(9_003),
    capabilities: {
      groupAssistant: 1, conversationListStateVersion: 1, groupMemberAvatar: 1, groupAvatar: 1,
      messageReaders: 1, personalMentionHistory: 1,
    },
  } });
  const result = await h.invoke();
  assert.equal(result.ok, true);
  assert.equal(result.groups.length, 1);
  const [group] = result.groups;
  assert.equal(group.supportsGroupAssistant, true);
  assert.equal(group.assistantEnabled, false);
  assert.equal(group.supportsListRemoval, true);
  assert.equal(group.supportsMemberAvatar, true);
  assert.equal(group.avatarUrl, room.avatar);
  assert.equal(group.supportsGroupAvatar, true);
  assert.equal(group.supportsMessageReaders, true);
  assert.equal(group.supportsPersonalMentionHistory, true);
  assert.ok(h.calls.every(call => call.method === 'GET'));
  assert.deepEqual(h.authEffects, []);
  h.assertValidResult();
});

test('the roster includes the 201st visible group without opening archived history', async t => {
  const h = await fixture(t, (route, after) => {
    if (route === '/conversation-list-state') return [];
    if (route === '/conversations') {
      const start = after ? Number(after.slice(-12)) : 0;
      const size = start < 200 ? 100 : 1;
      return Array.from({ length: size }, (_, offset) => makeRoom(start + offset + 1, { archived: true }));
    }
    throw new Error('Unexpected Chat read');
  });
  const result = await h.invoke();
  assert.equal(result.ok, true);
  assert.equal(result.groups.length, 201);
  assert.equal(result.groups.at(-1).id, id(201));
  assert.deepEqual(h.calls.filter(call => call.route === '/conversations').map(call => call.after), [null, id(100), id(200)]);
  assert.ok(!h.calls.some(call => call.route.endsWith('/snapshot')));
  h.assertValidResult();
});

test('roster pagination reads past ten pages of unrelated rooms and rejects a repeated cursor', async t => {
  let repeat = true;
  const h = await fixture(t, (route, after) => {
    if (route === '/conversation-list-state') return [];
    const start = after && !repeat ? Number(after.slice(-12)) : 0;
    if (start === 1_000) return [makeRoom(1001, { archived: true })];
    return Array.from({ length: 100 }, (_, offset) => makeRoom(start + offset + 1, { kind: 'direct' }));
  });
  const failure = { ok: false, errorCode: 'SERVICE_ERROR', message: 'SERVICE_ERROR' };
  assert.deepEqual(await h.invoke(), failure);
  assert.deepEqual(h.calls.filter(call => call.route === '/conversations').map(call => call.after), [null, id(100)]);
  repeat = false;
  h.calls.length = 0;
  const result = await h.invoke();
  assert.equal(result.ok, true);
  assert.deepEqual(result.groups.map(group => group.id), [id(1001)]);
  assert.equal(h.calls.filter(call => call.route === '/conversations').length, 11);
  h.assertValidResult();
});

test('the roster honors a personal hide beyond the tenth page of list state', async t => {
  const hidden = makeRoom(1_001, { archived: true });
  const visible = makeRoom(1_002, { archived: true });
  const h = await fixture(t, (route, after) => {
    if (route === '/conversations') return [hidden, visible];
    if (route === '/conversation-list-state') {
      const start = after ? Number(after.slice(-12)) : 0;
      const count = start < 1_000 ? 100 : 1;
      return Array.from({ length: count }, (_, offset) =>
        ({ conversationId: id(start + offset + 1), hidden: true, revision: 1 }));
    }
    throw new Error('Unexpected Chat read');
  });
  const result = await h.invoke();
  assert.equal(result.ok, true);
  assert.deepEqual(result.groups.map(group => group.id), [visible.id]);
  assert.equal(h.calls.filter(call => call.route === '/conversation-list-state').length, 11);
  h.assertValidResult();
});

test('a failed snapshot never publishes a partial roster and the next read retries the failed room', async t => {
  const rooms = [makeRoom(1), makeRoom(2)];
  const failed = new Set(rooms.map(room => room.id));
  const h = await fixture(t, route => {
    if (route === '/conversation-list-state') return [];
    if (route === '/conversations') return rooms;
    const room = rooms.find(row => route === `/conversations/${row.id}/snapshot`);
    if (!room) throw new Error('Unexpected Chat read');
    return failed.has(room.id) ? { status: 500, body: { error: { message: 'private diagnostics' } } } : snapshot(room);
  });
  const failure = { ok: false, errorCode: 'SERVICE_ERROR', message: 'SERVICE_ERROR' };
  assert.deepEqual(await h.invoke(), failure, 'neither snapshot was readable');
  failed.delete(rooms[1].id);
  assert.deepEqual(await h.invoke(), failure, 'one snapshot is still missing');
  failed.clear();
  const result = await h.invoke();
  assert.equal(result.ok, true);
  assert.deepEqual(result.groups.map(group => group.id), rooms.map(room => room.id));
  const reads = h.calls.length;
  assert.deepEqual(await h.invoke(), result);
  assert.equal(h.calls.length, reads, 'only the complete roster is reused');
  h.assertValidResult();
});

test('the roster alone follows room messages after its snapshot cursor', async t => {
  const room = makeRoom(1);
  const frames = [];
  const changes = [];
  const socket = Object.assign(new EventEmitter(), {
    OPEN: 1, readyState: 1, ping() {},
    send(raw) { frames.push(JSON.parse(raw)); },
    terminate() { this.readyState = 3; this.emit('close'); },
  });
  let value = snapshot(room);
  const h = await fixture(t, route => {
    if (route === '/conversation-list-state') return [];
    if (route === '/conversations') return [room];
    if (route === `/conversations/${room.id}/snapshot`) return value;
    throw new Error('Unexpected Chat read');
  }, { socket, changed: groupId => changes.push(groupId) });
  const initial = await h.invoke();
  assert.equal(initial.groups[0].lastMessage.preview, 'fixture preview');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  socket.emit('message', JSON.stringify({ type: 'ready', actorId: OWNER_ACTOR }));
  t.mock.timers.tick(250);
  const scope = `conversation:${room.id}`;
  assert.deepEqual(frames.filter(frame => frame.scope === scope), [{ type: 'subscribe', scope, after: value.cursor }]);
  const reads = h.calls.length;
  value = { ...value, cursor: '6', messages: [{ ...message, id: id(9021), seq: '6',
    content: [{ type: 'text', text: 'fixture changed' }] }] };
  socket.emit('message', JSON.stringify({
    type: 'changes', scope, cursor: '6', changes: [{ type: 'message.created', entityId: id(9021) }],
  }));
  t.mock.timers.tick(150);
  assert.deepEqual(changes, [room.id]);
  assert.equal(h.calls.length, reads, 'the feed invalidates, without adding an HTTP poll');
  const updated = await h.invoke();
  assert.equal(updated.groups[0].lastMessage.preview, 'fixture changed');
  assert.deepEqual(frames.at(-1), { type: 'ack', scope, cursor: '6' });
  h.assertValidResult();
});

test('the list returns the existing sanitized failure and retry deadline on Chat rate limit', async t => {
  const retryAt = Math.ceil(Math.max(Date.now() + 60_000, NOW + 20_000) / 1000) * 1000;
  const room = makeRoom(1);
  const h = await fixture(t, route => {
    if (route === '/conversation-list-state') return [];
    if (route === '/conversations') return [room];
    return {
      status: 429, headers: { 'retry-after': new Date(retryAt).toUTCString() },
      body: { error: { code: 'RATE_LIMITED', message: 'private upstream diagnostics' } },
    };
  });
  const result = {
    ok: false, errorCode: 'SERVICE_ERROR', message: 'SERVICE_ERROR', retryAt,
  };
  assert.deepEqual(await h.invoke(), result);
  const chatRequests = h.calls.length;
  assert.deepEqual(await h.invoke(), result);
  assert.equal(h.calls.length, chatRequests);
  h.assertValidResult();
});

test('the roster keeps the main-chat preview when the snapshot contains only a topic reply', async t => {
  const room = makeRoom(1);
  const h = await fixture(t, route => {
    if (route === '/conversation-list-state') return [];
    if (route === '/conversations') return [room];
    if (route === `/conversations/${room.id}/snapshot`) return {
      ...snapshot(room), messages: [{ ...message, threadRootId: id(9020) }],
    };
    if (route === `/conversations/${room.id}/messages`) return [message];
    throw new Error('Unexpected Chat read');
  });
  const result = await h.invoke();
  assert.equal(result.ok, true);
  assert.equal(result.groups[0].lastMessage?.preview, 'fixture preview');
  assert.equal(h.calls.filter(call => call.route.endsWith('/messages')).length, 1);
  h.assertValidResult();
});

test('a failed main-chat backfill is retried without caching an empty preview', async t => {
  const room = makeRoom(1);
  let failed = true;
  const h = await fixture(t, route => {
    if (route === '/conversation-list-state') return [];
    if (route === '/conversations') return [room];
    if (route === `/conversations/${room.id}/snapshot`) return {
      ...snapshot(room), messages: [{ ...message, threadRootId: id(9020) }],
    };
    if (route === `/conversations/${room.id}/messages`) {
      return failed ? { status: 503, body: {} } : [message];
    }
    throw new Error('Unexpected Chat read');
  });
  assert.deepEqual(await h.invoke(), { ok: false, errorCode: 'SERVICE_ERROR', message: 'SERVICE_ERROR' });
  failed = false;
  const result = await h.invoke();
  assert.equal(result.ok, true);
  assert.equal(result.groups[0].lastMessage?.preview, 'fixture preview');
  assert.equal(h.calls.filter(call => call.route.endsWith('/messages')).length, 2);
  h.assertValidResult();
});

test('slow roster reads are shared past the cache TTL until the first read completes', { timeout: 5_000 }, async t => {
  const room = makeRoom(1);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const h = await fixture(t, async route => {
    if (route === '/conversation-list-state') return [];
    if (route === '/conversations') return [room];
    if (route === `/conversations/${room.id}/snapshot`) {
      started.resolve();
      await release.promise;
      return snapshot(room);
    }
    throw new Error('Unexpected Chat read');
  });
  const first = h.invoke();
  await started.promise;
  h.advance(30_000);
  const second = h.readDesktopGroups();
  release.resolve();
  const results = await Promise.all([first, second]);
  assert.equal(results[0].ok, true);
  assert.deepEqual(results[1], results[0]);
  assert.deepEqual(await h.invoke(), results[0]);
  assert.equal(h.calls.filter(call => call.route.endsWith('/snapshot')).length, 1);
  h.assertValidResult();
});

test('a Chat change re-reads an unarchived roster row without a new polling path', { timeout: 5_000 }, async t => {
  const scope = Promise.withResolvers();
  const changed = Promise.withResolvers();
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1, OPEN: 1, ping() {},
    send(raw) {
      const frame = JSON.parse(raw);
      if (frame.type === 'subscribe') scope.resolve(frame.scope);
    },
    terminate() { this.readyState = 3; this.emit('close'); },
  });
  let room = makeRoom(1, { archived: true });
  const h = await fixture(t, route => {
    if (route === '/conversation-list-state') return [];
    if (route === '/conversations') return [room];
    if (route === `/conversations/${room.id}/snapshot`) return snapshot(room);
    throw new Error('Unexpected Chat read');
  }, { socket, changed: changed.resolve });
  const initial = await h.invoke();
  assert.equal(initial.groups[0].archived, true);
  assert.ok(!h.calls.some(call => call.route.endsWith('/snapshot')));
  socket.emit('message', JSON.stringify({ type: 'ready', actorId: OWNER_ACTOR }));
  const actorScope = await scope.promise;
  room = { ...room, archived: false, revision: room.revision + 1 };
  socket.emit('message', JSON.stringify({
    type: 'changes', scope: actorScope, cursor: '1', changes: [{ type: 'conversation.updated', entityId: room.id }],
  }));
  assert.equal(await changed.promise, room.id);
  const updated = await h.invoke();
  assert.equal(updated.groups[0].archived, false);
  assert.equal(updated.groups[0].lastMessage.preview, 'fixture preview');
  h.assertValidResult();
});

test('unauthorized desktop roster reads never refresh or invalidate the account, including during a hold', async t => {
  let code = 'TOKEN_EXPIRED';
  const h = await fixture(t, route => route === '/conversation-list-state'
    ? [] : { status: 401, body: { error: { code } } });
  const failure = { ok: false, errorCode: 'AUTH_REQUIRED', message: 'AUTH_REQUIRED' };
  assert.deepEqual(await h.invoke(), failure);
  h.hold();
  const before = h.files();
  assert.deepEqual(await h.invoke(), failure);
  code = 'ACCOUNT_UNAVAILABLE';
  assert.deepEqual(await h.invoke(), failure);
  assert.deepEqual(h.authEffects, []);
  assert.deepEqual(h.files(), before);
  h.assertValidResult();
});

test('an owner change while Chat is reading drops the old group result with HTTP 409', { timeout: 5_000 }, async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const room = makeRoom(1);
  const h = await fixture(t, async route => {
    if (route === '/conversation-list-state') return [];
    if (route === '/conversations') return [room];
    if (route === `/conversations/${room.id}/snapshot`) {
      started.resolve();
      await release.promise;
      return snapshot(room);
    }
    throw new Error('Unexpected Chat read');
  });
  const read = h.invoke();
  await started.promise;
  h.setOwner('next-group-list-owner');
  release.resolve();
  await assert.rejects(read, { code: 'OWNER_CHANGED' });
  assert.deepEqual(h.replies, [{
    status: 409,
    body: { ok: false, error: { code: 'owner_scope_changed', message: 'Active account changed' } },
  }]);
  assert.equal(h.events.at(-1)?.outcome, 'owner_scope_changed');
});

test('the Host roster reports truncation for 100 unlisted thread replies', async t => {
  const room = makeRoom(1);
  const h = await fixture(t, route => {
    if (route === '/conversation-list-state') return [];
    if (route === '/conversations') return [room];
    if (route === `/conversations/${room.id}/snapshot`) return {
      ...snapshot(room), cursor: '105',
      messages: Array.from({ length: 100 }, (_, i) => ({
        ...message, id: id(10000 + i), seq: String(105 - i), threadRootId: message.id,
      })),
    };
    if (route === `/conversations/${room.id}/messages`) return [message];
    throw new Error('Unexpected Chat read');
  });
  const result = await h.invoke();
  assert.equal(result.ok, true);
  const [group] = result.groups;
  assert.deepEqual(group.serverUnread, { count: 0, mentioned: false });
  assert.equal(group.unreadEventsTruncated, true);
  assert.equal(Object.hasOwn(group, 'unreadEvents'), false);
  assert.deepEqual(group.unreadReadPositions, [{ root: '', seq: '2' }]);
  h.assertValidResult();
});

test('a legacy roster keeps unread totals without exposing v2 event fields', async t => {
  const room = makeRoom(1);
  const h = await fixture(t, route => {
    if (route === '/conversation-list-state') return [];
    if (route === '/conversations') return [room];
    if (route === `/conversations/${room.id}/snapshot`) return snapshot(room);
    throw new Error('Unexpected Chat read');
  }, { legacy: true });
  const result = await h.invoke();
  assert.equal(result.ok, true);
  assert.equal(checkHostIpcValue(findHostIpcEntry(CHANNEL).result, result), null);
  assert.deepEqual(result.groups[0].serverUnread, { count: 1, mentioned: false });
  assert.equal(result.groups[0].unreadEvents, undefined);
  assert.equal(result.groups[0].unreadReadPositions, undefined);
  h.assertValidResult();
});
