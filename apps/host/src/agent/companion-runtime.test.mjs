import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { startHostCompanionRuntime } from './companion-runtime.ts';
import { publishCompanionActorProfile } from '../../../desktop/src/main/companion-cloud/actorProfile.ts';
import { createCompanionHomeRegistry } from '../../../desktop/src/main/companion-cloud/homes.ts';
import { createCompanionCloudState } from '../../../desktop/src/main/companion-cloud/state.ts';
import { createServerApiClient, ServerApiError } from '../../../desktop/src/main/serverApiClient.ts';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// Test value (§3.2): #11999 review (zqchris, P1) — unit tier through real
// startHostCompanionRuntime + publishCompanionActorProfile. Existing syncProfile
// only checked canRun(botId) and the captured actor's homeDeviceId, so rebinding
// botId to a runnable replacement actor while profile/avatar I/O was in flight
// still uploaded the avatar and POSTed /actors/:oldId/profile.
test('syncProfile does not upload avatar or POST profile to old actor when botId rebinds mid-sync', async t => {
  const oldActor = { id: 'actor-old', kind: 'bot', externalId: 'bot_mia', name: 'Mia Old', avatar: null, avatarSource: null, homeDeviceId: 'host-a' };
  const replacementActor = { id: 'actor-replacement', kind: 'bot', externalId: 'bot_mia', name: 'Mia Replacement', avatar: null, avatarSource: null, homeDeviceId: 'host-a' };
  let activeActor = oldActor;
  let savedState = null;
  const state = createCompanionCloudState({
    io: {
      read: () => savedState,
      write: next => { savedState = next; },
    },
  });
  const profilePosts = [];
  const patches = [];
  let avatarUploads = 0;
  const readAvatarStarted = deferred();
  const releaseReadAvatar = deferred();

  const makeRegistry = actor => ({
    enabled: true,
    humanActorId: 'human-1',
    companionStore: false,
    directRoomClaim: false,
    registeredActors: [actor],
    actors: new Map([[actor.externalId, actor]]),
    isFresh: () => true,
    ageMs: () => 0,
    assertCurrent() {},
  });

  const runtime = startHostCompanionRuntime({
    entry: {
      readRegistry: async () => makeRegistry(activeActor),
      verifyLocalHome: async botId => ({
        botId, actorId: activeActor.id, deviceId: 'host-a', humanActorId: 'human-1',
        isFresh: () => true, assertCurrent() {},
      }),
      invalidate() {},
      setIdentityBlocked() {},
    },
    endpoint: 'https://chat.example',
    selfDeviceId: 'host-a',
    current: () => true,
    request: async (route, _signal, method = 'GET', body) => {
      if (route === '/conversations' && method === 'POST') return { id: `room-${body?.sourceId ?? 'default'}` };
      if (route === '/preferences' && method === 'GET') return [];
      if (route.endsWith('/profile') && method === 'POST') {
        profilePosts.push({ route, body });
        return { ok: true };
      }
      if (route.startsWith('/actors/') && method === 'PATCH') {
        patches.push({ route, body });
        return { ok: true };
      }
      return { ok: true };
    },
    token: () => null,
    refreshToken: async () => null,
    openSocket: async () => { throw new Error('no socket in unit test'); },
    readProfiles: async () => [{ id: 'bot_mia', status: 'active', canonicalSessionId: 'sess-1' }],
    host: {
      homes: createCompanionHomeRegistry(),
      openState: () => state,
      canonicalSession: async () => null,
      rowsAfter: async () => [],
      latestRows: async () => [],
      readValues: async () => [{ key: 'companion.profile.v1', value: { name: 'Mia', description: '', soul: 'ok', systemPrompt: '', user: '' } }],
      isBotBusy: async () => false,
      stopBotTurns: async () => undefined,
      receiveCompanionVersion: async () => 6,
      listDevices: async () => [{ deviceId: 'host-a', name: 'Host A', online: true, isSelf: true, controlEnabled: true, remoteControlEnabled: true },
        { deviceId: 'desk-b', name: 'Desk B', online: true, isSelf: false, controlEnabled: true, remoteControlEnabled: true }],
    },
    deliverClaimed: async () => ({ ok: true }),
    syncProfile: async (actor, api, assertCurrent) => {
      await publishCompanionActorProfile({
        actor,
        profile: { displayName: 'Mia Updated', avatar: 'cindy-media://blobs/new-avatar.png' },
        keepCloudAvatar: false,
        assertCurrent,
        api,
        readAvatar: async () => {
          readAvatarStarted.resolve();
          await releaseReadAvatar.promise;
          return { buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mimeType: 'image/png' };
        },
        uploadAvatar: async () => {
          avatarUploads += 1;
          return 'https://cdn.example/avatar.png';
        },
      });
    },
    media: () => ({
      cacheGeneration: 0,
      companionTransfer: { putBlob: async () => undefined, getBlob: async () => Buffer.alloc(0) },
      upload: async () => [],
      download: async () => { throw new Error('unexpected download'); },
    }),
    readDelivery: async () => false,
    changed() {},
    log: { warn() {} },
  });
  t.after(() => runtime.dispose());

  await runtime.refresh();
  const control = runtime.control(() => undefined);
  assert.ok(control, 'host control should be ready after initial refresh');

  const pendingTransfer = control.transfer('bot_mia', 'desk-b', {
    profileCorrection: { actorId: oldActor.id, version: 'v1', values: { identitySource: 'trimmed' } },
  });
  await readAvatarStarted.promise;

  // Rebind bot_mia to replacementActor (still homed & runnable on host-a) while readAvatar is paused.
  activeActor = replacementActor;
  await runtime.refresh();
  state.update('bot_mia', replacementActor.id, entry => {
    entry.roomId = 'room-replacement';
  });

  releaseReadAvatar.resolve();
  const result = await pendingTransfer;
  assert.deepEqual(result, { ok: false, code: 'FAILED', profileRepairError: 'changed' });
  assert.equal(avatarUploads, 0, 'avatar must not upload after actor rebinding');
  assert.deepEqual(profilePosts, [], 'old actor profile endpoint must not receive writes after rebinding');
  assert.deepEqual(patches, [], 'old actor ownership PATCH must not be sent after rebinding');
  assert.equal(oldActor.name, 'Mia Old');
  assert.equal(state.bot('bot_mia')?.actorId, replacementActor.id);
  assert.equal(state.bot('bot_mia')?.roomId, 'room-replacement');
});

