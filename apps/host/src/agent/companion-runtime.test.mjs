import assert from 'node:assert/strict';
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
