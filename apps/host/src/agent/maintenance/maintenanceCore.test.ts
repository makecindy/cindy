import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ClaudeCodeAgent, Maker, type Session } from '@cindy/maker-core';
import { OwnerSessionStorage } from '../../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { Scheduler } from '@cindy/maker-scheduler';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { assembleWorktreeAutomation } from '../../assembly/worktree-automation.js';
import type { DomainAdmission } from './admissionCore.js';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { clearCurrentDbClient, getDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import type { DbClient } from '../../../../desktop/src/main/localDb/client/DbClient.js';
import { DrizzleScheduleStorage } from '../../../../desktop/src/main/scheduler-host/storage.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createHandoffProvisioningService } from '../../../../desktop/src/main/worktree/handoffProvisioning.js';
import { newRecycleRecord, recycleJournalRoot, writeRecycleRecord } from '../../../../desktop/src/main/worktree/recycleJournal.js';
import { ScheduleWebhookCore } from '../../../../desktop/src/main/scheduler-host/webhook/scheduleWebhookCore.js';
import { GLOBAL_MEMORY_TIDY_STATE_FILE } from '../../../../desktop/src/main/maker-ipc/globalMemoryTidy.js';
import { countHumanMessagesSince } from '../../../../desktop/src/main/maker-ipc/memoryTidyQueriesCore.js';
import { executeGlobalTidyPrompt } from '../../../../desktop/src/main/maker-ipc/memoryTidyTurnCore.js';

function fixture(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'domain-maintenance-'));
  const sqlite = new Database(path.join(root, 'account.sqlite'));
  for (const table of [schema.schedules, schema.sessions, schema.botProfiles, schema.botSessionLinks, schema.messages]) {
    const { name, columns } = getTableConfig(table);
    sqlite.exec(`CREATE TABLE "${name}" (${columns.map(c => `"${c.name}" ${c.getSQLType()}`).join(', ')})`);
  }
  const db = drizzle(sqlite, { schema });
  setCurrentDbClient({
    drizzle: db,
    query: async <T>(sql: string, params: unknown[] = []) => sqlite.prepare(sql).all(...params) as T[],
    queryOne: async <T>(sql: string, params: unknown[] = []) => sqlite.prepare(sql).get(...params) as T | undefined,
    exec: async () => assert.fail('unexpected database write'), tx: async () => assert.fail('unexpected transaction'),
    vecAvailable: false, dispose: async () => {},
  } satisfies DbClient, 'A');
  configureAppDataDir(root);
  configureUserDataDir(root);
  const scheduler = new Scheduler({ storage: new DrizzleScheduleStorage(() => db, () => {}), runner: { fire: () => assert.fail('unexpected turn') } });
  const controls = { current: true, onCheck() {}, onEncrypt() {} };
  const lease = { assertCurrent() {
    controls.onCheck();
    if (!controls.current) throw new Error('retired lease');
  } };
  const admission: DomainAdmission = { withLease: (_, work) => work(lease) };
  const options: Parameters<typeof assembleWorktreeAutomation>[0] = {
    admission,
    worktrees: {
      profileDir: root, ownerRoot: () => root, ownerId: () => 'A', getProvisioning: () => null,
      runningPaths: async () => [], retrySuspended: () => false, recycleChanged() {}, policyChanged() {},
    },
    memory: {
      getMaker: () => ({ resetAgentMemory: async () => ({ removedEntries: 1 }) }),
      profiles: { demotedBotIds: () => [], readProfile: async () => ({ capabilities: {} }) },
      turn: { getMaker: () => null, resolveRoute: async () => null, hide: async () => {}, archive: async () => {}, warn() {} },
      tidy: { readOwnerRoot: () => root, assertCurrent: lease.assertCurrent, globalSkillsDir: path.join(root, 'skills') },
    },
    webhooks: { scheduler, lifetime: lease, logger: {}, options: { local: true }, ownerRoot: root, credentials: {
      encrypt: text => { controls.onEncrypt(); return Buffer.from('fixture:' + text).toString('base64'); },
      decrypt: data => Buffer.from(data, 'base64').toString().slice('fixture:'.length),
    } },
  };
  const service = assembleWorktreeAutomation(options);
  t.after(async () => {
    await service.stopWebhookReceiver();
    clearCurrentDbClient();
    sqlite.close();
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  return { root, sqlite, options, service, ops: service.operations, controls };
}

test('all twenty internal operations refuse missing admission before touching their resources', async t => {
  const { root, options } = fixture(t);
  const before = fs.readdirSync(root);
  const blocked = assembleWorktreeAutomation({ ...options, admission: undefined });
  assert.equal(Object.keys(blocked.operations).length, 20);
  for (const operation of Object.values(blocked.operations)) {
    await assert.rejects(Reflect.apply(operation, undefined, []), { code: 'PRECONDITION_FAILED' });
  }
  await assert.rejects(blocked.startWebhookReceiver(), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(fs.readdirSync(root), before);
});

test('ledger, cleanup policy and recycle actions round trip through the on-disk Desktop formats', async t => {
  const { root, ops, options } = fixture(t);
  const fresh = () => assembleWorktreeAutomation(options).operations;
  const record = { dataOwnerId: 'A', deviceId: 'device', sessionId: 'session', createdAt: Date.now(), phase: 'reserved', recoveryKey: 'recovery-key-111111' };
  assert.deepEqual(await ops['remote-precreated-worktree-ledger:register'](record), { persisted: true });
  assert.deepEqual(await fresh()['remote-precreated-worktree-ledger:list'](), { records: [record], storageReadable: true });
  assert.deepEqual(await ops['remote-precreated-worktree-ledger:forget'](record), { persisted: true });
  assert.deepEqual((await fresh()['remote-precreated-worktree-ledger:list']()).records, []);
  await ops['worktree:set-auto-cleanup-policy']({ enabled: false, idleDays: 14 });
  assert.deepEqual(await fresh()['worktree:get-auto-cleanup-policy'](), { enabled: false, idleDays: 14, customized: true, deleteMergedBranches: true });
  execFileSync('git', ['-C', root, 'init', '-q']);
  const outcome = await ops['worktree:cleanup-idle']({ baseRepo: root, paths: [root], force: true });
  assert.equal(outcome.results[0]?.skippedReason, 'not-managed');
  await assert.rejects(ops['worktree:provisioning:retry']('session'), { code: 'PRECONDITION_FAILED' });
  const candidate = await newRecycleRecord({ sessionId: 's', name: 'work', path: path.join(root, 'work'), baseRepo: root,
    branch: 'feature', sourceBranch: 'main', createdAt: new Date().toISOString() });
  await writeRecycleRecord(candidate);
  await ops['worktree-recycle:control']({ id: candidate.id, generation: candidate.generation, action: 'keep' });
  const [kept] = await fresh()['worktree-recycle:list']();
  assert.equal(kept?.state, 'kept');
  assert.equal(kept?.reason, 'kept');
});

test('recycle control preserves the retired lease error and leaves the journal unchanged', async t => {
  const { root, ops, controls } = fixture(t);
  const record = await newRecycleRecord({ sessionId: 'session', name: 'work', path: path.join(root, 'work'), baseRepo: root,
    branch: 'feature', sourceBranch: 'main', createdAt: new Date().toISOString() });
  await writeRecycleRecord(record);
  const journal = recycleJournalRoot();
  const file = path.join(journal, record.id + '.json');
  const before = fs.readFileSync(file, 'utf8');
  const action = { id: record.id, generation: record.generation, action: 'keep' };
  controls.onCheck = () => {
    if (fs.readdirSync(journal).some(name => name.startsWith(record.id + '.json.') && name.endsWith('.tmp'))) {
      controls.current = false;
    }
  };
  await assert.rejects(ops['worktree-recycle:control'](action), { message: 'retired lease' });
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(journal), [path.basename(file)]);

  controls.onCheck = () => {};
  controls.current = true;
  const rename = fs.promises.rename;
  t.mock.method(fs.promises, 'rename', async (...args: Parameters<typeof rename>) => {
    await rename(...args);
    if (args[1] === file) controls.current = false;
  });
  await ops['worktree-recycle:control'](action);
  assert.equal(controls.current, false);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).retryPolicy.state, 'kept');
});

