import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { createCompanionHomeRegistry } from '../../../desktop/src/main/companion-cloud/homes.ts';
import { createCompanionCloudHostCore } from '../../../desktop/src/main/companion-cloud/hostCore.ts';
import { createCompanionCloudState } from '../../../desktop/src/main/companion-cloud/state.ts';
import { readCompanionCloudSync } from '../../../desktop/src/shared/companionCloudSync.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostCompanionProfileWriter } from './companion-local.ts';
import { startHostCompanionRuntime } from './companion-runtime.ts';

const BOT = 'sync-bot';
const ACTOR = 'sync-bot-actor';
const SESSION = 'sync-bot-session';
const ROOM = '5f1c0d2e-7a3b-4c8d-9e0f-a1b2c3d4e5f6';
const SELF = 'host-device';
const START = 1_700_000_000_000;
const OTHER = 'other-bot';

function held() {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  return { gate, release: () => release() };
}

async function openProfileDatabase(t, cloudSync, otherSync = { cloudSync: false }) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-set-sync-'));
  const owner = 'set-sync-owner';
  configureAppDataDir(home);
  configureHostOwner({ userDataDir: home, ownerId: owner });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: home, ownerId: owner, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
  setCurrentDbClient(client, owner);
  t.after(async () => {
    clearCurrentDbClient(client);
    await client.dispose();
    rmSync(home, { recursive: true, force: true });
  });
  for (const [id, sync] of [[BOT, cloudSync], [OTHER, otherSync]]) {
    opened.db.prepare('INSERT INTO bot_profiles (id, display_name, current_version, created_at, updated_at) VALUES (?, ?, 1, 1, 1)')
      .run(id, id);
    opened.db.prepare('INSERT INTO bot_profile_versions (id, bot_id, version, capabilities_json, created_at) VALUES (?, ?, 1, ?, 1)')
      .run(`${id}:1`, id, JSON.stringify(sync));
  }
  opened.db.prepare('INSERT INTO sessions (id, created_at, updated_at) VALUES (?, 1, 1)').run(SESSION);
  const stored = (id = BOT) => {
    const row = opened.db.prepare(`SELECT v.capabilities_json AS config FROM bot_profiles p
      JOIN bot_profile_versions v ON v.bot_id = p.id AND v.version = p.current_version WHERE p.id = ?`).get(id);
    return readCompanionCloudSync(JSON.parse(row.config ?? '{}'));
  };
  const say = (id, createdAt) => opened.db.prepare('INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, id, SESSION, 'user', JSON.stringify(`Message ${id}`), createdAt);
  let unreadable = false;
  const writer = createHostCompanionProfileWriter({
    captureOwner: () => ({ client, userDataDir: home, assertCurrent() {} }),
    profileDir: path.join(home, 'profiles'), readEffectiveBotModelChain: async () => [], validateTaskModel: async () => {},
    closeSession: async () => {}, onChanged() {}, onProjectAliasesChanged() {}, log: { warn() {}, info() {} },
  });
  const commits = [];
  let writeGate;
  let writesWaiting = 0;
  let afterCommit;
  let resultGate;
  const unused = () => assert.fail('The set-sync fixture uses cloud sync, rows and profile updates only');
  const core = createCompanionCloudHostCore(new Proxy({
    repairStateOnRead: false, onProfileChanged() {}, flushAssistantSamplingMetadata: async () => true,
    getAssistantSamplingRuntimeId: () => null,
    async updateProfile(...args) {
      const gate = writeGate;
      writeGate = undefined;
      writesWaiting += gate ? 1 : 0;
      if (gate) await gate.gate;
      const result = await writer.updateBotProfile(...args);
      commits.push(args[3].cloudSync.enabled);
      afterCommit?.(args[0].id);
      return result;
    },
  }, { get: (target, key) => key in target ? target[key] : unused }));
  let readGate;
  const readCloudSync = async () => {
    const hold = readGate;
    readGate = undefined;
    if (hold) await hold.gate;
    if (unreadable) throw new Error('SQLITE_IOERR');
    const settings = await core.readCloudSync();
    const gate = resultGate;
    resultGate = undefined;
    if (gate) await gate.gate;
    return settings;
  };
  return { stored, say, commits, core: { ...core, readCloudSync },
    holdWrite: gate => { writeGate = gate; }, writesWaiting: () => writesWaiting, onCommit: run => { afterCommit = run; },
    holdRead: gate => { readGate = gate; }, holdReadResult: gate => { resultGate = gate; }, setUnreadable: value => { unreadable = value; } };
}

