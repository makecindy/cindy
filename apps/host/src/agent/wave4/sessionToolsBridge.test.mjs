import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { MakerMemoryManager, buildBotMemoryScopeKey } from '@cindy/maker-core';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { configureUserDataDir } from '../../../../desktop/src/main/userDataPath.ts';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import * as schema from '../../../../desktop/src/main/localDb/schema.ts';
import { botProfileMemoryDir } from '../../../../desktop/src/main/maker-ipc/botProfileFolder.ts';
import { admitHostProfile } from '../handover-admission.ts';
import { resolveHostRegion } from '../../profile-path.mjs';
import { createHostMemoryManager } from '../memory.ts';
import { createAsyncJsonSettings } from '../async-json-settings.ts';
import { applyNewMakerWorktreeBranchPreference, getNewMakerWorktreeBranchPreference } from '../worktree-branch-preferences.ts';
import { createWave4SessionToolsBridge } from './sessionToolsBridge.ts';

async function fixture(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'owner-bridge-')));
  const profile = path.join(dir, 'CindyHost', resolveHostRegion());
  const source = path.join(dir, 'source');
  await fs.mkdir(profile, { recursive: true });
  await fs.mkdir(source);
  const savedAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = dir;
  const state = { held: false, generation: 0, afterCommit() {} };
  const occupancy = await admitHostProfile(profile, path.join(dir, 'migrations'), {
    target: profile, importSource: source, assertCurrent() {},
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'test-owner', true);
  await fs.mkdir(ownerScopedUserDataPath(), { recursive: true });
  const db = new Database(ownerScopedUserDataPath('test.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'test-owner');
  const manager = createHostMemoryManager({ userDataDir: profile, ownerId: 'test-owner' });
  t.after(async () => {
    manager.dispose();
    clearCurrentDbClient(client);
    db.close();
    occupancy.release();
    if (savedAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = savedAppData;
    await fs.rm(dir, { recursive: true, force: true });
  });
  const roles = new Map([['one', 'main'], ['two', 'secondary']]);
  const owner = getActiveDataOwnerPushStamp();
  const call = id => ({ caller: 'local', callerDocument: id, owner, signal: new AbortController().signal,
    assertCallerAuthorized() { if (!roles.has(id)) throw Error('retired document'); } });
  const pref = ownerScopedUserDataPath('worker-pref.json');
  const prefs = createAsyncJsonSettings({ filePath: () => pref, defaults: () => null, normalize: x => x, label: 'permission', log: console });
  const pushes = [];
  const link = { getSelfDeviceId: () => 'local-computer',
    captureRemoteAgentAccess: peer => () => assert.equal(peer, 'peer'),
    captureOrcaCatalogAuthority: () => peer => () => peer === 'peer' };
  db.exec('CREATE TABLE busy (id TEXT PRIMARY KEY)');
  const protection = { client, inputQueue: { hasPendingQueuedWork: id => !!db.prepare('SELECT 1 FROM busy WHERE id=?').get(id) },
    interactionBroker: { hasPending: () => false }, fileConfirmation: { pendingSnapshots: () => [] },
    pluginConfirmation: null, assertCurrent: () => occupancy.admission.assertCurrent() };
  const ports = { profile, lease: () => occupancy.admission, holdGeneration: () => state.generation,
    assertWritable: () => occupancy.admission.assertCurrent(), makerMemory: () => manager,
    documentRole: id => roles.get(id) ?? null, deviceLink: () => link, worktreeProtection: () => protection,
    session: { help: {}, issues: {}, publish: (name, value) => pushes.push({ name, value }),
      branchPreferences: { get: getNewMakerWorktreeBranchPreference, async apply(input, guard) {
        const receipt = await applyNewMakerWorktreeBranchPreference(input, guard);
        state.afterCommit();
        return receipt;
      } },
      workerPermission: { read: prefs.read, async reset(...args) { await prefs.reset(...args); state.afterCommit(); } },
    } };
  return { dir, state, roles, call, pref, pushes, ports, db, occupancy, bridge: createWave4SessionToolsBridge(ports) };
}

test('preferences commit once across a same-owner hold and reject a retired recipient', async t => {
  const f = await fixture(t);
  const primary = f.bridge.forDocument(f.call('one'));
  const secondary = f.bridge.forDocument(f.call('two'));
  const input = { kind: 'reset', confirmedFullAccess: true };
  await fs.writeFile(f.pref, '"auto"');
  f.state.held = true;
  await assert.rejects(primary.workerPreference(input));
  assert.equal(await fs.readFile(f.pref, 'utf8'), '"auto"');
  f.state.held = false;
  f.state.afterCommit = () => { f.state.held = true; f.state.generation++; };
  assert.equal((await secondary.workerPreference(input)).override, null);
  assert.equal(existsSync(f.pref), false);
  f.state.held = false;
  const req = { baseRepo: f.dir, sourceBranch: 'topic' };
  assert.equal((await primary.branchPreference(req)).revision, 1);
  assert.equal(f.pushes.length, 2);
  f.state.held = false;
  f.state.afterCommit = () => { f.roles.delete('two'); };
  await assert.rejects(secondary.branchPreference(req));
  assert.equal((await getNewMakerWorktreeBranchPreference(f.dir)).revision, 2);
  assert.equal(f.pushes.length, 2);
});

test('only the original window detects project inputs; conversion and absent executors stay closed', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.dir, 'CLAUDE.md'), '# instructions');
  const view = f.bridge.forDocument(f.call('two'));
  assert.equal(typeof view.getPolicy().enabled, 'boolean');
  assert.equal((await view.detect(f.dir, 'codex')).items.length, 1);
  assert.throws(view.convert, /final file admission/);
  assert.equal(existsSync(path.join(f.dir, 'AGENTS.md')), false);
  f.roles.delete('two');
  await assert.rejects(async () => view.detect(f.dir, 'codex'));
  assert.equal(f.pushes.length, 0);
  await assert.rejects(f.bridge.openHistory(), /history executor unavailable/);
  assert.throws(() => f.bridge.captureWorkspaceRestart(f.call('one')), /relaunch executor unavailable/);
  let launches = 0;
  const restart = { canSchedule: () => !f.state.held, relaunch: () => { launches++; } };
  f.ports.workspaceRestart = () => restart;
  const callbacks = f.bridge.captureWorkspaceRestart(f.call('one'));
  assert.equal(callbacks.canSchedule(), true);
  f.ports.workspaceRestart = () => null;
  assert.throws(() => callbacks.relaunch('bot'));
  assert.equal(launches, 0);
  assert.throws(() => f.bridge.dmThread({ caller: { origin: 'device' } }), /inbound device request/);
  const read = f.bridge.captureTargetRead('peer');
  read();
  const identity = f.bridge.captureDeviceIdentity();
  assert.equal(identity.id, 'local-computer');
  f.ports.deviceLink = () => ({ getSelfDeviceId: () => identity.id });
  assert.throws(identity.assertCurrent, /device changed/);
  assert.throws(read, /device changed/);
});