test('Host worktree ledger and policy read backup-only files without restoring them', async t => {
  const { root, ops, options } = fixture(t);
  const record = { dataOwnerId: 'A', deviceId: 'device', sessionId: 'session', createdAt: Date.now(), phase: 'reserved', recoveryKey: 'recovery-key-111111' };
  const ledger = path.join(root, 'remote-precreated-worktree-ledger', 'remote-precreated-worktree-ledger.json');
  const policy = path.join(root, 'worktree-cleanup-policy.json');
  await ops['remote-precreated-worktree-ledger:register'](record);
  await ops['worktree:set-auto-cleanup-policy']({ enabled: false, idleDays: 14 });
  const files = [ledger, policy].map(file => {
    const backup = file + '.bak';
    const original = fs.readFileSync(file, 'utf8');
    fs.renameSync(file, backup);
    return { file, backup, original };
  });
  const fresh = assembleWorktreeAutomation(options).operations;
  assert.deepEqual(await fresh['remote-precreated-worktree-ledger:list'](), { records: [record], storageReadable: true });
  assert.deepEqual(await fresh['worktree:get-auto-cleanup-policy'](), { enabled: false, idleDays: 14, customized: true, deleteMergedBranches: true });
  for (const { file, backup, original } of files) {
    assert.equal(fs.existsSync(file), false, file);
    assert.equal(fs.readFileSync(backup, 'utf8'), original);
  }
});

