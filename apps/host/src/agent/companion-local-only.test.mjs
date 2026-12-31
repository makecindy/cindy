import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { createChatMediaCore } from '../../../desktop/src/main/maker-ipc/chatServerMediaCore.ts';
import { createCompanionHomeRegistry } from '../../../desktop/src/main/companion-cloud/homes.ts';
import { createCompanionCloudHostCore, createCompanionValuesReader } from '../../../desktop/src/main/companion-cloud/hostCore.ts';
import { COMPANION_SESSION_CLEAR_KEY } from '../../../desktop/src/main/companion-cloud/uploader.ts';
import { publishCompanionActorProfile, readCompanionActorProfile } from '../../../desktop/src/main/companion-cloud/actorProfile.ts';
import { createCompanionCloudState } from '../../../desktop/src/main/companion-cloud/state.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostCompanionEntry } from './companion-entry.ts';
import { startHostCompanionRuntime } from './companion-runtime.ts';

const BOT = 'local-bot';
const ACTOR = 'local-bot-actor';
const SESSION = 'local-bot-session';
const ROOM = 'local-bot-room';
const SELF = 'host-device';
const RESUMED_AT = 1_700_000_000_000;

async function openProfileDatabase(cloudSync) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-local-only-'));
  const owner = 'local-only-owner';
  configureAppDataDir(home);
  configureHostOwner({ userDataDir: home, ownerId: owner });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: home, ownerId: owner, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
  setCurrentDbClient(db, owner);
  const closeDatabase = async () => {
    clearCurrentDbClient(db);
    await db.dispose();
    rmSync(home, { recursive: true, force: true });
  };
  opened.db.prepare('INSERT INTO bot_profiles (id, display_name, current_version, created_at, updated_at) VALUES (?, ?, 1, 1, 1)')
    .run(BOT, 'Local companion');
  const setAvatar = avatar => {
    opened.db.prepare('UPDATE bot_profiles SET avatar = ? WHERE id = ?').run(avatar, BOT);
  };
  opened.db.prepare('INSERT INTO bot_profile_versions (id, bot_id, version, capabilities_json, created_at) VALUES (?, ?, 1, ?, 1)')
    .run(`${BOT}:1`, BOT, JSON.stringify(cloudSync));
  const switchCloudSync = next => {
    opened.db.prepare('UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = ?').run(JSON.stringify(next), BOT);
  };
  const breakProfileVersions = () => { opened.db.exec('ALTER TABLE bot_profile_versions RENAME TO bot_profile_versions_unreadable'); };
  opened.db.prepare('INSERT INTO sessions (id, created_at, updated_at) VALUES (?, 1, 1)').run(SESSION);
  const addMessage = row => {
    opened.db.prepare('INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(row.id, row.clientId, SESSION, row.role, row.content, row.createdAt);
  };
  const setClearedAt = clearedAt => {
    opened.db.prepare('UPDATE sessions SET cleared_at = ? WHERE id = ?').run(clearedAt, SESSION);
  };
  const linkCanonicalSession = () => {
    opened.db.prepare("INSERT OR REPLACE INTO bot_session_links (id, bot_id, session_id, role, created_at) VALUES (?, ?, ?, 'canonical', 1)")
      .run(`${BOT}:${SESSION}`, BOT, SESSION);
  };
  return { closeDatabase, switchCloudSync, breakProfileVersions, addMessage, setAvatar, setClearedAt, linkCanonicalSession };
}

function held() {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  return { gate, release: () => release() };
}

function readRealCloudSync() {
  const unused = () => assert.fail('The local-only fixture reads cloud sync only');
  return createCompanionCloudHostCore(new Proxy({}, { get: (_target, key) => key === 'repairStateOnRead' ? false : unused }))
    .readCloudSync;
}

function productionHostCore() {
  let flushGate;
  const syncGates = [];
  let staleSyncGate;
  let flushes = 0;
  const unused = () => assert.fail('The local-only fixture reads conversation rows and cloud sync only');
  const ports = {
    repairStateOnRead: false,
    async flushAssistantSamplingMetadata() {
      flushes += 1;
      const gate = flushGate;
      flushGate = undefined;
      if (gate) await gate.gate;
      return true;
    },
    getAssistantSamplingRuntimeId: () => null,
  };
  const core = createCompanionCloudHostCore(new Proxy(ports, { get: (target, key) => key in target ? target[key] : unused }));
  return {
    latestRows: core.latestRows, rowsAfter: core.rowsAfter,
    async readCloudSync() {
      const gate = syncGates.shift();
      if (gate) await gate.gate;
      const settings = await core.readCloudSync();
      const stale = staleSyncGate;
      staleSyncGate = undefined;
      if (stale) await stale.gate;
      return settings;
    },
    holdFlush: gate => { flushGate = gate; }, holdSyncRead: gate => { syncGates.push(gate); },
    holdSyncResult: gate => { staleSyncGate = gate; }, flushes: () => flushes,
  };
}

function rowAt(id, role, createdAt, text) {
  return { id, clientId: id, role, content: JSON.stringify(text), agentMeta: null, createdAt };
}