function startRuntime(t, db, cloudActor = {}, otherActor = {}) {
  const actor = { id: ACTOR, kind: 'bot', externalId: BOT, name: 'Sync companion', homeDeviceId: SELF, disabled: false, ...cloudActor };
  const other = { id: 'other-bot-actor', kind: 'bot', externalId: OTHER, name: 'Other companion', homeDeviceId: 'desktop-device', disabled: true, ...otherActor };
  const writes = [];
  const server = { patch: 'ok', values: [], conflict: false, homeChecks: 0 };
  let live = true;
  let mirrorGate;
  let mirrorReads = 0;
  const mirrorRead = async read => {
    mirrorReads += 1;
    const gate = mirrorGate;
    mirrorGate = undefined;
    if (gate) await gate.gate;
    return read();
  };
  const request = async (route, _signal, method = 'GET', body) => {
    if (method !== 'GET') writes.push({ route, method, body });
    if (route === '/me') return { actor: { id: 'human' }, deviceId: SELF, capabilities: { companionHome: true } };
    if (route === '/actors' && method === 'GET') {
      server.homeChecks += 1;
      return [{ ...actor, ...(server.conflict ? { homeDeviceId: 'desktop-device' } : {}) }, { ...other }];
    }
    if (route === '/conversations' && method === 'POST') return { id: ROOM };
    if (route === `/conversations/${ROOM}/import`) return body.messages.map(item => ({ sourceId: item.sourceId, id: item.sourceId }));
    if (route === '/preferences' && method === 'GET') return server.values;
    if (route === '/preferences' && server.conflict) throw Object.assign(new Error('REVISION_CONFLICT'), { status: 409, details: { revision: 1 } });
    if (route === `/actors/${other.id}` && method === 'PATCH') return Object.assign(other, { disabled: body.disabled });
    if (route === `/actors/${ACTOR}` && method === 'PATCH') {
      if (server.patch === 'unavailable') throw Object.assign(new Error('SERVICE_UNAVAILABLE'), { status: 503 });
      if (server.patch === 'moved') {
        throw Object.assign(new Error('HOME_DEVICE_CONFLICT'), { status: 409, details: { homeDeviceId: 'desktop-device' } });
      }
      Object.assign(actor, body.disabled === undefined ? {} : { disabled: body.disabled });
      return { ...actor };
    }
    if (method === 'POST') return { revision: 2 };
    return [];
  };
  const runtime = startHostCompanionRuntime({
    entry: {
      async readRegistry() {
        const live = [actor, other].flatMap(item => item.disabled ? [] : [[item.externalId, item], [item.id, item]]);
        return { enabled: true, humanActorId: 'human', directRoomClaim: false, companionStore: false,
          actors: new Map(live), registeredActors: [{ ...actor }, { ...other }], assertCurrent() {}, ageMs: () => 0, isFresh: () => true };
      },
      invalidate() {}, setIdentityBlocked() {},
    },
    endpoint: 'https://chat.invalid', selfDeviceId: SELF, token: () => 'fixture-token',
    refreshToken: async () => {}, request, current: () => live,
    readProfiles: async () => [{ id: BOT, status: 'active', canonicalSessionId: SESSION }, { id: OTHER, status: 'active' }],
    changed() {}, accountPreferenceChanged() {}, peerInboxChanged() {}, accountChangesResumed() {},
    deliverClaimed: async () => assert.fail('No work is delivered in this fixture'),
    syncProfile: async () => {},
    host: {
      homes: createCompanionHomeRegistry(),
      openState: () => createCompanionCloudState({ filePath: '<fixture>', io: { read: () => null, write() {} } }),
      readCloudSync: db.core.readCloudSync, writeCloudSync: db.core.writeCloudSync,
      readValues: async () => [{ key: 'companion.profile.v1', value: { name: 'Sync companion', soul: 'Private memory' } }],
      canonicalSession: async botId => botId === BOT ? SESSION : null,
      latestRows: (...args) => mirrorRead(() => db.core.latestRows(...args)),
      rowsAfter: (...args) => mirrorRead(() => db.core.rowsAfter(...args)),
    },
    media: () => ({}), readDelivery: async () => false, log: { warn() {}, info() {} },
    openSocket: async () => { throw new Error('offline'); },
  });
  t.after(() => runtime.dispose());
  const turn = async (rounds = 60) => { for (let n = 0; n < rounds; n += 1) await flush(); };
  const settle = async () => {
    for (let round = 0; round < 4; round += 1) { await turn(); t.mock.timers.tick(61_000); }
    await turn();
  };
  const mirrorRunning = async () => {
    const reads = mirrorReads;
    runtime.onMessage(SESSION);
    for (let tick = 0; tick < 20 && mirrorReads === reads; tick += 1) { await turn(); t.mock.timers.tick(1_000); }
    await turn();
    assert.equal(mirrorReads, reads + 1, 'the mirror is reading the conversation');
  };
  const ipc = new AbortController();
  const setSync = (enabled, options, botId = BOT, request = ipc) => runtime.runCloudAction(() => {
    if (request.signal.aborted) throw new Error('IPC_ABORTED');
  }, request.signal, () => {}, active => active.setCloudSync(botId, enabled, options));
  const imported = () => writes.filter(write => write.route === `/conversations/${ROOM}/import`)
    .flatMap(write => write.body.messages.map(message => message.sourceId.split(':').at(-1)));
  const patches = () => writes.filter(write => write.method === 'PATCH').map(write => write.body);
  return { runtime, actor, server, writes, ipc, setSync, settle, turn, imported, patches, mirrorRunning,
    holdMirror: gate => { mirrorGate = gate; }, mirrorReads: () => mirrorReads, switchAccount: () => { live = false; } };
}