for (const target of ['webhook-status', 'webhook-account', 'recycle-list', 'tidy-status'] as const) {
  test('Host rejects a ' + target + ' read whose lease retires while waiting', async t => {
    const { root, ops, service, controls } = fixture(t);
    const reading = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    async function pause() {
      reading.resolve();
      await proceed.promise;
    }
    let query: () => Promise<unknown>;
    if (target === 'webhook-status') {
      await service.startWebhookReceiver();
      t.mock.method(ScheduleWebhookCore.prototype, 'refreshStatus', pause);
      query = () => ops['maker:schedule:webhook-status']('missing');
    } else if (target === 'webhook-account') {
      await service.startWebhookReceiver();
      t.mock.method(ScheduleWebhookCore.prototype, 'accountOverview', async () => {
        await pause();
        return { used: 0, limit: 1, endpoints: [] };
      });
      query = ops['maker:schedule:webhook-account'];
    } else if (target === 'recycle-list') {
      const readdir = fs.promises.readdir;
      t.mock.method(fs.promises, 'readdir', async (...args: Parameters<typeof readdir>) => {
        if (args[0] === recycleJournalRoot()) await pause();
        return readdir(...args);
      });
      query = ops['worktree-recycle:list'];
    } else {
      const readFile = fs.promises.readFile;
      t.mock.method(fs.promises, 'readFile', async (...args: Parameters<typeof readFile>) => {
        if (args[0] === path.join(root, GLOBAL_MEMORY_TIDY_STATE_FILE)) await pause();
        return readFile(...args);
      });
      query = ops['maker:memory:tidy-status'];
    }
    const pending = query();
    await Promise.race([reading.promise, pending.then(() => assert.fail('query finished before the read barrier'))]);
    controls.current = false;
    proceed.resolve();
    await assert.rejects(pending, /retired lease/);
    controls.current = true;
    await query();
  });
}