test('owner, writer and memory manager changes preserve original memory; late worktree activity prevents removal', async t => {
  const f = await fixture(t);
  const { projectProtected, assertRemovable: guard } = f.bridge.captureWorktreeProtection();
  const checkout = path.join(f.dir, 'checkout');
  await fs.mkdir(checkout);
  assert.equal(projectProtected('session'), false);
  f.db.prepare('INSERT INTO busy VALUES (?)').run('session');
  assert.equal(projectProtected('session'), true);
  await assert.rejects(async () => { guard('session'); await fs.rmdir(checkout); }, /protected/);
  assert.equal(existsSync(checkout), true);
  f.db.prepare('DELETE FROM busy WHERE id=?').run('session');
  f.ports.worktreeProtection().pluginConfirmation = { pendingSnapshots: () => [] };
  assert.throws(() => guard('session'), /activity changed/);
  const view = f.bridge.forDocument(f.call('one'));
  const memory = ownerScopedUserDataPath('user-memory');
  await fs.mkdir(memory, { recursive: true });
  const note = path.join(memory, 'note.md');
  await fs.writeFile(note, 'keep');
  const manager = f.ports.makerMemory();
  f.ports.makerMemory = () => null;
  await assert.rejects(view.resetMemory(), /memory manager retired/);
  f.ports.makerMemory = () => manager;
  f.state.held = true;
  await assert.rejects(view.resetMemory());
  f.state.held = false;
  commitVolatileAppSession('cloud', 'successor', true);
  await assert.rejects(view.resetMemory());
  assert.equal(await fs.readFile(note, 'utf8'), 'keep');
  f.occupancy.release();
  assert.throws(() => guard('session'));
  const slow = globalThis[Symbol.for('cindy.testSlowFs')];
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(slow.first.some(ms => ms > 0));
    t.diagnostic('slow fs seed=' + slow.seed + ' positive_ms=' + slow.first.find(ms => ms > 0));
  }
});


test('bot memory uses the registered account database and original manager for reads and edits', async t => {
  const f = await fixture(t);
  f.db.exec(`CREATE TABLE bot_profiles(id TEXT, status TEXT, canonical_session_id TEXT, current_version INTEGER);
    CREATE TABLE bot_profile_versions(bot_id TEXT, version INTEGER, capabilities_json TEXT);
    INSERT INTO bot_profiles VALUES ('bot','active','session',1)`);
  const folder = botProfileMemoryDir(ownerScopedUserDataPath(), 'bot');
  const store = await MakerMemoryManager.withRequestAdmission(dir => {
    if (dir) assert.equal(dir, folder);
  }, () => f.ports.makerMemory().getStore(buildBotMemoryScopeKey('bot'), { skipDisabledCheck: true }));
  await store.write({ type: 'user', name: 'note', title: 'Before', description: 'Note', body: 'old' });
  const records = f.bridge.botRecords({ log: console, publish() {}, inputQueue: { refreshCompanionResources() {} } });
  const read = () => records['local-db:bots:memory:read'](['bot', 'user_note.md'], f.call('two'));
  const initial = await read();
  assert.equal(initial.body, 'old');
  const update = () => records['local-db:bots:memory:update']([{ botId: 'bot', filename: 'user_note.md',
    expectedUpdatedAt: initial.updatedAt, body: 'revised', title: 'New' }], f.call('one'));
  f.state.held = true;
  await assert.rejects(async () => update());
  f.state.held = false;
  assert.equal((await read()).body, 'old');
  assert.equal((await update()).body, 'revised');
  f.ports.makerMemory = () => null;
  await assert.rejects(async () => read(), /manager retired/);
});