async function syncing(t, cloudSync = {}, cloudActor = {}, otherSync, otherActor, apis = ['setTimeout', 'setInterval', 'Date']) {
  t.mock.timers.enable({ apis, now: START });
  const db = await openProfileDatabase(t, cloudSync, otherSync);
  db.say('before', START - 1_000);
  const f = startRuntime(t, db, cloudActor, otherActor);
  await f.settle();
  return { ...db, ...f };
}

test('switching sync off is saved to the profile database and still holds after Host restarts', async t => {
  const f = await syncing(t);
  assert.deepEqual(f.imported(), ['before']);
  assert.deepEqual(await f.setSync(false), { ok: true });
  assert.equal(f.stored().off, true);
  assert.equal(f.runtime.canRun(BOT), false);
  assert.equal(f.actor.disabled, true);
  assert.deepEqual(f.patches(), [{ disabled: true, expectedHomeDeviceId: SELF }]);
  const snapshot = await f.runtime.readCloudState();
  assert.equal(snapshot.actors.some(actor => actor.externalId === BOT), false);
  assert.ok(snapshot.localOnly?.some(entry => entry.botId === BOT));
  f.say('private-after-off', Date.now() + 1);
  await f.settle();
  f.runtime.dispose();
  const restarted = startRuntime(t, f, f.actor);
  f.say('private-after-restart', Date.now() + 1);
  await restarted.settle();
  assert.ok((await restarted.runtime.readCloudState()).localOnly?.some(entry => entry.botId === BOT));
  assert.deepEqual([...f.imported(), ...restarted.imported()], ['before']);
  assert.equal(restarted.runtime.canRun(BOT), false);
});

test('switching sync back on records when it resumed and mirrors only what was said afterwards', async t => {
  const f = await syncing(t, { cloudSync: false }, { disabled: true });
  f.say('private-while-off', Date.now() - 1);
  assert.deepEqual(await f.setSync(true), { ok: true });
  const since = f.stored().since;
  assert.equal(f.stored().off, false);
  assert.equal(typeof since, 'number');
  assert.equal(f.actor.disabled, false);
  assert.equal((await f.runtime.readCloudState()).localOnly?.some(entry => entry.botId === BOT) ?? false, false);
  assert.equal(f.runtime.canRun(BOT), true, 'the cloud directory is fresh again when the action returns');
  f.say('shared-after-on', since + 1);
  await f.settle();
  assert.deepEqual(f.imported(), ['shared-after-on']);
});