test('real scheduler reads SQLite, binds loopback and refuses a secret whose lease retires during encryption', async t => {
  const { root, sqlite, ops, service, controls } = fixture(t);
  sqlite.prepare('INSERT INTO schedules (id, name, status, webhook_trigger) VALUES (?, ?, ?, ?)').run('job', 'test', 'active', JSON.stringify({ endpointId: 'endpoint' }));
  await Promise.all([service.startWebhookReceiver(), service.startWebhookReceiver()]);
  assert.equal(await ops['maker:schedule:webhook-receiver'](), 'local');
  const status = await ops['maker:schedule:webhook-status']('job');
  assert.ok(status?.url);
  assert.equal(new URL(status.url).hostname, '127.0.0.1');
  const secretFile = path.join(root, 'schedule-webhooks', 'secrets', 'endpoint.enc');
  await ops['maker:schedule:webhook-set-secret']('job', 'first-fixture-secret');
  const original = fs.readFileSync(secretFile, 'utf8');
  assert.equal(Buffer.from(original, 'base64').toString(), 'fixture:first-fixture-secret');
  controls.onEncrypt = () => { controls.current = false; };
  await assert.rejects(ops['maker:schedule:webhook-set-secret']('job', 'other-fixture-secret'), /retired lease/);
  assert.equal(fs.readFileSync(secretFile, 'utf8'), original);
  controls.current = true;
  await assert.rejects(ops['maker:schedule:webhook-account'](), /WEBHOOK_ACCOUNT_REQUIRED/);
  await assert.rejects(ops['maker:schedule:webhook-restore']('missing'), { code: 'NOT_FOUND' });
  await assert.rejects(ops['maker:schedule:webhook-release']('invalid'), { code: 'INVALID_PARAMS' });
  await assert.rejects(ops['maker:schedule:webhook-rotate-url']('job'), /WEBHOOK_ACCOUNT_REQUIRED/);
  await service.stopWebhookReceiver();
  assert.equal(await ops['maker:schedule:webhook-receiver'](), 'unavailable');
});

test('tidy uses the account database and only publishes prepared state while its lease is current', async t => {
  const { root, sqlite, ops, controls } = fixture(t);
  sqlite.exec("INSERT INTO bot_session_links (bot_id, session_id) VALUES ('bot', 's')");
  const insert = sqlite.prepare("INSERT INTO messages (id, session_id, created_at, role, content, agent_meta) VALUES (?, 's', 1, 'user', 'hello', ?)");
  insert.run('human', null);
  insert.run('auto', '{"autoResume":true}');
  assert.equal(await countHumanMessagesSince('bot', 0, 2), 1);
  await ops['maker:memory:tidy-set-cadence']('monthly');
  assert.equal((await ops['maker:memory:tidy-status']()).cadence, 'monthly');
  await ops['maker:memory:tidy-run']();
  const state = path.join(root, GLOBAL_MEMORY_TIDY_STATE_FILE);
  const before = fs.readFileSync(state, 'utf8');
  controls.onCheck = () => {
    if (fs.readdirSync(root).some(name => name.startsWith(GLOBAL_MEMORY_TIDY_STATE_FILE + '.') && name.endsWith('.tmp'))) controls.current = false;
  };
  await assert.rejects(ops['maker:memory:tidy-set-cadence']('off'), /retired lease/);
  assert.equal(fs.readFileSync(state, 'utf8'), before);
  assert.ok(!fs.readdirSync(root).some(name => name.endsWith('.tmp')));
  controls.current = true;
  await assert.rejects(ops['maker:memory:reset']('pi'), { code: 'INVALID_PARAMS' });
  assert.deepEqual(await ops['maker:memory:reset']('codex'), { removedEntries: 1 });
});

