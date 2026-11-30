import assert from 'node:assert/strict';
import test from 'node:test';
import { startHostCompanionRuntime } from './companion-runtime.ts';
import { publishCompanionActorProfile } from '../../../desktop/src/main/companion-cloud/actorProfile.ts';
import { createCompanionHomeRegistry } from '../../../desktop/src/main/companion-cloud/homes.ts';
import { createCompanionCloudState } from '../../../desktop/src/main/companion-cloud/state.ts';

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