test('switching one companion back on leaves another companion kept local-only on this computer off', async t => {
  const f = await syncing(t, { cloudSync: false }, { disabled: true });
  await f.settle();
  assert.equal(f.stored(OTHER).off, true);
  assert.deepEqual(await f.setSync(true), { ok: true });
  await f.settle();
  assert.deepEqual(f.commits, [true]);
  assert.equal(f.stored(OTHER).off, true);
});

test('a cloud conflict after switching one companion on cannot turn another local-only companion back on', async t => {
  const f = await syncing(t, { cloudSync: false }, { disabled: true }, undefined, undefined, ['Date']);
  f.server.conflict = true;
  assert.deepEqual(await f.setSync(true), { ok: true });
  for (let wait = 0; wait < 50 && f.server.homeChecks === 0; wait += 1) await f.turn();
  assert.ok(f.server.homeChecks > 0, 'the value upload conflict made Host check where the companion lives');
  f.server.conflict = false;
  await f.turn(600);
  assert.deepEqual(f.commits, [true]);
  assert.equal(f.stored(OTHER).off, true);
});

test('another companion switching off during the recovery read does not let a cancelled switch-off upload', async t => {
  const f = await syncing(t, {}, {}, {}, { homeDeviceId: SELF, disabled: false });
  const otherWrite = held();
  f.holdWrite(otherWrite);
  const otherOff = f.setSync(false, undefined, OTHER, new AbortController());
  for (let tick = 0; tick < 20 && f.writesWaiting() === 0; tick += 1) await f.turn();
  assert.equal(f.writesWaiting(), 1, 'the other companion is saving its switch');
  const recovery = held();
  f.holdReadResult(recovery);
  const cancel = new AbortController();
  f.onCommit(botId => { if (botId === BOT) cancel.abort(); });
  assert.equal((await f.setSync(false, undefined, BOT, cancel)).ok, false);
  assert.equal(f.stored().off, true);
  otherWrite.release();
  assert.deepEqual(await otherOff, { ok: true });
  recovery.release();
  await f.turn();
  assert.equal(f.runtime.canRun(BOT), false);
  f.say('private-after-cancel', Date.now() + 1);
  f.runtime.onMessage(SESSION);
  await f.settle();
  assert.equal(f.runtime.canRun(BOT), false);
  assert.equal(f.imported().includes('private-after-cancel'), false);
});

test('clearing the cloud copy removes its stored values but keeps the install record', async t => {
  const f = await syncing(t);
  f.server.values = [{ key: 'companion.install.v1', value: { id: 'install' }, revision: 1 },
    { key: 'companion.profile.v1', value: { soul: 'Private memory' }, revision: 1 }];
  assert.deepEqual(await f.setSync(false, { clearCloud: true }), { ok: true });
  const cleared = f.writes.filter(write => write.route === '/preferences' && write.body?.value === null).map(write => write.body.key);
  assert.deepEqual(cleared, ['companion.profile.v1']);
  assert.equal(f.actor.disabled, true);
});

test('a cloud outage while switching off keeps the choice and retries in the background until disabled', async t => {
  const f = await syncing(t);
  f.server.patch = 'unavailable';
  assert.deepEqual(await f.setSync(false), { ok: true });
  assert.equal(f.stored().off, true);
  assert.equal(f.actor.disabled, false);
  f.server.patch = 'ok';
  f.say('private-during-outage', Date.now() + 1);
  await f.settle();
  assert.equal(f.actor.disabled, true);
  assert.deepEqual(f.imported(), ['before']);
});

test('a companion moved to another device restores sync in the database and reports the conflict', async t => {
  const f = await syncing(t);
  f.server.patch = 'moved';
  const result = await f.setSync(false);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'HOME_CONFLICT');
  assert.equal(f.stored().off, false);
  assert.deepEqual(f.commits, [false, true]);
});