test('tidy checks admission at dispatch and cleans up the created session without the retired request lease', async () => {
  const preparation = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let current = true;
  const lifecycle: string[] = [];
  const session = {
    id: 'tidy-fixture',
    onEvent: () => () => {},
    send: async (_message: unknown, opts?: Parameters<Session['send']>[1]) => {
      preparation.resolve();
      await resume.promise;
      opts?.onDispatching?.();
      assert.fail('provider dispatch after retirement');
    },
  } as Pick<Session, 'id' | 'onEvent' | 'send'> as Session;
  const turn = executeGlobalTidyPrompt({
    getMaker: () => ({ createSession: async () => session, closeSession: async () => { lifecycle.push('close'); } }),
    resolveRoute: async () => ({ agentKind: 'codex', model: 'fixture' }),
    hide: async () => { lifecycle.push('hide'); },
    archive: async () => { lifecycle.push('archive'); },
    warn: message => assert.fail(message),
    assertCurrent() { if (!current) throw new Error('retired request'); },
    assertCleanupCurrent() {},
  }, { prompt: 'tidy', workingDir: os.tmpdir(), extraDirs: [], writableDirs: [] });
  await preparation.promise;
  current = false;
  resume.resolve();
  assert.deepEqual(await turn, { ok: false, output: 'retired request', sessionId: session.id });
  assert.deepEqual(lifecycle, ['hide', 'close', 'archive']);
});

test('a lease retired during provisioning lookup cannot delete a pending retry record', async t => {
  const { root, options, controls } = fixture(t);
  const file = path.join(root, 'worktree-provisioning.json');
  const previous = JSON.stringify({ version: 1, entries: [{ sessionId: 'task', baseRepo: root, workingDir: root,
    ownerScopeKey: 'A', status: 'failed', startedAt: Date.now() }] });
  fs.writeFileSync(file, previous);
  const reading = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const token = {};
  const provisioning = createHandoffProvisioningService({
    getUserDataDir: () => root, getOwnerScopeKey: () => 'A', captureOwnerToken: () => token, isOwnerTokenCurrent: value => value === token,
    readSessionLifecycle: async () => { reading.resolve(); await resume.promise; return { state: 'terminal' }; },
    bindWorktreeToSession: async () => assert.fail(), setProvisioningLock() {}, createWorktree: async () => assert.fail(),
    discardOrphanWorktree: async () => assert.fail(), isQueueBusy: async () => false,
  });
  const { operations } = assembleWorktreeAutomation({ ...options, worktrees: { ...options.worktrees, getProvisioning: () => provisioning } });
  const pending = operations['worktree:provisioning:retry'](' task ');
  await reading.promise;
  controls.current = false;
  resume.resolve();
  await assert.rejects(pending, /retired lease/);
  assert.equal(fs.readFileSync(file, 'utf8'), previous);
  controls.current = true;
  assert.deepEqual((await operations['worktree:provisioning:retry']('task')).ok, false);
  assert.ok(!fs.existsSync(file));
});

test('a cloud release checks the request lease after token lookup before sending the actual HTTP request', async t => {
  const { options } = fixture(t);
  const requests: string[] = [];
  const http = createServer((req, res) => { requests.push(req.method + ' ' + req.url); res.writeHead(204).end(); });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections(); }));
  const address = http.address();
  assert.ok(address && typeof address === 'object');
  let url = '';
  let current = true;
  const reading = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const service = assembleWorktreeAutomation({
    ...options,
    admission: { withLease: (_, work) => work({ assertCurrent() { if (!current) throw new Error('retired lease'); } }) },
    webhooks: { ...options.webhooks, options: { remote: {
      baseUrl: () => url, isSignedIn: () => true, logger: {}, fetch,
      getAccessToken: async () => { reading.resolve(); await resume.promise; return 'fixture'; },
      refreshAccessToken: async () => false, socketOptions: async () => ({}),
    } } },
  });
  t.after(() => service.stopWebhookReceiver());
  await service.startWebhookReceiver();
  url = 'http://127.0.0.1:' + address.port;
  const pending = service.operations['maker:schedule:webhook-release']('whk_endpoint');
  await reading.promise;
  current = false;
  resume.resolve();
  await assert.rejects(pending, /retired lease/);
  assert.deepEqual(requests, []);
  current = true;
  await service.operations['maker:schedule:webhook-release']('whk_endpoint');
  assert.deepEqual(requests, ['DELETE /api/v1/account/endpoints/whk_endpoint']);
});