function startRuntime(t, closeDatabase, rows, cloudActor = {},
  { refuseSwitchOff = false, roomGate, latestGate, sessionGate, valuesGate, uploadMedia, cloudEntry = false, core,
    directRoomClaim = false, executions = [], syncProfile: customSyncProfile, deliverClaimed: customDeliverClaimed,
    coordination = false, savedState, offline = false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const actor = { id: ACTOR, kind: 'bot', externalId: BOT, name: 'Local companion', homeDeviceId: SELF, disabled: false, ...cloudActor };
  const writes = [];
  const profileSyncs = [];
  const syncSwitches = [];
  const claimedDeliveries = [];
  let latestReads = 0;
  let sessionReads = 0;
  let valueReads = 0;
  let profileReads = 0;
  let localProfiles = [{ id: BOT, status: 'active', canonicalSessionId: SESSION }];
  let profilesGate;
  let refuseRooms = false;
  let refuseActorLookups = 0;
  let actorLookupGate;
  let actorLookups = 0;
  let clock = 0;
  let activeSocket;
  let cursorSeq = 0;
  const request = async (route, _signal, method = 'GET', body) => {
    if (method !== 'GET') writes.push({ route, method, body });
    if (route === '/me') {
      return {
        actor: { id: 'human' },
        deviceId: SELF,
        capabilities: { companionHome: true, ...(directRoomClaim ? { directRoomClaim: true } : {}) },
      };
    }
    if (route === '/actors' && method === 'GET') {
      actorLookups += 1;
      const gate = actorLookupGate;
      actorLookupGate = undefined;
      if (gate) await gate.gate;
      if (refuseActorLookups > 0) {
        refuseActorLookups -= 1;
        throw Object.assign(new Error('SERVICE_UNAVAILABLE'), { status: 503 });
      }
      return [{ ...actor }];
    }
    if (route === '/conversations' && method === 'POST') {
      if (refuseRooms) throw Object.assign(new Error('SERVICE_UNAVAILABLE'), { status: 503 });
      const gate = roomGate;
      roomGate = undefined;
      if (gate) await gate.gate;
      return { id: ROOM };
    }
    if (route === `/conversations/${ROOM}/executions` && method === 'GET') return executions.map(item => ({ ...item }));
    if (route.startsWith(`/conversations/${ROOM}/messages/`) && method === 'GET') {
      const id = route.slice(`/conversations/${ROOM}/messages/`.length);
      return { id, authorId: 'human', content: [{ type: 'text', text: 'Cloud prompt' }] };
    }
    if (route === '/executions/claim' && method === 'POST') {
      const target = executions.find(item => item.status === 'queued'
        && (!body?.executionId || item.id === body.executionId)
        && (!body?.execution_id || item.id === body.execution_id));
      if (target) target.status = 'running';
      return { execution: target ? { ...target } : null };
    }
    if (route.startsWith(`/conversations/${ROOM}/executions/`) && method === 'POST') {
      const id = route.split('/')[4];
      const target = executions.find(item => item.id === id);
      if (target && body?.action === 'complete') target.status = 'completed';
      return { ok: true };
    }
    if (route === `/conversations/${ROOM}/import`) return body.messages.map(item => ({ sourceId: item.sourceId, id: item.sourceId }));
    if (route === `/actors/${ACTOR}` && method === 'PATCH') {
      if (refuseSwitchOff) throw Object.assign(new Error('SERVICE_UNAVAILABLE'), { status: 503 });
      Object.assign(actor, body.disabled === undefined ? {} : { disabled: body.disabled });
      return { ...actor };
    }
    if (method === 'POST') return { revision: 1 };
    return [];
  };
  let runtime;
  let entry;
  t.after(async () => {
    runtime?.dispose();
    entry?.dispose();
    await closeDatabase();
  });
  entry = cloudEntry ? createHostCompanionEntry({ selfDeviceId: () => SELF, profileHoldGeneration: () => 0,
    profileHeld: () => false, request, now: () => clock }) : undefined;
  runtime = startHostCompanionRuntime({
    entry: entry ?? {
      async readRegistry() {
        if (offline) throw Object.assign(new Error('SERVICE_UNAVAILABLE'), { status: 503 });
        const startedAt = Date.now();
        const live = actor.disabled ? [] : [[BOT, actor], [ACTOR, actor]];
        return { enabled: true, humanActorId: 'human', directRoomClaim, companionStore: false,
          actors: new Map(live), registeredActors: [{ ...actor }],
          assertCurrent() {}, ageMs: () => Date.now() - startedAt, isFresh: () => true };
      },
      invalidate() {},
      setIdentityBlocked() {},
    },
    endpoint: 'https://chat.invalid', selfDeviceId: SELF, token: () => 'fixture-token',
    refreshToken: async () => {}, request, current: () => true,
    readProfiles: async () => {
      profileReads += 1;
      const gate = profilesGate;
      profilesGate = undefined;
      if (gate) await gate.gate;
      return localProfiles;
    },
    changed() {}, accountPreferenceChanged() {}, peerInboxChanged() {}, accountChangesResumed() {},
    deliverClaimed: customDeliverClaimed ?? (async (_home, botId, message) => {
      if (!directRoomClaim) assert.fail('No work is delivered in this fixture');
      claimedDeliveries.push({ botId, message });
      return { ok: true };
    }),
    syncProfile: customSyncProfile ?? (async () => { profileSyncs.push(BOT); }),
    host: {
      homes: createCompanionHomeRegistry(),
      openState: () => createCompanionCloudState({ filePath: '<fixture>', io: { read: () => null, write() {} } }),
      ...savedState,
      readCloudSync: core?.readCloudSync ?? readRealCloudSync(),
      writeCloudSync: async (botId, enabled) => { syncSwitches.push({ botId, enabled }); },
      readValues: async () => {
        valueReads += 1;
        const gate = valuesGate;
        valuesGate = undefined;
        if (gate) await gate.gate;
        return [{ key: 'companion.profile.v1', value: { name: 'Local companion', soul: 'Private memory' } }];
      },
      canonicalSession: async botId => {
        sessionReads += 1;
        const gate = sessionGate;
        sessionGate = undefined;
        if (gate) await gate.gate;
        return botId === BOT ? SESSION : null;
      },
      latestRows: async () => {
        latestReads += 1;
        const gate = latestGate;
        latestGate = undefined;
        if (gate) await gate.gate;
        return [...rows].reverse();
      },
      rowsAfter: async (_session, cursor) => rows.filter(row => row.createdAt > cursor.createdAt),
      ...(core ? { latestRows: core.latestRows, rowsAfter: core.rowsAfter } : {}),
      ...(coordination ? {
        receiveCompanionVersion: async () => 1,
        stopBotTurns: async () => {},
        isBotBusy: async () => false,
      } : {}),
    },
    media: () => (uploadMedia ? { upload: uploadMedia } : {}), readDelivery: async () => false,
    log: { warn() {} },
    async openSocket() {
      const ws = new EventEmitter();
      Object.assign(ws, { OPEN: 1, readyState: 1, send() {}, ping() {}, terminate() { ws.readyState = 0; } });
      activeSocket = ws;
      return ws;
    },
  });
  const turn = async (rounds = 40) => { for (let n = 0; n < rounds; n += 1) await flush(); };
  const advance = async ms => { await turn(); t.mock.timers.tick(ms); await turn(); };
  const settle = async () => {
    for (let round = 0; round < 6; round += 1) {
      for (let turn = 0; turn < 40; turn += 1) await flush();
      t.mock.timers.tick(61_000);
    }
    for (let turn = 0; turn < 40; turn += 1) await flush();
  };
  const connectWorkChannel = async () => {
    for (let n = 0; n < 40 && !activeSocket; n += 1) await turn(1);
    assert.ok(activeSocket, 'websocket is open');
    activeSocket.emit('message', JSON.stringify({ type: 'ready' }));
    await turn(40);
    activeSocket.emit('message', JSON.stringify({ type: 'subscribed', scope: 'actor:human' }));
    await turn(10);
  };
  const notifyWorkAvailable = () => {
    cursorSeq += 1;
    activeSocket.emit('message', JSON.stringify({
      type: 'changes',
      scope: 'actor:human',
      cursor: String(cursorSeq),
      changes: [{ type: 'work.available', data: { work: [{ conversationId: ROOM, botId: ACTOR }] } }],
    }));
  };
  return { runtime, writes, profileSyncs, syncSwitches, claimedDeliveries, actor, settle, advance, turn,
    latestReads: () => latestReads, sessionReads: () => sessionReads,
    valueReads: () => valueReads, profileReads: () => profileReads,
    holdNextProfilesRead: gate => { profilesGate = gate; },
    refuseRooms: () => { refuseRooms = true; },
    refuseNextActorLookup: () => { refuseActorLookups += 1; },
    holdNextActorLookup: gate => { actorLookupGate = gate; }, actorLookups: () => actorLookups,
    outliveCloudDirectory: () => { clock += 61_000; },
    advanceClock: ms => { clock += ms; }, reconnect: () => { offline = false; }, removeProfile: () => { localProfiles = []; },
    connectWorkChannel, notifyWorkAvailable };
}

const uploadedValues = writes => writes.filter(write => write.route === '/preferences' && write.body?.value !== null);
const importedSources = writes => writes.filter(write => write.route === `/conversations/${ROOM}/import`)
  .flatMap(write => write.body.messages.map(message => message.sourceId));

test('a companion switched to local-only before Host took over uploads nothing and cannot claim group work', async t => {
  const { closeDatabase } = await openProfileDatabase({ cloudSync: false });
  const { runtime, writes, profileSyncs, actor, settle } = startRuntime(t, closeDatabase, [
    rowAt('private-question', 'user', RESUMED_AT - 2_000, 'Private question'),
    rowAt('private-answer', 'assistant', RESUMED_AT - 1_000, 'Private answer'),
  ]);
  await settle();
  assert.deepEqual(uploadedValues(writes), [], 'no stored value reaches the cloud');
  assert.deepEqual(importedSources(writes), [], 'no conversation message reaches the cloud');
  assert.deepEqual(profileSyncs, [], 'the name and avatar stay on this computer');
  assert.equal(runtime.canRun(BOT), false, 'the companion cannot claim group work as a cloud companion');
  assert.equal(actor.disabled, true, 'Host finishes switching the cloud copy off');
});

test('a companion that resumed syncing uploads only what was said after it resumed', async t => {
  const { closeDatabase } = await openProfileDatabase({ cloudSyncSince: RESUMED_AT });
  const { runtime, writes, actor, settle } = startRuntime(t, closeDatabase, [
    rowAt('private-question', 'user', RESUMED_AT - 2_000, 'Private question'),
    rowAt('private-answer', 'assistant', RESUMED_AT - 1_000, 'Private answer'),
    rowAt('shared-question', 'user', RESUMED_AT + 1_000, 'Shared question'),
    rowAt('shared-answer', 'assistant', RESUMED_AT + 2_000, 'Shared answer'),
  ]);
  await settle();
  assert.deepEqual(importedSources(writes).sort(), [
    `cindy:${SESSION}:shared-answer`, `cindy:${SESSION}:shared-question`,
  ]);
  assert.equal(runtime.canRun(BOT), true);
  assert.equal(actor.disabled, false);
});

test('Host keeps a companion local-only when its cloud copy was switched off from another device', async t => {
  const { closeDatabase } = await openProfileDatabase({ cloudSync: false });
  const { runtime, writes, syncSwitches, settle } = startRuntime(t, closeDatabase, [
    rowAt('private-question', 'user', RESUMED_AT - 2_000, 'Private question'),
  ], { homeDeviceId: 'desktop-device', disabled: true });
  await settle();
  assert.deepEqual(syncSwitches, [], 'the local-only choice is not turned back on');
  assert.deepEqual(uploadedValues(writes), []);
  assert.deepEqual(importedSources(writes), []);
  assert.equal(runtime.canRun(BOT), false);
});

test('a local-only companion stays out of cloud work while its cloud copy cannot be switched off yet', async t => {
  const { closeDatabase } = await openProfileDatabase({ cloudSync: false });
  const { runtime, writes, profileSyncs, actor, settle } = startRuntime(t, closeDatabase, [
    rowAt('private-question', 'user', RESUMED_AT - 2_000, 'Private question'),
  ], {}, { refuseSwitchOff: true });
  await settle();
  assert.equal(actor.disabled, false, 'the cloud copy is still on');
  assert.equal(runtime.canRun(BOT), false, 'the companion cannot claim group work as a cloud companion');
  assert.deepEqual(uploadedValues(writes), []);
  assert.deepEqual(importedSources(writes), []);
  assert.deepEqual(profileSyncs, []);
});

async function deleteWhileOffline(t, entry) {
  const { closeDatabase } = await openProfileDatabase({});
  const { openState, deferRetirement } = createCompanionCloudHostCore({ repairStateOnRead: false });
  openState('https://chat.invalid', 'human').update(BOT, ACTOR, saved => { Object.assign(saved, entry); });
  const f = startRuntime(t, closeDatabase, [], {}, { savedState: { openState, deferRetirement }, offline: true });
  await f.runtime.refresh().catch(() => undefined);
  await f.runtime.retire(BOT, { keepLocalProject: true });
  f.removeProfile();
  assert.deepEqual(f.writes, [], 'nothing reaches the cloud while it is unreachable');
  f.reconnect();
  await f.runtime.refresh();
  await f.settle();
  return f;
}

test('a companion deleted while the cloud is unreachable leaves the cloud after reconnecting', async t => {
  const { actor, writes } = await deleteWhileOffline(t, { prefsSeeded: true });
  assert.equal(actor.disabled, true);
  assert.equal(writes.some(write => JSON.stringify(write.body).includes('keep_project')), true, 'the kept project is recorded');
});

test('deleting an offline copy of a companion that runs elsewhere leaves its cloud copy alone', async t => {
  const { actor } = await deleteWhileOffline(t, { demoted: true });
  assert.equal(actor.disabled, false);
});

async function switchOffWhileMirroring(t, gates, rows = []) {
  const { closeDatabase, switchCloudSync } = await openProfileDatabase({});
  const fixture = startRuntime(t, closeDatabase, rows, {}, { refuseSwitchOff: true, ...gates });
  const waitFor = async (reason, check) => {
    for (let tick = 0; tick < 20 && !check(); tick += 1) await fixture.advance(1_000);
    assert.ok(check(), reason);
  };
  const switchOff = async () => {
    switchCloudSync({ cloudSync: false });
    await fixture.runtime.refresh();
    assert.equal(fixture.runtime.canRun(BOT), false);
    assert.equal(fixture.actor.disabled, false, 'the cloud copy is still on');
  };
  return { ...fixture, waitFor, switchOff };
}

test('a mirror that was creating the room when sync was switched off sends nothing afterwards', async t => {
  const room = held();
  const rows = [];
  const f = await switchOffWhileMirroring(t, { roomGate: room }, rows);
  await f.waitFor('the mirror started creating the room', () => f.writes.some(write => write.route === '/conversations'));
  await f.switchOff();
  rows.push(rowAt('private-after-off', 'user', Date.now(), 'Private after switching off'));
  room.release();
  await f.settle();
  assert.deepEqual(importedSources(f.writes), []);
});

test('a mirror that was reading the conversation when sync was switched off sends nothing afterwards', async t => {
  const latest = held();
  const rows = [];
  const f = await switchOffWhileMirroring(t, { latestGate: latest }, rows);
  await f.waitFor('the mirror started reading the conversation', () => f.latestReads() > 0);
  await f.switchOff();
  rows.push(rowAt('private-after-off', 'user', Date.now(), 'Private after switching off'));
  latest.release();
  await f.settle();
  assert.deepEqual(importedSources(f.writes), []);
});

test('a mirror that was uploading an attachment when sync was switched off does not send the message', async t => {
  const upload = held();
  const uploads = [];
  const uploadMedia = async (_room, source) => {
    uploads.push(source);
    await upload.gate;
    return [{ type: 'image', mediaId: 'private-media' }];
  };
  const f = await switchOffWhileMirroring(t, { uploadMedia }, [{
    id: 'private-photo', clientId: 'private-photo', role: 'user', agentMeta: null, createdAt: RESUMED_AT,
    content: JSON.stringify({ text: 'Private photo', images: [{ url: 'blob:private-photo', name: 'private.png', size: 10 }] }),
  }]);
  await f.waitFor('the mirror started uploading the attachment', () => uploads.length > 0);
  await f.switchOff();
  upload.release();
  await f.settle();
  assert.deepEqual(uploads, [`cindy:${SESSION}:private-photo`]);
  assert.deepEqual(importedSources(f.writes), []);
});

for (const stage of ['read', 'prepare', 'put']) {
  test(`switching sync off during attachment ${stage} stops the next media request`, async t => {
    const gate = held();
    const steps = [];
    const visit = async step => {
      steps.push(step);
      if (step === stage) await gate.gate;
    };
    const media = createChatMediaCore({
      captureCacheValidity: () => () => {},
      readMedia: async () => { await visit('read'); return { buffer: Buffer.from('photo') }; },
      fetch: async () => { await visit('put'); return { ok: true }; },
      supportedMime: () => false,
    }, async route => {
      await visit(route.endsWith('/complete') ? 'complete' : 'prepare');
      return { id: 'photo', uploadUrl: 'https://media.invalid/photo' };
    }, () => true, 'https://chat.invalid');
    const f = await switchOffWhileMirroring(t, { uploadMedia: media.upload }, [{
      ...rowAt('photo', 'user', RESUMED_AT, ''),
      content: JSON.stringify({ images: [{ url: 'cindy-media://photo', name: 'photo.png', size: 5 }] }),
    }]);
    await f.waitFor(stage, () => steps.includes(stage));
    await f.switchOff();
    gate.release();
    await f.settle();
    assert.deepEqual(steps, ['read', 'prepare', 'put'].slice(0, steps.indexOf(stage) + 1));
    assert.deepEqual(importedSources(f.writes), []);
  });
}

test('a mirror that was finding the conversation when sync was switched off does not create a cloud room', async t => {
  const session = held();
  const f = await switchOffWhileMirroring(t, { sessionGate: session });
  await f.waitFor('the mirror started finding the conversation', () => f.sessionReads() > 0);
  f.refuseRooms();
  await f.switchOff();
  const before = f.writes.length;
  session.release();
  await f.turn(200);
  assert.deepEqual(f.writes.slice(before).filter(write => write.route === '/conversations'), []);
});

const privatePhotos = createdAt => ({
  id: 'after-private', clientId: 'after-private', role: 'user', agentMeta: null, createdAt,
  content: JSON.stringify({ text: 'Private after switching off', images: [
    { url: 'blob:after-private-1', name: 'first.png', size: 10 }, { url: 'blob:after-private-2', name: 'second.png', size: 10 },
  ] }),
});

async function readingWhenLocalSwitchChanges(t, change, { outlive = false } = {}) {
  const { closeDatabase, switchCloudSync, breakProfileVersions } = await openProfileDatabase({});
  const latest = held();
  const rows = [];
  const uploads = [];
  const uploadMedia = async (_room, source) => {
    uploads.push(source);
    return [{ type: 'image', mediaId: `${source}-media` }];
  };
  const f = startRuntime(t, closeDatabase, rows, {}, { refuseSwitchOff: true, latestGate: latest, uploadMedia, cloudEntry: true });
  for (let tick = 0; tick < 20 && f.latestReads() === 0; tick += 1) await f.advance(1_000);
  assert.ok(f.latestReads() > 0, 'the mirror started reading the conversation');
  assert.equal(f.runtime.canRun(BOT), true);
  change({ switchCloudSync, breakProfileVersions });
  if (outlive) f.outliveCloudDirectory();
  f.refuseNextActorLookup();
  await f.runtime.refresh(0);
  const claimableAfterRefresh = f.runtime.canRun(BOT);
  rows.push(privatePhotos(Date.now()));
  latest.release();
  await f.settle();
  return { ...f, uploads, claimableAfterRefresh };
}

const switchOffLocally = ({ switchCloudSync }) => switchCloudSync({ cloudSync: false });

test('switching sync off stops a running mirror even when the cloud directory cannot be refreshed', async t => {
  const f = await readingWhenLocalSwitchChanges(t, switchOffLocally);
  assert.deepEqual(f.uploads, []);
  assert.deepEqual(importedSources(f.writes), []);
  assert.equal(f.claimableAfterRefresh, false);
});

test('switching sync off stops a running mirror when the cloud directory has also gone stale', async t => {
  const f = await readingWhenLocalSwitchChanges(t, switchOffLocally, { outlive: true });
  assert.deepEqual(f.uploads, []);
  assert.deepEqual(importedSources(f.writes), []);
  assert.equal(f.claimableAfterRefresh, false);
});

test('a running mirror stops while the sync switch cannot be read', async t => {
  const f = await readingWhenLocalSwitchChanges(t, ({ breakProfileVersions }) => breakProfileVersions());
  assert.deepEqual(f.uploads, []);
  assert.deepEqual(importedSources(f.writes), []);
  assert.equal(f.claimableAfterRefresh, false);
});

async function mirrorHeldInSamplingFlush(t, cloudSync = {}) {
  const { closeDatabase, switchCloudSync, addMessage } = await openProfileDatabase(cloudSync);
  const core = productionHostCore();
  const flush = held();
  core.holdFlush(flush);
  const uploads = [];
  const uploadMedia = async (_room, source) => {
    uploads.push(source);
    return [{ type: 'image', mediaId: `${source}-media` }];
  };
  const f = startRuntime(t, closeDatabase, [], {}, { refuseSwitchOff: true, uploadMedia, cloudEntry: true, core });
  for (let tick = 0; tick < 20 && core.flushes() === 0; tick += 1) await f.advance(1_000);
  assert.ok(core.flushes() > 0, 'the mirror is reading the conversation');
  const addTurn = prefix => {
    const photos = privatePhotos(Date.now());
    addMessage({ ...photos, id: `${prefix}-photos`, clientId: `${prefix}-photos` });
    addMessage({ ...rowAt(`${prefix}-text`, 'assistant', Date.now() + 1, 'Text after the photos'), id: `${prefix}-text` });
  };
  return { ...f, core, flush, uploads, switchCloudSync, addTurn };
}

test('a mirror released before a concurrent refresh has read the local switch sends nothing', async t => {
  const f = await mirrorHeldInSamplingFlush(t);
  f.switchCloudSync({ cloudSync: false });
  f.refuseNextActorLookup();
  const pending = f.runtime.refresh(0);
  f.addTurn('after-private');
  f.flush.release();
  await pending;
  await f.settle();
  assert.deepEqual(f.uploads, []);
  assert.deepEqual(importedSources(f.writes), []);
  assert.equal(f.runtime.canRun(BOT), false);
});

test('a mirror waits for a slow local switch read before sending anything', async t => {
  const f = await mirrorHeldInSamplingFlush(t);
  const syncRead = held();
  f.switchCloudSync({ cloudSync: false });
  f.refuseNextActorLookup();
  f.core.holdSyncRead(syncRead);
  const pending = f.runtime.refresh(0);
  f.addTurn('after-private');
  f.flush.release();
  await f.turn(200);
  assert.deepEqual(f.uploads, [], 'nothing is uploaded while the switch is being read');
  assert.deepEqual(importedSources(f.writes), []);
  syncRead.release();
  await pending;
  await f.settle();
  assert.deepEqual(f.uploads, []);
  assert.deepEqual(importedSources(f.writes), []);
  assert.equal(f.runtime.canRun(BOT), false);
});

test('a mirror still syncing finishes its pass across a concurrent refresh', async t => {
  const f = await mirrorHeldInSamplingFlush(t);
  const pending = f.runtime.refresh(0);
  f.addTurn('after-shared');
  f.flush.release();
  await pending;
  await f.turn(200);
  assert.deepEqual(f.uploads, [`cindy:${SESSION}:after-shared-photos`, `cindy:${SESSION}:after-shared-photos`]);
  assert.deepEqual(importedSources(f.writes).sort(), [`cindy:${SESSION}:after-shared-photos`, `cindy:${SESSION}:after-shared-text`]);
  assert.equal(f.runtime.canRun(BOT), true);
});

async function overlappingRefreshAfterSwitchOff(t, { refuseDirectory }) {
  const f = await mirrorHeldInSamplingFlush(t);
  const directory = held();
  f.holdNextActorLookup(directory);
  if (refuseDirectory) f.refuseNextActorLookup();
  const lookups = f.actorLookups();
  const first = f.runtime.refresh(0);
  await f.turn(100);
  assert.equal(f.actorLookups(), lookups + 1, 'the first refresh is waiting for the cloud directory');
  f.switchCloudSync({ cloudSync: false });
  const second = f.runtime.refresh(0);
  f.addTurn('after-private');
  f.flush.release();
  await f.turn(200);
  assert.deepEqual(f.uploads, [], 'nothing is uploaded before the cloud directory answers');
  assert.deepEqual(importedSources(f.writes), []);
  directory.release();
  await first;
  await second;
  await f.settle();
  assert.deepEqual(f.uploads, []);
  assert.deepEqual(importedSources(f.writes), []);
  assert.equal(f.runtime.canRun(BOT), false);
}

test('a refresh that joins one already waiting for the cloud directory still reads the local switch', async t => {
  await overlappingRefreshAfterSwitchOff(t, { refuseDirectory: false });
});

test('a refresh that joins one whose cloud directory then fails still reads the local switch', async t => {
  await overlappingRefreshAfterSwitchOff(t, { refuseDirectory: true });
});

test('an older local switch read that finishes last does not turn sync back on', async t => {
  const f = await mirrorHeldInSamplingFlush(t);
  const olderResult = held();
  f.core.holdSyncResult(olderResult);
  const first = f.runtime.refresh(0);
  await f.turn(100);
  f.switchCloudSync({ cloudSync: false });
  const second = f.runtime.refresh(0);
  await f.turn(100);
  olderResult.release();
  await first;
  await second;
  f.addTurn('after-private');
  f.flush.release();
  await f.settle();
  assert.deepEqual(f.uploads, []);
  assert.deepEqual(importedSources(f.writes), []);
  assert.equal(f.runtime.canRun(BOT), false);
});

test('a mirror waiting on an older local switch read still waits for a slower newer read before sending', async t => {
  const f = await mirrorHeldInSamplingFlush(t);
  const readA = held();
  const readB = held();
  f.core.holdSyncRead(readA);
  f.core.holdSyncRead(readB);
  f.refuseNextActorLookup();
  const first = f.runtime.refresh(0);
  f.addTurn('after-private');
  f.flush.release();
  await f.turn(100);
  f.switchCloudSync({ cloudSync: false });
  const second = f.runtime.refresh(0);
  await f.turn(100);
  readA.release();
  await f.turn(200);
  assert.deepEqual(f.uploads, [], 'older enabled read does not release sends while newer read is in flight');
  assert.deepEqual(importedSources(f.writes), []);
  readB.release();
  await first;
  await second;
  await f.settle();
  assert.deepEqual(f.uploads, []);
  assert.deepEqual(importedSources(f.writes), []);
  assert.equal(f.runtime.canRun(BOT), false);
});

test('a value upload held in readValues waits for a slow local switch read and uploads nothing when turned off', async t => {
  const { closeDatabase, switchCloudSync } = await openProfileDatabase({ cloudSync: true });
  const core = productionHostCore();
  const valuesGate = held();
  const f = startRuntime(t, closeDatabase, [], {}, { refuseSwitchOff: true, valuesGate, cloudEntry: true, core });
  for (let tick = 0; tick < 30 && f.valueReads() === 0; tick += 1) await f.advance(1_000);
  assert.ok(f.valueReads() > 0, 'the value uploader is reading local values');
  const syncRead = held();
  switchCloudSync({ cloudSync: false });
  f.refuseNextActorLookup();
  core.holdSyncRead(syncRead);
  const pending = f.runtime.refresh(0);
  valuesGate.release();
  await f.turn(200);
  assert.deepEqual(uploadedValues(f.writes), [], 'nothing is uploaded while the local switch read is in flight');
  syncRead.release();
  await pending;
  await f.settle();
  assert.deepEqual(uploadedValues(f.writes), []);
  assert.equal(f.runtime.canRun(BOT), false);
});

test('a value upload held in readValues pauses and aborts when the in-flight local switch read fails', async t => {
  const { closeDatabase, breakProfileVersions } = await openProfileDatabase({ cloudSync: true });
  const core = productionHostCore();
  const valuesGate = held();
  const f = startRuntime(t, closeDatabase, [], {}, { refuseSwitchOff: true, valuesGate, cloudEntry: true, core });
  for (let tick = 0; tick < 30 && f.valueReads() === 0; tick += 1) await f.advance(1_000);
  assert.ok(f.valueReads() > 0, 'the value uploader is reading local values');
  const syncRead = held();
  breakProfileVersions();
  f.refuseNextActorLookup();
  core.holdSyncRead(syncRead);
  const pending = f.runtime.refresh(0);
  valuesGate.release();
  await f.turn(200);
  assert.deepEqual(uploadedValues(f.writes), [], 'nothing is uploaded while the unreadable switch read is in flight');
  syncRead.release();
  await pending;
  await f.settle();
  assert.deepEqual(uploadedValues(f.writes), []);
  assert.equal(f.runtime.canRun(BOT), false);
});

test('a value upload still syncing finishes its pass after a concurrent refresh settles', async t => {
  const { closeDatabase } = await openProfileDatabase({ cloudSync: true });
  const core = productionHostCore();
  const valuesGate = held();
  const f = startRuntime(t, closeDatabase, [], {}, { valuesGate, cloudEntry: true, core });
  for (let tick = 0; tick < 30 && f.valueReads() === 0; tick += 1) await f.advance(1_000);
  assert.ok(f.valueReads() > 0, 'the value uploader is reading local values');
  const syncRead = held();
  core.holdSyncRead(syncRead);
  const pending = f.runtime.refresh(0);
  valuesGate.release();
  await f.turn(100);
  assert.deepEqual(uploadedValues(f.writes), []);
  syncRead.release();
  await pending;
  await f.turn(200);
  assert.ok(uploadedValues(f.writes).length > 0, 'the upload completes once sync is confirmed on');
  assert.equal(f.runtime.canRun(BOT), true);
});

test('a late refresh joining after localCloudSyncSettled still disables the cloud copy immediately', async t => {
  const { closeDatabase, switchCloudSync } = await openProfileDatabase({ cloudSync: true });
  const core = productionHostCore();
  const f = startRuntime(t, closeDatabase, [], {}, { cloudEntry: true, core });
  await f.advance(1_000);
  assert.equal(f.actor.disabled, false);
  const profilesGate = held();
  f.holdNextProfilesRead(profilesGate);
  const beforeProfiles = f.profileReads();
  const first = f.runtime.refresh(0);
  for (let n = 0; n < 200 && f.profileReads() === beforeProfiles; n += 1) await f.turn(1);
  assert.equal(f.profileReads(), beforeProfiles + 1, 'the first refresh has moved past localCloudSyncSettled into readProfiles');
  switchCloudSync({ cloudSync: false });
  const second = f.runtime.refresh(0);
  await f.turn(50);
  profilesGate.release();
  await first;
  await second;
  assert.equal(f.actor.disabled, true, 'the cloud copy is disabled without waiting for the next scheduled refresh');
  assert.equal(f.runtime.canRun(BOT), false);
});

test('flushHere avatar upload waits for an in-flight local switch read and uploads nothing when turned off', async t => {
  const { closeDatabase, switchCloudSync, setAvatar } = await openProfileDatabase({ cloudSync: true });
  setAvatar('cindy-media://local-avatar');
  const core = productionHostCore();
  const avatarReadGate = held();
  let avatarReads = 0;
  let avatarUploads = 0;
  const f = startRuntime(t, closeDatabase, [], {}, {
    refuseSwitchOff: true,
    cloudEntry: true,
    coordination: true,
    core,
    syncProfile: async (actor, api, assertCurrent, settle) => {
      const saved = await readCompanionActorProfile(actor.externalId);
      await settle?.();
      assertCurrent();
      await publishCompanionActorProfile({
        actor,
        ...saved,
        api,
        assertCurrent,
        ...(settle ? { settle } : {}),
        async readAvatar() {
          avatarReads += 1;
          await avatarReadGate.gate;
          return { buffer: Buffer.from([137, 80, 78, 71]), mimeType: 'image/png' };
        },
        async uploadAvatar() {
          await settle?.();
          assertCurrent();
          avatarUploads += 1;
          return 'https://cdn.invalid/avatar.png';
        },
      });
    },
  });
  await f.advance(3_000);
  const control = f.runtime.control(() => {});
  assert.ok(control, 'coordination control is ready');
  const flushing = control.flushHere(BOT);
  for (let n = 0; n < 200 && avatarReads === 0; n += 1) await f.turn(1);
  assert.equal(avatarReads, 1, 'syncProfile is suspended inside readAvatar');
  const syncRead = held();
  switchCloudSync({ cloudSync: false });
  f.refuseNextActorLookup();
  core.holdSyncRead(syncRead);
  const pending = f.runtime.refresh(0);
  avatarReadGate.release();
  await f.turn(200);
  assert.equal(avatarUploads, 0, 'uploadAvatar is not called while local sync read is still settling');
  assert.deepEqual(f.writes.filter(write => write.route === `/actors/${ACTOR}/profile`), []);
  syncRead.release();
  await pending;
  const result = await flushing;
  assert.equal(result.ok, false);
  assert.equal(avatarUploads, 0, 'uploadAvatar is never called after sync is confirmed off');
  assert.deepEqual(f.writes.filter(write => write.route === `/actors/${ACTOR}/profile`), []);
  assert.equal(f.runtime.canRun(BOT), false);
});

test('flushHere avatar upload completes normally after a concurrent refresh confirms sync stays on', async t => {
  const { closeDatabase, setAvatar } = await openProfileDatabase({ cloudSync: true });
  setAvatar('cindy-media://local-avatar');
  const core = productionHostCore();
  const avatarReadGate = held();
  let avatarReads = 0;
  let avatarUploads = 0;
  const f = startRuntime(t, closeDatabase, [], {}, {
    cloudEntry: true,
    coordination: true,
    core,
    syncProfile: async (actor, api, assertCurrent, settle) => {
      const saved = await readCompanionActorProfile(actor.externalId);
      await settle?.();
      assertCurrent();
      await publishCompanionActorProfile({
        actor,
        ...saved,
        api,
        assertCurrent,
        ...(settle ? { settle } : {}),
        async readAvatar() {
          avatarReads += 1;
          await avatarReadGate.gate;
          return { buffer: Buffer.from([137, 80, 78, 71]), mimeType: 'image/png' };
        },
        async uploadAvatar() {
          await settle?.();
          assertCurrent();
          avatarUploads += 1;
          return 'https://cdn.invalid/avatar.png';
        },
      });
    },
  });
  await f.advance(3_000);
  const control = f.runtime.control(() => {});
  assert.ok(control);
  const flushing = control.flushHere(BOT);
  for (let n = 0; n < 200 && avatarReads === 0; n += 1) await f.turn(1);
  assert.equal(avatarReads, 1);
  const syncRead = held();
  core.holdSyncRead(syncRead);
  const pending = f.runtime.refresh(0);
  avatarReadGate.release();
  await f.turn(100);
  assert.equal(avatarUploads, 0, 'uploadAvatar waits until concurrent local sync read settles');
  syncRead.release();
  await pending;
  const result = await flushing;
  assert.equal(result.ok, true);
  assert.equal(avatarUploads, 1);
  assert.equal(f.writes.filter(write => write.route === `/actors/${ACTOR}/profile`).length, 1);
});

function queuedExecution(id = 'exec-1') {
  return {
    id,
    epoch: 1,
    conversation_id: ROOM,
    bot_id: ACTOR,
    requester_id: 'human',
    source_message_id: `msg-${id}`,
    status: 'queued',
    created_at: new Date(RESUMED_AT).toISOString(),
  };
}

test('work claim held in verifyLocalHome waits for in-flight local switch read and claims nothing when turned off', async t => {
  const { closeDatabase, switchCloudSync } = await openProfileDatabase({ cloudSync: true });
  const core = productionHostCore();
  const executions = [];
  const f = startRuntime(t, closeDatabase, [], {}, {
    refuseSwitchOff: true,
    cloudEntry: true,
    directRoomClaim: true,
    executions,
    core,
  });
  await f.advance(3_000);
  await f.connectWorkChannel();
  executions.push(queuedExecution('exec-off'));
  f.advanceClock(10_000);
  const verifyGate = held();
  const lookupsBefore = f.actorLookups();
  f.holdNextActorLookup(verifyGate);
  f.notifyWorkAvailable();
  for (let n = 0; n < 200 && f.actorLookups() === lookupsBefore; n += 1) await f.turn(1);
  assert.equal(f.actorLookups(), lookupsBefore + 1, 'verifyLocalHome is suspended inside GET /actors');
  const syncRead = held();
  switchCloudSync({ cloudSync: false });
  f.refuseNextActorLookup();
  core.holdSyncRead(syncRead);
  const pending = f.runtime.refresh(0);
  verifyGate.release();
  await f.turn(200);
  assert.deepEqual(f.writes.filter(write => write.route === '/executions/claim'), [], 'no claim is sent while local sync read is settling');
  assert.equal(f.runtime.canRun(BOT), false, 'canRun fails closed while local sync read is settling');
  syncRead.release();
  await pending;
  await f.settle();
  assert.deepEqual(f.writes.filter(write => write.route === '/executions/claim'), [], 'no claim is sent after sync is confirmed off');
  assert.equal(f.claimedDeliveries.length, 0);
  assert.equal(f.runtime.canRun(BOT), false);
});

test('work claim succeeds after concurrent refresh confirms sync stays on and captured home fails closed while settling', async t => {
  const { closeDatabase } = await openProfileDatabase({ cloudSync: true });
  const core = productionHostCore();
  const executions = [];
  const f = startRuntime(t, closeDatabase, [], {}, {
    cloudEntry: true,
    directRoomClaim: true,
    executions,
    core,
  });
  await f.advance(3_000);
  await f.connectWorkChannel();
  const captured = await f.runtime.captureHome(BOT);
  assert.ok(captured, 'home is captured while sync is on');
  const syncGate = held();
  core.holdSyncRead(syncGate);
  const holdRefresh = f.runtime.refresh(0);
  assert.equal(f.runtime.canRun(BOT), false, 'canRun fails closed during in-flight local sync read');
  assert.throws(() => captured.assertCurrent(), /Companion home changed before delivery/, 'captured home assertCurrent fails closed while settling');
  syncGate.release();
  await holdRefresh;
  assert.equal(f.runtime.canRun(BOT), true);

  executions.push(queuedExecution('exec-on'));
  f.advanceClock(10_000);
  const verifyGate = held();
  const lookupsBefore = f.actorLookups();
  f.holdNextActorLookup(verifyGate);
  f.notifyWorkAvailable();
  for (let n = 0; n < 200 && f.actorLookups() === lookupsBefore; n += 1) await f.turn(1);
  assert.equal(f.actorLookups(), lookupsBefore + 1, 'verifyLocalHome is suspended inside GET /actors');
  const syncRead = held();
  core.holdSyncRead(syncRead);
  const pending = f.runtime.refresh(0);
  verifyGate.release();
  await f.turn(100);
  assert.deepEqual(f.writes.filter(write => write.route === '/executions/claim'), [], 'claim waits while concurrent local sync read is in flight');
  syncRead.release();
  await pending;
  await f.turn(200);
  assert.equal(f.writes.filter(write => write.route === '/executions/claim').length, 1, 'claim succeeds once sync is confirmed on');
  assert.equal(f.claimedDeliveries.length, 1);
  assert.equal(f.runtime.canRun(BOT), true);
});

test('createCompanionValuesReader emits companion.session-clear.v1 from the canonical session cleared_at column', async t => {
  const { closeDatabase, setClearedAt, linkCanonicalSession, switchCloudSync } = await openProfileDatabase({ cloudSync: true });
  t.after(closeDatabase);
  linkCanonicalSession();
  const readValues = createCompanionValuesReader({
    listMcpServers: async () => [],
    readModelChain: async () => null,
    projectIo: {
      projectDir: async () => null,
      readProjectFile: async () => null,
      listProjectRules: async () => [],
    },
  });

  const before = await readValues(BOT, ACTOR, () => {});
  assert.equal(before.some(row => row.key === COMPANION_SESSION_CLEAR_KEY), false);

  setClearedAt(1_700_000_999_000);
  const after = await readValues(BOT, ACTOR, () => {});
  assert.deepEqual(
    after.find(row => row.key === COMPANION_SESSION_CLEAR_KEY),
    { key: COMPANION_SESSION_CLEAR_KEY, value: { clearedAtMs: 1_700_000_999_000 } },
  );

  switchCloudSync({ cloudSync: false });
  const off = await readValues(BOT, ACTOR, () => {});
  assert.equal(off.some(row => row.key === COMPANION_SESSION_CLEAR_KEY), false);
  switchCloudSync({ cloudSync: true, cloudSyncSince: 1_700_001_000_000 });
  const resumed = await readValues(BOT, ACTOR, () => {});
  assert.equal(resumed.some(row => row.key === COMPANION_SESSION_CLEAR_KEY), false);
  setClearedAt(1_700_001_000_000);
  const fresh = await readValues(BOT, ACTOR, () => {});
  assert.deepEqual(fresh.find(row => row.key === COMPANION_SESSION_CLEAR_KEY)?.value, { clearedAtMs: 1_700_001_000_000 });
});