test('switching sync on while the local switch cannot be read is refused without writing anything', async t => {
  const f = await syncing(t, { cloudSync: false }, { disabled: true });
  const read = held();
  f.holdRead(read);
  f.setUnreadable(true);
  const refresh = f.runtime.refresh(0);
  await f.turn();
  const on = f.setSync(true);
  await f.turn();
  assert.deepEqual(f.commits, [], 'switching on waits for the local switch read in flight');
  read.release();
  assert.deepEqual(await on, { ok: false, code: 'BUSY' });
  await refresh;
  assert.deepEqual(f.commits, []);
  assert.deepEqual(f.patches(), []);
  f.setUnreadable(false);
  assert.equal(f.stored().off, true);
});

test('an older local switch read that lands after switching off does not turn sync back on', async t => {
  const f = await syncing(t);
  const write = held();
  const staleRead = held();
  f.holdWrite(write);
  const off = f.setSync(false);
  await f.turn();
  f.holdReadResult(staleRead);
  const refresh = f.runtime.refresh(0);
  await f.turn();
  write.release();
  assert.deepEqual(await off, { ok: true });
  staleRead.release();
  await refresh;
  f.say('private-after-off', Date.now() + 1);
  await f.settle();
  assert.equal(f.runtime.canRun(BOT), false);
  assert.deepEqual(f.imported(), ['before']);
});

test('a running mirror finishes before sync is switched off and nothing is sent afterwards', async t => {
  const f = await syncing(t);
  const mirror = held();
  f.holdMirror(mirror);
  f.say('shared-before-off', Date.now() - 1);
  await f.mirrorRunning();
  const off = f.setSync(false);
  await f.turn();
  assert.deepEqual(f.commits, [], 'switching off waits for the running mirror');
  assert.deepEqual(await Promise.race([f.setSync(true), off.then(() => 'off finished first')]), { ok: false, code: 'BUSY' });
  f.say('private-after-off', Date.now() + 1);
  mirror.release();
  assert.deepEqual(await off, { ok: true });
  await f.settle();
  assert.equal(f.imported().includes('private-after-off'), false);
});

test('a request cancelled after the database saved local-only stops all uploads', async t => {
  const f = await syncing(t);
  const valueUploads = () => f.writes.filter(write => write.route === '/preferences' && write.method === 'POST').length;
  const uploadedBefore = valueUploads();
  f.onCommit(() => f.ipc.abort());
  const result = await f.setSync(false);
  assert.equal(result.ok, false);
  assert.equal(f.stored().off, true);
  f.say('private-after-cancel', Date.now() + 1);
  f.runtime.onMessage(SESSION);
  await f.turn();
  assert.equal(f.runtime.canRun(BOT), false);
  await f.settle();
  assert.deepEqual(f.imported(), ['before']);
  assert.equal(valueUploads(), uploadedBefore);
});

test('a request cancelled before the database write leaves the switch on and the cloud copy untouched', async t => {
  const f = await syncing(t);
  const write = held();
  f.holdWrite(write);
  const off = f.setSync(false);
  await f.turn();
  f.ipc.abort();
  write.release();
  assert.equal((await off).ok, false);
  assert.deepEqual(f.commits, []);
  assert.equal(f.stored().off, false);
  assert.deepEqual(f.patches(), []);
});

test('switching account while sync is being switched off writes and disables nothing', async t => {
  const f = await syncing(t);
  const mirror = held();
  f.holdMirror(mirror);
  await f.mirrorRunning();
  const off = f.setSync(false);
  await f.turn();
  f.switchAccount();
  mirror.release();
  assert.equal((await off).ok, false);
  await f.settle();
  assert.deepEqual(f.commits, []);
  assert.equal(f.stored().off, false);
  assert.deepEqual(f.patches(), []);
});

test('switching account while the cloud copy is still being disabled in the background sends nothing more', async t => {
  const f = await syncing(t);
  f.server.patch = 'unavailable';
  assert.deepEqual(await f.setSync(false), { ok: true });
  const attempted = f.patches().length;
  f.server.patch = 'ok';
  f.switchAccount();
  await f.settle();
  assert.equal(f.patches().length, attempted);
  assert.equal(f.actor.disabled, false);
  assert.deepEqual(f.commits, [false]);
  assert.equal(f.stored().off, true);
});
