import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { createRequestDocumentRegistry } from '../../assembly/request-document.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { Maker } from '@cindy/maker-core';
import { OwnerSessionStorage } from '../../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { withSendToSessionLock } from '../../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { persistSessionFieldsWith } from '../../../../desktop/src/main/localDb/sessionFieldPersistence.js';
import { createHostOrca } from '../orca.js';
import { createMemberControlRuntime } from './memberControlRuntime.js';

async function queued(run: () => Promise<unknown>, revoke: () => void) {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const blocking = withSendToSessionLock('lead', async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  const pending = assert.rejects(run());
  revoke();
  release.resolve();
  await Promise.all([blocking, pending]);
}

async function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'local-memberControl-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'source');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const state = { held: false, generation: 0, authorized: true, current: true };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.current, 'cutover'); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(root);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  const owner = getActiveDataOwnerPushStamp();
  const ownerDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerDir, { recursive: true });
  const db = new Database(path.join(ownerDir, 'test.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  const cleanups: Array<() => unknown> = [];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
    clearCurrentDbClient(client);
    db.close();
    occupancy.release();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  const registry = createRequestDocumentRegistry();
  const ports = { profile, admission: () => lease, captureDocument: registry.capture,
    profileHoldGeneration: () => state.generation, assertWritable: () => lease.assertCurrent() };
  function window(document = 'main') {
    const lifetime = new AbortController();
    const registration = { owner, connection: Symbol(), document, signal: lifetime.signal };
    function call() {
      const request = new AbortController();
      const checks: Array<() => boolean> = [];
      const finished: Array<() => void> = [];
      const ctx: HostIpcHandlerContext = {
        caller: 'local', callerDocument: document, signal: request.signal, owner,
        assertCallerAuthorized: () => assert.ok(state.authorized, 'revoked'),
        registerReplyCheck: fn => checks.push(fn), onReplyFinished: fn => finished.push(fn),
      };
      registry.bindAuthenticatedRequest(ctx, registration);
      return { ctx, request, reply: () => checks.length > 0 && checks.every(fn => fn()), finish: () => finished.forEach(fn => fn()) };
    }
    return { call, retire: () => lifetime.abort() };
  }
  const primary = window();
  const ctx = () => primary.call().ctx;
  const hold = () => { state.held = true; state.generation++; };
  for (const table of [schema.recentWorkdirs, schema.sessions, schema.messages, schema.orcaTeams, schema.orcaWorkers,
    schema.orcaWorkerCreationReservations, schema.orcaRemoteOpens, schema.agentInputQueueSnapshots, schema.botSessionLinks,
    schema.botProfiles, schema.schedules, schema.scheduleRuns, schema.scheduleSessionLatestRuns]) {
    const columns = Object.values(getTableColumns(table)).map(c => '"' + c.name + '" ' + c.getSQLType() + (c.primary ? ' PRIMARY KEY' : ''));
    db.exec('CREATE TABLE "' + getTableName(table) + '" (' + columns.join(',') + ')');
  }
  db.exec("CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE im_bindings (target_session_id TEXT)");
  const model = { id: 'local', name: 'Local', displayName: 'Local', efforts: ['medium'], defaultEffort: 'medium' };
  const provider = { id: 'provider', name: 'Local', source: 'user', connected: true, agents: ['codex'],
    routing: { codex: { authStrategy: 'api-key' } }, models: { codex: [model] } };
  const storage = new OwnerSessionStorage({ db: () => client });
  const maker = new Maker({
    storage, logger: { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} },
    agents: { codex: { async dispose() {}, capabilities: { availableModels: [model] }, async startSession() {
      const stop = Promise.withResolvers<void>();
      return { id: '<pending>', setInteractionResolver() {}, async *events() { await stop.promise; }, async close() { stop.resolve(); } };
    } } },
  } as never);
  const workDir = path.join(root, 'project');
  fs.mkdirSync(workDir);
  await storage.create({ id: 'lead', title: 'lead', workDir, workspaceKind: 'project',
    agentKind: 'codex', model: model.id, providerId: provider.id, permissionMode: 'auto' });
  const sends: string[] = [];
  const events = { afterCommit() {}, persisted: 0 };
  const orca = createHostOrca({
    profileDir: profile, ownerDir, current: () => true, getMaker: () => maker,
    input: { profileHoldGeneration: ports.profileHoldGeneration, assertOrcaDispatchAllowed: ports.assertWritable,
      isHeldForDesktop: () => state.held, profileRouteStartupSignal: () => undefined,
      startPorts: () => ({ buildCreateOptsWithStderr: (opts: unknown) => opts, bindSession() {} }),
      orcaCoordinator: () => ({ shouldQueueNewTurn: () => false, getActiveInputClientId() {}, getAcceptedInputProvenance() {} }),
      closeRuntime: (id: string) => maker.closeSession(id),
      async send(id: string, _msg: unknown, _opts: unknown, options: { assertOrcaAuthority?(): void; persistUserMessage?: boolean }) {
        options?.assertOrcaAuthority?.();
        if (options?.persistUserMessage) sends.push(id);
        return { kind: 'session-dispatch', dispatched: true };
      } },
    selection: { admitLocalRoute: async () => {}, assertReviewSettingsUnlocked: async () => {}, pendingSwitches: new Map() },
    modelGroups: {}, readProviderViews: async () => [provider], assertProviderExecutionSupported() {},
    selfDeviceId: () => 'local', readClaudeApiKey: () => null, publish() {},
  } as never);
  cleanups.push(async () => {
    await maker.shutdown();
    await orca.close();
  });
  const runtime = createMemberControlRuntime({
    ...ports, getOrca: () => orca, getMaker: () => maker, profileHoldReason: () => state.held ? 'held' : null,
    async persistSessionFields(id, patch, beforeDirectoryCommit) {
      await persistSessionFieldsWith({ captureOwnerScope: () => null, isOwnerScopeCurrent: () => true,
        broadcastSessionPatched() {}, applyContextWindowBudget: () => undefined }, id, patch, { beforeDirectoryCommit });
      events.persisted++;
      events.afterCommit();
    },
  });
  return { db, runtime, primary, ctx, state, hold, orca, sends, events, lease, root };
}