for (const lease of ['request', 'receiver'] as const) {
  test(`a cloud release rechecks the ${lease} lease at dispatch after proxy resolution`, async context => {
    const { options, controls } = fixture(context);
    const resolvingProxy = Promise.withResolvers<void>();
    const proxyResolved = Promise.withResolvers<void>();
    const dispatch = context.mock.fn(async () => new Response(null, { status: 204 }));
    let requestCurrent = true;
    let url = '';
    const service = assembleWorktreeAutomation({
      ...options,
      admission: { withLease: (_, work) => work({ assertCurrent() {
        if (!requestCurrent) throw new Error('retired lease');
      } }) },
      webhooks: { ...options.webhooks, options: { remote: {
        baseUrl: () => url, isSignedIn: () => true, logger: {},
        getAccessToken: async () => 'fixture',
        refreshAccessToken: async () => false, socketOptions: async () => ({}),
        fetch: async (_input, _init, beforeDispatch) => {
          resolvingProxy.resolve();
          await proxyResolved.promise;
          beforeDispatch?.();
          return dispatch();
        },
      } } },
    });
    context.after(() => service.stopWebhookReceiver());
    await service.startWebhookReceiver();
    url = 'http://127.0.0.1:1';
    const pending = service.operations['maker:schedule:webhook-release']('whk_endpoint');
    await resolvingProxy.promise;
    if (lease === 'request') requestCurrent = false;
    else controls.current = false;
    proxyResolved.resolve();
    await assert.rejects(pending, /retired lease/);
    assert.equal(dispatch.mock.callCount(), 0);

    requestCurrent = true;
    controls.current = true;
    await service.operations['maker:schedule:webhook-release']('whk_endpoint');
    assert.equal(dispatch.mock.callCount(), 1);
  });
}

test('webhook reconciliation retries with the receiver lease after the management request lease ends', { timeout: 5_000 }, async t => {
  const { options } = fixture(t);
  let requestCurrent = true;
  let failNext = false;
  const calls: string[] = [];
  const service = assembleWorktreeAutomation({
    ...options,
    admission: { withLease: (key, work) => work({ assertCurrent() {
      if (key === 'maker:schedule:webhook-release' && !requestCurrent) throw new Error('retired release request');
    } }) },
    webhooks: { ...options.webhooks, options: { remote: {
      baseUrl: () => 'http://127.0.0.1:1', isSignedIn: () => true, logger: {},
      fetch: async (input, init) => {
        const url = String(input);
        if (init?.method === 'DELETE') return new Response(null, { status: 204 });
        calls.push(new URL(url).pathname);
        if (failNext) {
          failNext = false;
          return new Response(null, { status: 503 });
        }
        return Response.json(url.endsWith('/released') ? { released: [] } : { endpoints: [] });
      },
      getAccessToken: async () => 'fixture', refreshAccessToken: async () => false, socketOptions: async () => ({}),
    } } },
  });
  t.after(() => service.stopWebhookReceiver());
  await service.startWebhookReceiver();
  const retried = Promise.withResolvers<void>();
  const setRealTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, delay?: number) => {
    if (delay === undefined || delay < 48_000 || delay > 60_000) return setRealTimeout(callback, delay);
    const timer = setRealTimeout(() => {
      callback();
      setImmediate(retried.resolve);
    });
    timer.unref = () => timer;
    return timer;
  });
  calls.length = 0;
  failNext = true;
  await service.operations['maker:schedule:webhook-release']('whk_endpoint');
  assert.equal(calls.length, 1);
  requestCurrent = false;
  await retried.promise;
  assert.deepEqual(calls.slice(0, 2), ['/api/v1/endpoints', '/api/v1/endpoints']);
});