// Test value (§3.2): #11999 review (zqchris, P1) — unit tier through real
// createServerApiClient (beforeHop) + startHostCompanionRuntime + publishCompanionActorProfile.
// When a Host profile POST receives a refreshable 401 and botId rebinds while token refresh
// is pending, beforeHop must re-verify actor binding so no second profile POST is sent.
test('Host beforeHop blocks 401 refresh replay of old-actor profile POST after rebind', async t => {
  const oldActor = { id: 'actor-old', kind: 'bot', externalId: 'bot_mia', name: 'Mia Old', avatar: null, avatarSource: null, homeDeviceId: 'host-a' };
  const replacementActor = { id: 'actor-replacement', kind: 'bot', externalId: 'bot_mia', name: 'Mia Replacement', avatar: null, avatarSource: null, homeDeviceId: 'host-a' };
  let activeActor = oldActor;
  let token = 'initial-token';
  let savedState = null;
  const state = createCompanionCloudState({
    io: {
      read: () => savedState,
      write: next => { savedState = next; },
    },
  });
  const refreshStarted = deferred();
  const releaseRefresh = deferred();
  const profilePosts = [];
  const patches = [];

  const serverApi = createServerApiClient({
    fetch: async (url, init = {}) => {
      const target = new URL(String(url));
      const method = init.method ?? 'GET';
      const route = target.pathname.replace(/^\/v1/, '');
      if (route === '/actors/actor-old/profile' && method === 'POST') {
        profilePosts.push({ route, auth: init.headers?.Authorization ?? init.headers?.authorization });
        if (profilePosts.length === 1) {
          return new Response(JSON.stringify({ error: { code: 'TOKEN_EXPIRED' } }), { status: 401, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (route.startsWith('/actors/') && method === 'PATCH') {
        patches.push({ route, body: init.body ? JSON.parse(String(init.body)) : undefined });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (route === '/preferences' && method === 'GET') {
        return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    locale: () => 'en-US',
    auth: {
      getAccessToken: () => token,
      refresh: async () => {
        refreshStarted.resolve();
        await releaseRefresh.promise;
        token = 'refreshed-token';
        return true;
      },
      invalidateSession() {},
    },
    log: { debug() {}, warn() {}, error() {} },
  });

  const makeRegistry = actor => ({
    enabled: true,
    humanActorId: 'human-1',
    companionStore: false,
    directRoomClaim: false,
    registeredActors: [actor],
    actors: new Map([[actor.externalId, actor]]),
    isFresh: () => true,
    ageMs: () => 0,
    assertCurrent() {},
  });

  // Production-equivalent Host chatRequest wiring (matches apps/host/src/main.ts beforeHop).
  const chatRequest = async (route, signal, method = 'GET', body, actorId, assertCurrent) => {
    try {
      return await serverApi(`/v1${route}`, {
        baseUrl: 'https://chat.example',
        method,
        body,
        cache: 'no-store',
        signal,
        async beforeHop() {
          signal.throwIfAborted();
          await assertCurrent?.();
          signal.throwIfAborted();
        },
        headers: { 'X-Chat-Desktop': '1', ...(actorId ? { 'X-Chat-Actor': actorId } : {}) },
      });
    } catch (error) {
      if (!(error instanceof ServerApiError) || error.statusCode === 0) throw error;
      throw Object.assign(new Error(error.code), { status: error.statusCode, retryAt: error.retryAt });
    }
  };

  const runtime = startHostCompanionRuntime({
    entry: {
      readRegistry: async () => makeRegistry(activeActor),
      verifyLocalHome: async botId => ({
        botId, actorId: activeActor.id, deviceId: 'host-a', humanActorId: 'human-1',
        isFresh: () => true, assertCurrent() {},
      }),
      invalidate() {},
      setIdentityBlocked() {},
    },
    endpoint: 'https://chat.example',
    selfDeviceId: 'host-a',
    current: () => true,
    request: chatRequest,
    token: () => token,
    refreshToken: async () => true,
    openSocket: async () => { throw new Error('no socket in unit test'); },
    readProfiles: async () => [{ id: 'bot_mia', status: 'active', canonicalSessionId: 'sess-1' }],
    host: {
      homes: createCompanionHomeRegistry(),
      openState: () => state,
      canonicalSession: async () => null,
      rowsAfter: async () => [],
      latestRows: async () => [],
      readValues: async () => [{ key: 'companion.profile.v1', value: { name: 'Mia', description: '', soul: 'ok', systemPrompt: '', user: '' } }],
      isBotBusy: async () => false,
      stopBotTurns: async () => undefined,
      receiveCompanionVersion: async () => 6,
      listDevices: async () => [{ deviceId: 'host-a', name: 'Host A', online: true, isSelf: true, controlEnabled: true, remoteControlEnabled: true },
        { deviceId: 'desk-b', name: 'Desk B', online: true, isSelf: false, controlEnabled: true, remoteControlEnabled: true }],
    },
    deliverClaimed: async () => ({ ok: true }),
    syncProfile: async (actor, api, assertCurrent) => {
      await publishCompanionActorProfile({
        actor,
        profile: { displayName: 'Mia Updated', avatar: null },
        keepCloudAvatar: true,
        assertCurrent,
        api,
        readAvatar: async () => { throw new Error('unexpected avatar read'); },
        uploadAvatar: async () => { throw new Error('unexpected avatar upload'); },
      });
    },
    media: () => ({
      cacheGeneration: 0,
      companionTransfer: { putBlob: async () => undefined, getBlob: async () => Buffer.alloc(0) },
      upload: async () => [],
      download: async () => { throw new Error('unexpected download'); },
    }),
    readDelivery: async () => false,
    changed() {},
    log: { warn() {} },
  });
  t.after(() => runtime.dispose());

  await runtime.refresh();
  const control = runtime.control(() => undefined);
  assert.ok(control, 'host control should be ready after initial refresh');

  const pendingTransfer = control.transfer('bot_mia', 'desk-b', {
    profileCorrection: { actorId: oldActor.id, version: 'v1', values: { identitySource: 'trimmed' } },
  });
  await refreshStarted.promise;

  // Rebind bot_mia to replacementActor while 401 token refresh is pending.
  activeActor = replacementActor;
  await runtime.refresh();
  state.update('bot_mia', replacementActor.id, entry => { entry.roomId = 'room-replacement'; });

  releaseRefresh.resolve();
  const result = await pendingTransfer;
  assert.deepEqual(result, { ok: false, code: 'FAILED', profileRepairError: 'changed' });
  assert.equal(profilePosts.length, 1, 'old actor profile POST must not replay after 401 refresh when actor rebound');
  assert.deepEqual(patches, [], 'old actor ownership PATCH must not be sent');
  assert.equal(state.bot('bot_mia')?.actorId, replacementActor.id);
  assert.equal(state.bot('bot_mia')?.roomId, 'room-replacement');
});

// Test value (§3.2): #11999 review (zqchris, 2026-12-01T21:47Z P1) — unit tier through real
// startHostCompanionRuntime. When a hand-over PATCH failure recovery refresh pauses in
// retireLocalCopy(Y) while WS actor.changed cancels the old refresh and a new refresh writes a
// replacement actor for X, resuming retireLocalCopy(Y) must abort the stale reconcile pass so
// old X cannot overwrite the replacement actor's local sync state or demote it.
test('cancelled Host recovery refresh does not overwrite replacement actor state after retireLocalCopy resumes', async t => {
  const actorY = { id: 'actor-y', kind: 'bot', externalId: 'bot_y', name: 'Y', avatar: null, avatarSource: null, homeDeviceId: null, disabled: false };
  const disabledY = { ...actorY, disabled: true };
  const oldX = { id: 'actor-x-old', kind: 'bot', externalId: 'bot_x', name: 'X Old', avatar: null, avatarSource: null, homeDeviceId: 'host-a' };
  const movedOldX = { ...oldX, homeDeviceId: 'desk-b' };
  const replacementX = { id: 'actor-x-replacement', kind: 'bot', externalId: 'bot_x', name: 'X Replacement', avatar: null, avatarSource: null, homeDeviceId: 'host-a' };

  let activeActors = [actorY, oldX];
  let savedState = null;
  const state = createCompanionCloudState({
    filePath: 'state.json',
    io: {
      read: () => savedState,
      write: (_path, next) => { savedState = next; },
    },
  });
  const archiveYStarted = deferred();
  const releaseArchiveY = deferred();
  const newRefreshRead = deferred();
  const wsSubscribed = deferred();
  const removeRetiredCalls = [];
  const profileChangedCalls = [];
  let wsInstance = null;
  let patchFailed = false;
  let replacementActive = false;

  const makeRegistry = list => ({
    enabled: true,
    humanActorId: 'human-1',
    companionStore: false,
    directRoomClaim: false,
    registeredActors: list,
    actors: new Map(list.filter(a => !a.disabled).map(a => [a.externalId, a])),
    isFresh: () => true,
    ageMs: () => 0,
    assertCurrent() {},
  });

  const runtime = startHostCompanionRuntime({
    entry: {
      readRegistry: async () => {
        const snapshot = makeRegistry(activeActors);
        if (replacementActive) newRefreshRead.resolve();
        return snapshot;
      },
      verifyLocalHome: async botId => {
        const found = activeActors.find(a => !a.disabled && a.externalId === botId);
        return {
          botId, actorId: found?.id ?? oldX.id, deviceId: found?.homeDeviceId ?? 'host-a', humanActorId: 'human-1',
          isFresh: () => true, assertCurrent() {},
        };
      },
      invalidate() {},
      setIdentityBlocked() {},
    },
    endpoint: 'https://chat.example',
    selfDeviceId: 'host-a',
    current: () => true,
    request: async (route, _signal, method = 'GET') => {
      if (route.startsWith('/preferences') && method === 'GET') {
        return [{
          key: 'companion.profile.v1',
          value: { name: 'X', description: '', soul: 'ok', systemPrompt: '', user: '' },
          revision: 1,
        }];
      }
      if (route === `/actors/${oldX.id}` && method === 'PATCH') {
        patchFailed = true;
        // Recovery reread sees disabled Y first, then old X confirmed moved to desk-b.
        activeActors = [disabledY, movedOldX];
        throw Object.assign(new Error('INTERNAL_ERROR'), { status: 500 });
      }
      return { ok: true };
    },
    token: () => 'host-token',
    refreshToken: async () => null,
    openSocket: async () => {
      const ws = Object.assign(new EventEmitter(), {
        OPEN: 1,
        readyState: 1,
        send(raw) {
          const msg = JSON.parse(String(raw));
          if (msg.type === 'auth') {
            queueMicrotask(() => ws.emit('message', JSON.stringify({ type: 'ready' })));
          } else if (msg.type === 'subscribe') {
            queueMicrotask(() => {
              ws.emit('message', JSON.stringify({ type: 'subscribed', scope: msg.scope }));
              wsSubscribed.resolve();
            });
          }
        },
        ping() {},
        close() { this.readyState = 3; this.emit('close'); },
        terminate() { this.readyState = 3; this.emit('close'); },
      });
      wsInstance = ws;
      setImmediate(() => ws.emit('open'));
      return ws;
    },
    readProfiles: async () => [
      { id: 'bot_y', status: 'active', canonicalSessionId: 'sess-y' },
      { id: 'bot_x', status: 'active', canonicalSessionId: 'sess-x' },
    ],
    host: {
      homes: createCompanionHomeRegistry(),
      openState: () => state,
      canonicalSession: async () => null,
      rowsAfter: async () => [],
      latestRows: async () => [],
      readValues: async () => [{ key: 'companion.profile.v1', value: { name: 'X', description: '', soul: 'ok', systemPrompt: '', user: '' } }],
      isBotBusy: async () => false,
      stopBotTurns: async () => undefined,
      receiveCompanionVersion: async () => 6,
      listDevices: async () => [
        { deviceId: 'host-a', name: 'Host A', online: true, isSelf: true, controlEnabled: true, remoteControlEnabled: true },
        { deviceId: 'desk-b', name: 'Desk B', online: true, isSelf: false, controlEnabled: true, remoteControlEnabled: true },
      ],
      retireLocalCopy: async (botId, isStillCurrent) => {
        if (botId === 'bot_y') {
          archiveYStarted.resolve();
          await releaseArchiveY.promise;
          if (isStillCurrent()) profileChangedCalls.push(botId);
        }
      },
    },
    removeRetired: async actor => {
      removeRetiredCalls.push(actor.id);
    },
    deliverClaimed: async () => ({ ok: true }),
    syncProfile: async () => undefined,
    media: () => ({
      cacheGeneration: 0,
      companionTransfer: { putBlob: async () => undefined, getBlob: async () => Buffer.alloc(0) },
      upload: async () => [],
      download: async () => { throw new Error('unexpected download'); },
    }),
    readDelivery: async () => false,
    changed() {},
    log: { warn() {} },
  });
  t.after(() => runtime.dispose());

  // Seed bot_y's known state entry so Host allows retiring disabledY on recovery refresh.
  state.update('bot_y', actorY.id, () => undefined);
  await runtime.refresh();
  await wsSubscribed.promise;
  assert.ok(wsInstance, 'host socket should connect');

  const control = runtime.control(() => undefined);
  assert.ok(control, 'host control should be ready');

  // Start hand-over of oldX -> PATCH fails -> recovery refresh pauses inside retireLocalCopy(bot_y).
  const pendingTransfer = control.transfer('bot_x', 'desk-b');
  await archiveYStarted.promise;
  assert.equal(patchFailed, true);

  // While Y's local archive is suspended, WS actor.changed cancels the old refresh and delivers replacementX.
  activeActors = [replacementX];
  replacementActive = true;
  wsInstance.emit('message', JSON.stringify({
    type: 'changes',
    scope: 'actor:human-1',
    cursor: '2',
    changes: [{ type: 'actor.changed', entityId: replacementX.id }],
  }));
  await newRefreshRead.promise;
  await runtime.refresh();
  state.update('bot_x', replacementX.id, entry => {
    entry.roomId = 'room-replacement';
    entry.prefs['companion.profile.v1'] = { hash: 'hash-new', revision: 2, local: true };
  });
  assert.equal(runtime.canRun('bot_x'), true);

  // Resume Y's local archive: the cancelled reconcile must stop immediately without touching X or Y's post-archive hooks.
  releaseArchiveY.resolve();
  const result = await pendingTransfer;
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));

  assert.equal(result.ok, false);
  assert.equal(state.bot('bot_x')?.actorId, replacementX.id, 'stale reconcile must not overwrite replacement actorId');
  assert.equal(state.bot('bot_x')?.roomId, 'room-replacement', 'stale reconcile must preserve replacement sync state');
  assert.equal(state.isDemoted('bot_x'), false, 'stale reconcile must not hide replacement local copy');
  assert.equal(runtime.canRun('bot_x'), true, 'replacement companion must stay runnable');
  assert.deepEqual(profileChangedCalls, [], 'cancelled archive must not fire stale onProfileChanged');
  assert.deepEqual(removeRetiredCalls, [], 'cancelled reconcile must not fire stale onRetiredCopy');
  const persisted = JSON.parse(savedState);
  assert.equal(persisted.bots.bot_x.actorId, replacementX.id);
  assert.equal(persisted.bots.bot_x.demoted, undefined);
});
