import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { createCompanionHomeRegistry } from '../../../desktop/src/main/companion-cloud/homes.ts';
import { createCompanionCloudHostCore } from '../../../desktop/src/main/companion-cloud/hostCore.ts';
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
  return { closeDatabase, switchCloudSync, breakProfileVersions, addMessage };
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
  let syncGate;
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
      const gate = syncGate;
      syncGate = undefined;
      if (gate) await gate.gate;
      const settings = await core.readCloudSync();
      const stale = staleSyncGate;
      staleSyncGate = undefined;
      if (stale) await stale.gate;
      return settings;
    },
    holdFlush: gate => { flushGate = gate; }, holdSyncRead: gate => { syncGate = gate; },
    holdSyncResult: gate => { staleSyncGate = gate; }, flushes: () => flushes,
  };
}

function rowAt(id, role, createdAt, text) {
  return { id, clientId: id, role, content: JSON.stringify(text), agentMeta: null, createdAt };
}

function startRuntime(t, closeDatabase, rows, cloudActor = {},
  { refuseSwitchOff = false, roomGate, latestGate, sessionGate, uploadMedia, cloudEntry = false, core } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const actor = { id: ACTOR, kind: 'bot', externalId: BOT, name: 'Local companion', homeDeviceId: SELF, disabled: false, ...cloudActor };
  const writes = [];
  const profileSyncs = [];
  const syncSwitches = [];
  let latestReads = 0;
  let sessionReads = 0;
  let refuseRooms = false;
  let refuseActorLookups = 0;
  let actorLookupGate;
  let actorLookups = 0;
  let clock = 0;
  const request = async (route, _signal, method = 'GET', body) => {
    if (method !== 'GET') writes.push({ route, method, body });
    if (route === '/me') return { actor: { id: 'human' }, deviceId: SELF, capabilities: { companionHome: true } };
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
        const startedAt = Date.now();
        const live = actor.disabled ? [] : [[BOT, actor], [ACTOR, actor]];
        return { enabled: true, humanActorId: 'human', directRoomClaim: false, companionStore: false,
          actors: new Map(live), registeredActors: [{ ...actor }],
          assertCurrent() {}, ageMs: () => Date.now() - startedAt, isFresh: () => true };
      },
      invalidate() {},
      setIdentityBlocked() {},
    },
    endpoint: 'https://chat.invalid', selfDeviceId: SELF, token: () => 'fixture-token',
    refreshToken: async () => {}, request, current: () => true,
    readProfiles: async () => [{ id: BOT, status: 'active', canonicalSessionId: SESSION }],
    changed() {}, accountPreferenceChanged() {}, accountChangesResumed() {},
    deliverClaimed: async () => assert.fail('No work is delivered in this fixture'),
    syncProfile: async () => { profileSyncs.push(BOT); },
    host: {
      homes: createCompanionHomeRegistry(),
      openState: () => createCompanionCloudState({ filePath: '<fixture>', io: { read: () => null, write() {} } }),
      readCloudSync: core?.readCloudSync ?? readRealCloudSync(),
      writeCloudSync: async (botId, enabled) => { syncSwitches.push({ botId, enabled }); },
      readValues: async () => [{ key: 'companion.profile.v1', value: { name: 'Local companion', soul: 'Private memory' } }],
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
    },
    media: () => (uploadMedia ? { upload: uploadMedia } : {}), readDelivery: async () => false,
    log: { warn() {} },
    async openSocket() {
      const ws = new EventEmitter();
      Object.assign(ws, { OPEN: 1, readyState: 1, send() {}, ping() {}, terminate() { ws.readyState = 0; } });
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
  return { runtime, writes, profileSyncs, syncSwitches, actor, settle, advance, turn,
    latestReads: () => latestReads, sessionReads: () => sessionReads, refuseRooms: () => { refuseRooms = true; },
    refuseNextActorLookup: () => { refuseActorLookups += 1; },
    holdNextActorLookup: gate => { actorLookupGate = gate; }, actorLookups: () => actorLookups,
    outliveCloudDirectory: () => { clock += 61_000; } };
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