test('retiring the startup lease during the schedule scan prevents cloud requests and preserves orphan secrets', async t => {
  const { root, options } = fixture(t);
  const orphan = path.join(root, 'schedule-webhooks', 'secrets', 'orphan.enc');
  fs.mkdirSync(path.dirname(orphan), { recursive: true });
  fs.writeFileSync(orphan, 'encrypted fixture');
  const scanned = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const scheduler = options.webhooks.scheduler;
  const list = scheduler.list.bind(scheduler);
  t.mock.method(scheduler, 'list', async (...args: Parameters<typeof list>) => {
    const schedules = await list(...args);
    scanned.resolve();
    await resume.promise;
    return schedules;
  });
  const calls: string[] = [];
  let startupCurrent = true;
  const service = assembleWorktreeAutomation({
    ...options,
    admission: { withLease: (key, work) => work({ assertCurrent() {
      if (key === 'schedule-webhooks:start-receiver' && !startupCurrent) throw new Error('startup retired');
    } }) },
    webhooks: { ...options.webhooks, options: { remote: {
      baseUrl: () => 'http://127.0.0.1:1', isSignedIn: () => true, logger: {},
      fetch: async url => { calls.push(String(url)); return Response.json({ endpoints: [] }); },
      getAccessToken: async () => 'fixture', refreshAccessToken: async () => false, socketOptions: async () => ({}),
    } } },
  });
  t.after(() => service.stopWebhookReceiver());
  const pending = service.startWebhookReceiver();
  await scanned.promise;
  startupCurrent = false;
  resume.resolve();
  await assert.rejects(pending, /startup retired/);
  assert.equal(calls.length, 0);
  assert.equal(fs.readFileSync(orphan, 'utf8'), 'encrypted fixture');
  startupCurrent = true;
  await service.startWebhookReceiver();
  assert.ok(calls.length > 0);
  assert.equal(fs.existsSync(orphan), false);
  startupCurrent = false;
  await service.operations['maker:schedule:webhook-release']('whk_endpoint');
  assert.equal(calls.filter(url => url.endsWith('/endpoints/whk_endpoint')).length, 1);
});

test('Claude reset checks admission after enumerating project memory before recursive deletion', async t => {
  const { root, options, controls } = fixture(t);
  t.mock.method(os, 'homedir', () => root);
  const memory = path.join(root, '.claude', 'projects', 'fixture', 'memory');
  fs.mkdirSync(memory, { recursive: true });
  const note = path.join(memory, 'note.md');
  fs.writeFileSync(note, 'retained');
  let retireAfterScan = true;
  const logger = {
    trace() {}, debug() {}, warn() {}, error() {}, fatal() {}, child() { return this; },
    info(message: string) { if (retireAfterScan && message === 'resetMemory ▶') controls.current = false; },
  };
  const agent = new ClaudeCodeAgent({ logger, runtimeConfig: {}, binaryPath: process.execPath, auth: {
    getState: async () => ({ authenticated: true }), triggerLogin: async () => ({ authenticated: true }),
    logout: async () => {}, getAuthEnv: async () => ({}),
  } });
  const maker = new Maker({ logger, agents: { 'claude-code': agent }, storage: new OwnerSessionStorage({ db: getDbClient }) });
  const { operations } = assembleWorktreeAutomation({ ...options, memory: { ...options.memory, getMaker: () => maker } });
  await assert.rejects(operations['maker:memory:reset']('claude-code'), /retired lease/);
  assert.equal(fs.readFileSync(note, 'utf8'), 'retained');
  retireAfterScan = false;
  controls.current = true;
  await operations['maker:memory:reset']('claude-code');
  assert.equal(fs.existsSync(memory), false);
});
