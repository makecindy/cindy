import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { acquireHostAdmission } from '../../../../../packages/maker-core/src/handover-gate.js';
import { Session } from '../../../../../packages/maker-core/src/session.js';
import { configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { commitVolatileAppSession, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { readPluginTaskConfig, writePluginTaskConfig } from '../../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import { tx } from '../../../../desktop/src/main/localDb/worker/opHandlers/tx.js';
import { PluginWriteAccessGate } from '../../../../desktop/src/main/maker-ipc/pluginWriteAccessGate.js';
import { withSessionPermissionChange } from '../../../../desktop/src/main/maker-ipc/sessionPermissionChange.js';
import { withSendToSessionLock } from '../../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { measurePreferenceWrite } from '../../test-support/plugin-write-latency.js';
import { createWindowTaskPermissions, type TaskRecoveryRuntime } from './taskRecoveryOwner.js';

const get = 'maker:get-plugin-write-access-recovery';
const retry = 'maker:retry-plugin-write-access';
const logger = { child() { return this; }, trace() {}, debug() {}, info() {}, warn() {}, error() {} };

function barrier() {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  return { waiting, release };
}

async function fixture(t: TestContext, agentKind: Session['agentKind'] = 'codex', observe = true, seed = true) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'm7-recovery-')));
  const occupancy = await acquireHostAdmission(root, {
    async verifyRetirement(profile) { assert.equal(profile, root); },
    async fenceDatabases(profile) { assert.equal(profile, root); },
  }, true);
  t.after(() => occupancy.release());
  const db = new Database(path.join(root, 'owner.sqlite'));
  t.after(() => db.close());
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, permission_mode TEXT, status TEXT, plan_mode_enabled INTEGER,
    updated_at INTEGER, active_turn_started_at INTEGER, last_turn_ended_at INTEGER, source TEXT,
    remote_host_id TEXT, orca_role TEXT, agent_kind TEXT);
    CREATE TABLE plugin_task_requests(id TEXT PRIMARY KEY, plugin_id TEXT, operation TEXT, payload TEXT, revision INTEGER,
      request_key TEXT, fingerprint TEXT, target_id TEXT, created_at INTEGER);
    CREATE TABLE messages(session_id TEXT, role TEXT);
    CREATE TABLE bot_session_links(session_id TEXT, bot_id TEXT, role TEXT, route_key TEXT, archived_at INTEGER);
    INSERT INTO sessions VALUES ('task','ask','active',0,1,NULL,NULL,'plugin',NULL,NULL,'codex');
    INSERT INTO plugin_task_requests VALUES ('task','plugin','create','{}',1,'key','fp','target',1)`);
  const saved = () => db.prepare('SELECT permission_mode FROM sessions').pluck().get();
  const configFile = path.join(root, 'plugin-settings.json');
  fs.writeFileSync(configFile, JSON.stringify({ mode: 'ask', revision: 'cfg' }));
  const state = {
    owner: { dataOwnerId: 'A', ownerGeneration: 1 }, hold: 1, authorized: true, doc: {}, install: 'approval-1',
    accepted: true, config: true, failConfig: false, ready: true, runs: false, active: true,
    writable: true, profile: root, undoAttempts: 0, beforeUndo: () => {},
    atConfirm: async () => {}, inLock: () => {}, atSend: () => {}, afterGrant: async () => {},
    afterTx: async () => {}, afterConfig: () => {}, afterPublish: () => {},
  };
  const effects = { dispatch: [] as string[], writes: [] as string[], configs: 0, published: 0, confirms: 0 };
  const session = new Session({
    id: 'task', workDir: root, agentKind, permissionMode: 'ask', logger: logger as never,
    capabilities: { permissionModes: [{ id: 'ask' }, { id: 'acceptEdits' }], setPermissionModeMidSession: { supported: true } } as never,
    handle: { setInteractionResolver() {}, async setPermissionMode(mode: string) {
      effects.dispatch.push(mode);
      if (mode === 'acceptEdits') await state.afterGrant();
    } } as unknown as ConstructorParameters<typeof Session>[0]['handle'],
  });
  const gate = new PluginWriteAccessGate();
  const key = JSON.stringify(['plugin', 'task']);
  const identity = JSON.stringify(['A', 7, state.install]);
  if (seed) await gate.request(key, identity, 'acceptEdits', false, async () => ({ granted: false }));
  let reads = 0;
  const client: TaskRecoveryRuntime['client'] = {
    async query<T>(sql: string, params: unknown[] = []) { reads++; return db.prepare(sql).all(...params) as T[]; },
    async tx(name, args, _options, preSend) {
      if (args.mode === 'acceptEdits') state.atSend();
      else { state.undoAttempts++; state.beforeUndo(); }
      preSend?.();
      const result = tx(db, { name, args }) as { updated: boolean };
      effects.writes.push(args.mode);
      if (args.mode === 'acceptEdits') await state.afterTx();
      return result;
    },
  };
  const runtime: TaskRecoveryRuntime = {
    gate, client, userId: 'A', clientEpoch: 7,
    session: id => state.active && id === session.id ? session : undefined,
    approvedInstallRevision: plugin => plugin === 'plugin' ? state.install : null,
    configuration: () => state.config ? JSON.parse(fs.readFileSync(configFile, 'utf8')) : null,
    updateConfiguration(plugin, mode, beforeWrite) {
      assert.equal(plugin, 'plugin');
      if (state.failConfig) throw new Error('configuration failed');
      beforeWrite();
      fs.writeFileSync(configFile, JSON.stringify({ mode, revision: 'updated' }));
      effects.configs++;
      state.afterConfig();
    },
    publish(task, mode) {
      assert.equal(task, session.id);
      assert.equal(mode, saved());
      effects.published++;
      state.afterPublish();
    },
    async ensureQueueRestored(id) { assert.equal(id, session.id); },
    queueReadyAndEmpty: () => state.ready, hasRuns: async () => state.runs,
    async drainPersistQueue() { assert.equal(db.inTransaction, false); },
    completeOperation(apply) { state.inLock(); return apply(); },
  };
  let currentRuntime = runtime;
  const document = state.doc;
  const abort = new AbortController();
  const retired = new AbortController();
  const checks: (() => boolean)[] = [];
  const context: HostIpcHandlerContext = { caller: 'local', nativeHostInstance: 'host-a', callerDocument: 'doc',
    owner: state.owner, signal: abort.signal, assertCallerAuthorized() { if (!state.authorized) throw new Error('retired'); },
    registerReplyCheck(fn) { checks.push(fn); } };
  const { recover: invoke, request } = createWindowTaskPermissions({
    get profileDir() { return state.profile; }, admission: () => occupancy.admission, owner: () => state.owner,
    profileHoldGeneration: () => state.hold,
    assertWritable() {
      occupancy.admission!.assertCurrent();
      if (!state.writable) throw new Error('Desktop holds profile');
    },
    localWindow: () => ({ document: state.doc, signal: retired.signal, assertCurrent: () => retired.signal.throwIfAborted() }),
    runtime: () => currentRuntime,
    async confirm(doc, plugin, id, mode, check) {
      assert.equal(doc, document);
      assert.deepEqual([plugin, id, mode], ['plugin', 'task', 'acceptEdits']);
      check();
      effects.confirms++;
      await state.atConfirm();
      return state.accepted;
    },
  }, () => ({ ...context }));
  const initial = () => request('plugin', { type: 'tasks-request', kind: 'requestWriteAccess', taskId: 'task' },
    current => assert.equal(current, runtime), async () => {});
  const change = (reason: string) => {
    switch (reason) {
      case 'installation': state.install = 'approval-2'; break;
      case 'lease': occupancy.release(); break;
      case 'account': state.owner = { dataOwnerId: 'B', ownerGeneration: 2 }; break;
      case 'hold': state.hold++; break;
      case 'navigation': state.doc = {}; break;
      case 'caller': state.authorized = false; break;
      case 'abort': abort.abort(); break;
      case 'retire': retired.abort(); break;
      case 'DB': runtime.clientEpoch++; break;
      case 'runtime': currentRuntime = { ...runtime }; break;
      case 'client': runtime.client = { ...client }; break;
      case 'user': runtime.userId = 'B'; break;
      case 'owner generation': state.owner = { ...state.owner, ownerGeneration: 2 }; break;
      case 'profile': state.profile = fs.mkdtempSync(path.join(root, 'other-')); break;
      case 'Desktop hold': state.writable = false; break;
      case 'session': state.active = false; break;
      case 'revision': db.exec('UPDATE sessions SET updated_at = 2'); break;
      case 'receipt': db.exec('UPDATE plugin_task_requests SET revision = 2'); break;
      case 'queue': state.ready = false; break;
      case 'config': fs.writeFileSync(configFile, JSON.stringify({ mode: 'ask', revision: 'replaced' })); break;
      default: throw new Error(reason);
    }
  };
  const call = (channel: typeof get | typeof retry) => invoke(channel, ['task'], context);
  if (observe) assert.equal((await call(get)).available, true);
  return { initial, db, reads: () => reads, state, runtime, saved, call, effects, change, session, checks, gate, key, identity };
}

test('a grant updates the live Session, original SQLite row and settings once and consumes the original gate', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.call(get), { granted: false, available: true });
  assert.deepEqual(await f.call(retry), { granted: true, available: false, mode: 'acceptEdits' });
  assert.equal(f.session.permissionModeState.mode, 'acceptEdits');
  assert.equal(f.saved(), 'acceptEdits');
  assert.equal(f.runtime.configuration('plugin')?.mode, 'acceptEdits');
  assert.equal((await f.call(retry)).available, false);
  assert.deepEqual(f.effects, { dispatch: ['acceptEdits'], writes: ['acceptEdits'], configs: 1, published: 1, confirms: 1 });
});

test('a DB record and an outstanding recovery gate without the original live session are insufficient', async t => {
  const f = await fixture(t);
  f.change('session');
  assert.equal(f.gate.recoverable(f.key, f.identity), 'acceptEdits');
  for (const channel of [get, retry] as const)
    assert.deepEqual(await f.call(channel), { granted: false, available: false });
  assert.equal(f.effects.confirms, 0);
  assert.equal(f.saved(), 'ask');
});

for (const [name, sql] of [
  ['revoked receipt', "UPDATE plugin_task_requests SET payload = '{\"ownershipRevoked\":true}'"],
  ['remote session', "UPDATE sessions SET remote_host_id = 'remote'"],
  ['another source', "UPDATE sessions SET source = 'bot'"],
  ['worker', "UPDATE sessions SET orca_role = 'worker'"],
]) {
  test('refuses an unrelated task with ' + name, async t => {
    const f = await fixture(t);
    f.db.exec(sql);
    await assert.rejects(f.call(get));
    await assert.rejects(f.call(retry));
    assert.equal(f.effects.confirms, 0);
  });
}

const changes = ['installation', 'account', 'lease', 'navigation', 'retire', 'caller', 'abort', 'session', 'DB'];
for (const reason of [...changes, 'hold', 'revision', 'receipt', 'queue', 'config']) {
  test('admission changes during task approval prevent any dispatch on ' + reason, async t => {
    const f = await fixture(t);
    f.state.atConfirm = async () => f.change(reason);
    await assert.rejects(f.call(retry));
    assert.deepEqual(f.effects, { dispatch: [], writes: [], configs: 0, published: 0, confirms: 1 });
    assert.equal(f.saved(), 'ask');
  });
}

for (const reason of [...changes, 'hold']) {
  test('committed task delivery checks ' + reason, async t => {
    const f = await fixture(t);
    f.state.afterPublish = () => f.change(reason);
    if (reason === 'hold') assert.equal((await f.call(retry)).granted, true);
    else await assert.rejects(f.call(retry));
    assert.equal(f.checks.every(check => check()), reason === 'hold');
    assert.equal(f.saved(), 'acceptEdits');
    assert.deepEqual(f.effects.writes, ['acceptEdits']);
    assert.equal(f.effects.published, 1);
  });
}

for (const stage of ['db', 'config']) {
  test('hold after the final durable write preserves the grant at ' + stage, async t => {
    const f = await fixture(t, 'codex', false);
    if (stage === 'db') {
      f.state.config = false;
      f.state.afterTx = async () => f.change('hold');
    } else f.state.afterConfig = () => f.change('hold');
    assert.equal((await f.call(get)).available, true);
    assert.equal((await f.call(retry)).granted, true);
    assert.equal(f.saved(), 'acceptEdits');
    assert.deepEqual(f.effects.writes, ['acceptEdits']);
    assert.equal(f.effects.published, 1);
  });
}

for (const queue of ['permission', 'restart']) {
  test('a queued retry cannot outlive its installation in the ' + queue + ' queue', async t => {
    const f = await fixture(t);
    const occupied = barrier(), release = barrier(), approved = barrier();
    const lock = queue === 'permission' ? withSessionPermissionChange : withSendToSessionLock;
    const pending = lock('task', async () => { occupied.release(); await release.waiting; });
    await occupied.waiting;
    if (queue === 'permission') f.state.atConfirm = async () => approved.release();
    else f.state.inLock = approved.release;
    const result = f.call(retry);
    await approved.waiting;
    await new Promise(resolve => setImmediate(resolve));
    f.change('installation');
    release.release();
    await pending;
    await assert.rejects(result);
    assert.deepEqual(f.effects.dispatch, []);
    assert.deepEqual(f.effects.writes, []);
    assert.equal(f.effects.published, 0);
  });
}

for (const step of ['dispatch', 'preSend', 'afterTx', 'configuration']) {
  test('compensates only the original session and persisted DB grant after ' + step, async t => {
    const f = await fixture(t);
    if (step === 'dispatch') f.state.afterGrant = async () => f.change('installation');
    if (step === 'preSend') f.state.atSend = () => f.change('hold');
    if (step === 'afterTx') f.state.afterTx = async () => f.change('installation');
    if (step === 'configuration') f.state.failConfig = true;
    await assert.rejects(f.call(retry));
    assert.equal(f.saved(), 'ask');
    assert.equal(f.session.permissionModeState.mode, 'ask');
    assert.deepEqual(f.effects.dispatch, ['acceptEdits', 'ask']);
    assert.deepEqual(f.effects.writes, ['dispatch', 'preSend'].includes(step) ? [] : ['acceptEdits', 'ask']);
    assert.equal(f.effects.published, 0);
  });
}

test('compensation does not roll back a subsequent session permission generation', async t => {
  const f = await fixture(t);
  f.state.afterTx = () => f.session.setPermissionMode('acceptEdits');
  f.state.failConfig = true;
  await assert.rejects(f.call(retry));
  assert.deepEqual(f.effects.dispatch, ['acceptEdits', 'acceptEdits']);
  assert.deepEqual(f.effects.writes, ['acceptEdits']);
  assert.equal(f.effects.published, 0);
});

test('a declined confirmation leaves the gate available without applying any change', async t => {
  const f = await fixture(t);
  f.state.accepted = false;
  assert.equal((await f.call(retry)).granted, false);
  assert.equal((await f.call(get)).available, true);
  assert.equal(f.effects.dispatch.length, 0);
  assert.equal(f.saved(), 'ask');
});

test('a hold between SQLite and required configuration writes compensates the uncommitted change', async t => {
  const f = await fixture(t);
  let atCommit = -1;
  f.state.afterTx = async () => { atCommit = f.reads(); f.change('hold'); };
  await assert.rejects(f.call(retry));
  assert.equal(f.reads(), atCommit);
  assert.equal(f.saved(), 'ask');
  assert.deepEqual(f.effects.writes, ['acceptEdits', 'ask']);
  assert.equal(f.effects.configs, 0);
  assert.equal(f.effects.published, 0);
});

test('a live permission different from the DB row does not produce a grant', async t => {
  const f = await fixture(t);
  f.db.exec("UPDATE sessions SET permission_mode = 'acceptEdits'");
  await assert.rejects(f.call(get));
  await assert.rejects(f.call(retry));
  assert.equal(f.effects.confirms, 0);
  assert.equal(f.session.permissionModeState.mode, 'ask');
});

test('a subsequent generation during the DB write cannot publish an old permission', async t => {
  const f = await fixture(t);
  f.state.afterTx = () => f.session.setPermissionMode('ask');
  await assert.rejects(f.call(retry));
  assert.equal(f.session.permissionModeState.mode, 'ask');
  assert.equal(f.effects.published, 0);
  assert.equal(f.effects.configs, 0);
  assert.deepEqual(f.effects.writes, ['acceptEdits']);
});

test('a new installation cannot inherit the previous recovery attempt', async t => {
  const f = await fixture(t);
  f.change('installation');
  assert.equal((await f.call(get)).available, false);
  assert.equal((await f.call(retry)).granted, false);
  assert.equal(f.effects.confirms, 0);
  assert.deepEqual(f.effects.dispatch, []);
});

for (const busy of ['run', 'input', 'turn']) {
  test('an existing ' + busy + ' prevents an unstarted-task grant', async t => {
    const f = await fixture(t);
    if (busy === 'run') f.state.runs = true;
    if (busy === 'input') f.db.exec("INSERT INTO messages VALUES ('task','user')");
    if (busy === 'turn') f.db.exec('UPDATE sessions SET active_turn_started_at = 1');
    await assert.rejects(f.call(retry));
    assert.deepEqual(f.effects.dispatch, []);
    assert.equal(f.effects.confirms, 0);
  });
}

test('a later generation with an identical permission is not the original grant', async t => {
  const f = await fixture(t);
  f.state.afterTx = () => f.session.setPermissionMode('acceptEdits');
  await assert.rejects(f.call(retry));
  assert.equal(f.effects.configs, 0);
  assert.equal(f.effects.published, 0);
  assert.deepEqual(f.effects.writes, ['acceptEdits']);
});

for (const agent of ['claude-code', 'codex', 'pi', 'acp'] as const) {
  test('matches the live engine with its stored name for ' + agent, async t => {
    const f = await fixture(t, agent, false);
    f.db.prepare('UPDATE sessions SET agent_kind = ?').run(agent === 'claude-code' ? 'cc' : agent);
    assert.equal((await f.call(get)).available, true);
    assert.equal((await f.call(retry)).granted, true);
    assert.equal(f.effects.published, 1);
  });
}

const detachedSessions = ['DB', 'runtime', 'client', 'user', 'session'];
for (const reason of ['lease', 'Desktop hold', 'account', 'owner generation', 'profile', ...detachedSessions]) {
  test('rejects compensation before enqueue after losing ' + reason, async t => {
    const f = await fixture(t);
    f.state.afterTx = async () => f.change(reason);
    await assert.rejects(f.call(retry));
    assert.deepEqual(f.effects.writes, ['acceptEdits']);
    assert.equal(f.saved(), 'acceptEdits');
    assert.equal(f.state.undoAttempts, 0);
    assert.equal(f.effects.configs, 0);
    assert.equal(f.effects.published, 0);
    if (detachedSessions.includes(reason)) assert.deepEqual(f.effects.dispatch, ['acceptEdits']);
  });

  test('rejects compensation inside preSend after losing ' + reason, async t => {
    const f = await fixture(t);
    f.state.failConfig = true;
    f.state.beforeUndo = () => f.change(reason);
    await assert.rejects(f.call(retry), /configuration failed/);
    assert.equal(f.state.undoAttempts, 1);
    assert.deepEqual(f.effects.writes, ['acceptEdits']);
    assert.equal(f.saved(), 'acceptEdits');
    assert.equal(f.effects.published, 0);
  });
}

for (const reason of ['navigation', 'retire', 'abort', 'caller', 'hold', 'installation']) {
  test('retains compensation under the original storage grant after ' + reason, async t => {
    const f = await fixture(t);
    f.state.afterTx = async () => f.change(reason);
    await assert.rejects(f.call(retry));
    assert.deepEqual(f.effects.writes, ['acceptEdits', 'ask']);
    assert.equal(f.session.permissionModeState.mode, 'ask');
    assert.equal(f.saved(), 'ask');
    assert.equal(f.effects.published, 0);
  });
}

for (const change of ['no observation', 'document', 'client', 'runtime', 'hold', 'receipt', 'session revision', 'permission generation']) {
  test('cannot replay a previous window observation after ' + change, async t => {
    const f = await fixture(t, 'codex', false);
    if (change !== 'no observation') assert.equal((await f.call(get)).available, true);
    if (change === 'document') f.change('navigation');
    if (change === 'client' || change === 'runtime') f.change(change);
    if (change === 'hold') f.change('hold');
    if (change === 'receipt') f.db.exec("UPDATE plugin_task_requests SET fingerprint = 'replacement'");
    if (change === 'session revision') f.change('revision');
    if (change === 'permission generation') await f.session.setPermissionMode('ask');
    await assert.rejects(f.call(retry), /Task permission request changed/);
    assert.equal(f.effects.confirms, 0);
    assert.deepEqual(f.effects.writes, []);
    assert.equal(f.saved(), 'ask');
  });
}

for (const field of ['fingerprint', 'payload', 'target_id', 'created_at', 'request_key']) {
  test('same revision receipt substitution during confirmation rejects ' + field, async t => {
    const f = await fixture(t);
    f.state.atConfirm = async () => { f.db.prepare('UPDATE plugin_task_requests SET ' + field + ' = ?').run(field === 'created_at' ? 2 : '{"new":1}'); };
    await assert.rejects(f.call(retry));
    assert.equal(f.effects.confirms, 1);
    assert.deepEqual(f.effects.dispatch, []);
    assert.deepEqual(f.effects.writes, []);
  });
}

test('lost delivery after a durable permission and preference grant cannot repeat either write', async t => {
  const f = await fixture(t, 'codex', false, false);
  configureUserDataDir(f.state.profile);
  commitVolatileAppSession('cloud', 'A', true);
  const file = ownerScopedUserDataPath('ghost-errand-prefs.json');
  assert.ok(file.startsWith(f.state.profile + path.sep));
  writePluginTaskConfig('plugin', { permissionMode: 'ask', model: 'fixture' });
  const read = (id: string) => readPluginTaskConfig(id, { allowMigrate: false });
  f.runtime.configuration = id => {
    const config = read(id);
    return { mode: config.permissionMode ?? 'ask', revision: JSON.stringify(config) };
  };
  const latency = measurePreferenceWrite(t, 'plugin-pref');
  f.runtime.updateConfiguration = (id, mode, check) => {
    const current = read(id);
    check();
    latency.measure(() => writePluginTaskConfig(id, { ...current, permissionMode: mode }));
    f.effects.configs++;
  };
  f.state.accepted = false;
  assert.equal(await f.initial(), false);
  f.state.accepted = true;
  assert.equal((await f.call(get)).available, true);
  f.state.afterPublish = () => f.change('caller');
  await assert.rejects(f.call(retry));
  assert.equal(f.checks.every(check => check()), false);
  f.state.authorized = true;
  assert.deepEqual(await f.call(retry), { granted: false, available: false });
  assert.equal(f.saved(), 'acceptEdits');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).errand.plugin, { model: 'fixture', permissionMode: 'acceptEdits' });
  assert.deepEqual(f.effects, { dispatch: ['acceptEdits'], writes: ['acceptEdits'], configs: 1, published: 1, confirms: 2 });
  latency.verify();
});

for (const reason of ['hold', 'installation', 'navigation', 'account', 'receipt', 'client', 'retire', 'revision']) {
  test('a denial after changing ' + reason + ' cannot create a recovery record', async t => {
    const f = await fixture(t, 'codex', false, false);
    f.state.accepted = false;
    f.state.atConfirm = async () => f.change(reason);
    await assert.rejects(f.initial());
    assert.equal(f.gate.recoverable(f.key, f.identity), null);
    assert.equal(f.saved(), 'ask');
    assert.deepEqual(f.effects, { dispatch: [], writes: [], configs: 0, published: 0, confirms: 1 });
  });
}

for (const reason of ['navigation', 'runtime', 'revision', 'receipt', 'hold', 'client', 'config']) {
  test('a new observation cannot rebind an original denial after ' + reason, async t => {
    const f = await fixture(t, 'codex', false, false);
    f.state.accepted = false;
    assert.equal(await f.initial(), false);
    f.change(reason);
    await assert.rejects(f.call(get));
    await assert.rejects(f.call(retry));
    assert.equal(f.effects.confirms, 1);
    assert.equal(f.saved(), 'ask');
  });
}

test('a pending plugin prompt and a pending explicit retry each exclude all competing requests', async t => {
  const f = await fixture(t, 'codex', false, false);
  for (const explicit of [false, true]) {
    const started = barrier(), release = barrier();
    f.state.accepted = explicit;
    f.state.atConfirm = async () => { started.release(); await release.waiting; };
    const pending = explicit ? f.call(retry).then(result => result.granted) : f.initial();
    await started.waiting;
    try {
      await assert.rejects(f.initial(), /request in progress/);
      assert.equal((await f.call(get)).available, false);
      assert.equal((await f.call(retry)).granted, false);
    } finally {
      release.release();
    }
    assert.equal(await pending, explicit);
    assert.equal((await f.call(get)).available, !explicit);
  }
  assert.deepEqual(f.effects, { dispatch: ['acceptEdits'], writes: ['acceptEdits'], configs: 1, published: 1, confirms: 2 });
});