test('the directory writer serializes revocation and removes conflicts with writable roots', async t => {
  const { db, runtime, ctx, state, hold, events, root, primary } = await fixture(t);
  const one = path.join(root, 'one'), two = path.join(root, 'two');
  fs.mkdirSync(one);
  fs.mkdirSync(two);
  db.prepare("UPDATE sessions SET writable_dirs=?, extra_dirs='[]' WHERE id='lead'").run(JSON.stringify([one]));
  const read = () => db.prepare("SELECT extra_dirs FROM sessions WHERE id='lead'").pluck().get();
  await queued(() => runtime.setExtraDirs(ctx(), 'lead', [two]), () => { state.authorized = false; });
  assert.equal(read(), '[]');
  assert.equal(events.persisted, 0);
  state.authorized = true;
  events.afterCommit = hold;
  const req = primary.call();
  assert.deepEqual(await runtime.setExtraDirs(req.ctx, 'lead', [one, two]), [two]);
  assert.equal(read(), JSON.stringify([two]));
  assert.equal(events.persisted, 1);
  assert.ok(state.held && req.reply());
  primary.retire();
  assert.equal(req.reply(), false);
});

test('team shutdown checks the route lock then delivers a committed role change across hold', async t => {
  const { db, ctx, primary, state, hold, orca, runtime } = await fixture(t);
  db.exec("UPDATE sessions SET orca_role='lead' WHERE id='lead'");
  const role = () => db.prepare("SELECT orca_role FROM sessions WHERE id='lead'").pluck().get();
  await queued(() => runtime.disableOrca(ctx(), 'lead'), () => { state.generation++; });
  assert.equal(role(), 'lead');
  const disable = orca.memberPorts.disableOrca;
  t.mock.method(orca.memberPorts, 'disableOrca', async (...args: Parameters<typeof disable>) => {
    const result = await disable(...args);
    hold();
    return result;
  });
  const req = primary.call();
  assert.deepEqual(await runtime.disableOrca(req.ctx, 'lead'), { ok: true });
  assert.equal(role(), null);
  assert.ok(state.held && req.reply());
  state.current = false;
  assert.equal(req.reply(), false);
});

test('history wait pins membership, concurrent dispatch sends once and only the original recipient receives the result', async t => {
  const { db, primary, runtime, orca, sends, state, hold, lease } = await fixture(t);
  await orca.memberPorts.enableOrca('lead', { workerAgent: 'codex', model: 'local', providerId: 'provider', label: 'first',
    workerPermissionMode: 'auto' });
  const worker = db.prepare('SELECT session_id FROM orca_workers').pluck().get() as string;
  assert.ok(worker);
  const wait = orca.memberPorts.waitForLeadHistory;
  const send = orca.memberPorts.sendToWorker;
  t.mock.method(orca.memberPorts, 'sendToWorker', async (...args: Parameters<typeof send>) => {
    const result = await send(...args);
    if (result.ok) hold();
    return result;
  });
  let stamp = 1;
  for (const change of ['revoke', 'member', 'hold', 'valid']) {
    const gate = Promise.withResolvers<void>();
    const monitor = t.mock.method(orca.memberPorts, 'waitForLeadHistory', (...args: Parameters<typeof wait>) => {
      const result = wait(...args);
      gate.resolve();
      return result;
    });
    const first = primary.call(), second = primary.call();
    const dispatch = (call: typeof first) => runtime.dispatchAssignment(call.ctx, 'lead', worker, 'task', stamp, true);
    const pending = change === 'valid' ? Promise.all([dispatch(first), dispatch(second)]) : dispatch(first);
    await Promise.race([gate.promise, pending.then(() => assert.fail('history wait expected'))]);
    if (change === 'revoke') state.authorized = false;
    if (change === 'member') db.exec("UPDATE orca_workers SET id='replacement'");
    if (change === 'hold') hold();
    db.prepare("INSERT INTO messages(id,session_id,role,created_at) VALUES(?,'lead','user',?)").run('m' + stamp, stamp);
    orca.noteUserMessageQueryable('lead');
    if (change === 'valid') {
      await pending;
      assert.deepEqual(sends, [worker]);
      assert.ok(state.held && first.reply() && second.reply());
      first.request.abort();
      assert.ok(!first.reply() && second.reply());
      lease.release();
      assert.equal(second.reply(), false);
    } else {
      await assert.rejects(pending);
      assert.deepEqual(sends, []);
    }
    monitor.mock.restore();
    state.held = false;
    state.authorized = true;
    stamp++;
  }
});
