import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { getTableColumns } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { Scheduler } from '@cindy/maker-scheduler';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { createDrizzleProxy } from '../../../desktop/src/main/localDb/client/drizzleProxy.ts';
import * as schema from '../../../desktop/src/main/localDb/schema.ts';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.ts';
import { createImportProjectOperations } from './import-project-operations.ts';

for (const revokeAt of ['prepare', 'preSend', 'directory', 'never']) {
  test('project schedule persists only with current authorization through ' + revokeAt, async t => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-admit-')));
    const project = path.join(dir, 'repo');
    fs.mkdirSync(project);
    const identity = fs.statSync(project, { bigint: true });
    const dbPath = path.join(dir, 'account.db');
    const writer = new Database(dbPath);
    const reader = new Database(dbPath, { readonly: true });
    t.after(() => { reader.close(); writer.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const columns = Object.values(getTableColumns(schema.schedules));
    writer.exec('CREATE TABLE schedules (' + columns.map(c => '"' + c.name + '" ' + c.getSQLType()).join(',') + ')');
    writer.exec('CREATE TABLE schedule_runs (id TEXT, schedule_id TEXT, status TEXT, heartbeat_at INTEGER, fired_at INTEGER, finished_at INTEGER, error_msg TEXT)');
    writer.exec("INSERT INTO schedule_runs (id, schedule_id, status, fired_at) VALUES ('stale', 'daily', 'running', 1)");
    writer.exec('CREATE TABLE sessions (id TEXT, agent_kind TEXT, source TEXT, status TEXT, working_dir TEXT, project_dir TEXT, remote_host_id TEXT)');
    writer.exec('CREATE TABLE project_automation_consents (working_dir TEXT PRIMARY KEY, consented_at INTEGER, config_hash TEXT)');
    const client = createDbClientForHandle({ db: writer, drizzle: drizzle(writer, { schema }) });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let valid = true;
    client.drizzleWithPreSend = guard => createDrizzleProxy({
      async send<T>(op: string, payload: { sql: string; params: unknown[] }) {
        if (op === 'run' && payload.sql.startsWith('insert into "schedules"') && revokeAt === 'preSend') {
          entered.resolve();
          await release.promise;
        }
        guard();
        const stmt = writer.prepare(payload.sql);
        if (op === 'rawAll') return stmt.raw().all(...payload.params) as T;
        assert.equal(op, 'run');
        return stmt.run(...payload.params) as T;
      },
    });
    const ops = createImportProjectOperations({
      profileDir: dir, lockRoot: dir,
      capture() {
        const check = () => { if (!valid) throw Error('withdrawn'); };
        return { client, lease: { profile: dir, assertCurrent: check, assertReply: check } };
      },
      pin: directory => ({ identity: String(identity.ino), assertCurrent() {
        const actual = fs.statSync(directory, { bigint: true });
        if (actual.ino !== identity.ino || actual.dev !== identity.dev) throw Error('directory changed');
      }, pathFor: value => value, close() {} }),
    });
    const storage = ops.createStorage(() => {}, { async prepare() {
      if (revokeAt !== 'preSend') {
        entered.resolve();
        await release.promise;
      }
      return async () => {};
    } });
    const scheduler = new Scheduler({ storage, runner: { async fire() { throw Error('unexpected scheduled run'); } } });
    await scheduler.start();
    await scheduler.stop();
    assert.equal(reader.prepare('SELECT status FROM schedule_runs').pluck().get(), 'interrupted');
    const loader = ops.projectAutomation({ storage, scheduler, logger: {} });
    const job = loader.upsertSchedule(project, { id: 'daily', name: 'Daily', prompt: 'test', manual: true, cronExpr: '0 1 * * *' });
    await Promise.race([entered.promise, job.then(() => { throw Error('storage barrier missed'); })]);
    const success = revokeAt === 'never';
    valid = success || revokeAt === 'directory';
    const configuration = path.join(project, '.cindy', 'automations', 'schedules.json');
    if (revokeAt === 'directory') {
      fs.renameSync(project, project + '.old');
      fs.mkdirSync(path.dirname(configuration), { recursive: true });
      fs.writeFileSync(configuration, 'replacement');
    }
    release.resolve();
    if (success) {
      assert.equal((await job).inserted, 1);
      assert.deepEqual(await loader.pendingImports(), []);
      const consent = () => reader.prepare('SELECT config_hash,consented_at FROM project_automation_consents').all();
      const recorded = consent();
      assert.equal(recorded.length, 1);
      const saved = fs.readFileSync(configuration);
      await ops.drain();
      await assert.rejects(async () => loader.pendingImports(), /unavailable/);
      assert.deepEqual(consent(), recorded);
      assert.deepEqual(fs.readFileSync(configuration), saved);
    } else {
      await assert.rejects(job, revokeAt === 'directory' ? /directory changed/ : /withdrawn/);
      if (revokeAt === 'directory') assert.equal(fs.readFileSync(configuration, 'utf8'), 'replacement');
      else assert.equal(fs.existsSync(configuration), false);
      await ops.drain();
    }
    const count = reader.prepare('SELECT count(*) FROM schedules').pluck().get();
    assert.equal(count, success ? 1 : 0);
    t.diagnostic('independent SQLite schedule count = ' + count);
  });
}

test('imported PR references keep historical links and check admission at database dispatch', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'import-pr-db-'));
  const file = path.join(dir, 'owner.db');
  const raw = new Database(file);
  const reader = new Database(file, { readonly: true });
  const db = drizzle(raw, { schema });
  const client = createDbClientForHandle({ db: raw, drizzle: db });
  const { getTableConfig } = await import('drizzle-orm/sqlite-core');
  const { recordPrRefsForImportedMessages } = await import('../../../desktop/src/main/git-context/prRefsStore.ts');
  const { setCurrentDbClient, clearCurrentDbClient } = await import('../../../desktop/src/main/localDb/client/current.ts');
  t.after(() => { clearCurrentDbClient(client); reader.close(); raw.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  setCurrentDbClient(client, 'test-owner');
  for (const table of [schema.sessions, schema.messages, schema.sessionPrRefs, schema.ghostCards]) {
    const { name, columns } = getTableConfig(table);
    raw.exec('CREATE TABLE "' + name + '" (' + columns.map(c => '"' + c.name + '" ' + c.getSQLType()).join(',') + ')');
  }
  raw.exec('CREATE UNIQUE INDEX pr_identity ON session_pr_refs(session_id,provider,host,owner,repo,pr_number)');
  db.insert(schema.sessions).values({ id: 's', title: 'fixture', createdAt: 1, updatedAt: 1 }).run();
  const message = (n: number) => db.insert(schema.messages).values({
    id: String(n), clientId: String(n), sessionId: 's', role: 'assistant',
    content: JSON.stringify('https://github.com/example/repo/pull/' + n), createdAt: n,
  }).run();
  message(1);
  await recordPrRefsForImportedMessages('s');
  raw.exec('UPDATE messages SET rewind_at=2');
  message(2);
  let current = true;
  const exec = client.exec.bind(client);
  client.exec = (sql, args, preSend) => { current = false; return exec(sql, args, preSend); };
  const request = { dbClient: client, preSend() { if (!current) throw Error('withdrawn'); } };
  const links = () => reader.prepare('SELECT pr_number FROM session_pr_refs ORDER BY pr_number').pluck().all();
  await assert.rejects(recordPrRefsForImportedMessages('s', request), /withdrawn/);
  assert.deepEqual(links(), [1]);
  current = true;
  client.exec = exec;
  await recordPrRefsForImportedMessages('s', request);
  assert.deepEqual(links(), [1, 2]);
});

for (const mode of ['retire', 'complete', 'resume', 'cancel-before-abort', 'cancel-during-abort', 'cancel-requeued', 'cancel-requeued-and-revoke']) test('two real import workers complete before resource release (' + mode + ')', async t => {
  const retire = mode === 'retire';
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'session-owner-')));
  const dbFile = path.join(root, 'account.db');
  const raw = new Database(dbFile);
  const reader = new Database(dbFile, { readonly: true });
  const client = createDbClientForHandle({ db: raw, drizzle: drizzle(raw, { schema }) });
  const { getTableConfig } = await import('drizzle-orm/sqlite-core');
  const { configureUserDataDir } = await import('../../../desktop/src/main/userDataPath.ts');
  const { commitVolatileAppSession } = await import('../../../desktop/src/main/appSessionState.ts');
  const { setCurrentDbClient, clearCurrentDbClient } = await import('../../../desktop/src/main/localDb/client/current.ts');
  const { geminiAdapter } = await import('../../../desktop/src/main/session-import/sources/gemini.ts');
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', 'first');
  setCurrentDbClient(client, 'first');
  t.after(() => { clearCurrentDbClient(client); reader.close(); raw.close(); fs.rmSync(root, { recursive: true, force: true }); });
  for (const table of [schema.sessions, schema.messages, schema.sessionImports, schema.sessionPrRefs, schema.ghostCards]) {
    const { name, columns } = getTableConfig(table);
    raw.exec('CREATE TABLE "' + name + '" (' + columns.map(c => '"' + c.name + '" ' + c.getSQLType() + (c.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
  }
  raw.exec('CREATE UNIQUE INDEX msgs ON messages(session_id,client_id)');
  const dir = path.join(root, '.gemini', 'tmp', 'example', 'chats');
  fs.mkdirSync(dir, { recursive: true });
  for (const id of ['first', 'second']) fs.writeFileSync(path.join(dir, 'session-' + id + '.json'),
    JSON.stringify({ sessionId: id, messages: [{ id: 'q', type: 'user', content: 'Hello' }] }));
  let starting = false;
  let workersReturned = 0;
  const closedAfter: number[] = [];
  const closed = Promise.withResolvers<void>();
  const recoveryClosed = Promise.withResolvers<void>();
  let generation = 0;
  const ops = createImportProjectOperations({
    profileDir: root, lockRoot: root, capture() {
      const admitted = generation;
      const check = () => { if (admitted !== generation) throw Error('withdrawn'); };
      return { client, lease: { profile: root, assertCurrent: check, assertReply: check } };
    },
    pin: () => {
      const jobResource = starting;
      const recoveryResource = scanPause !== undefined;
      return {
        identity: root, assertCurrent() {},
        pathFor(file) {
          if (!file.startsWith(root + path.sep)) throw Error('outside fixture');
          return file;
        },
        close() {
          if (jobResource) { closedAfter.push(workersReturned); closed.resolve(); }
          if (recoveryResource) recoveryClosed.resolve();
        },
      };
    },
  });
  let scanPause: { entered(): void; wait: Promise<void> } | undefined;
  const adapter = { ...geminiAdapter, async list(ctx: Parameters<typeof geminiAdapter.list>[0]) {
    if (scanPause) { scanPause.entered(); await scanPause.wait; }
    return geminiAdapter.list(ctx);
  } };
  const finished = Promise.withResolvers<void>();
  let count = 0;
  const started = Promise.withResolvers<void>();
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const imports = ops.sessionImport({
    scanPaths: () => ({ userData: root, appData: root, dialogues: [], homeDir: root }),
    async resolveRoute() {
      const i = count++;
      if (count === 2) started.resolve();
      await gates[i]?.promise;
      workersReturned++;
      return { agentKind: 'cc', model: 'test', providerId: null, effort: 'high', permissionMode: 'ask' };
    },
    sessionCreated() {}, sendProgress(view) { if (view.status === 'done') finished.resolve(); },
    async media() { throw Error('unexpected media'); }, async codex() { throw Error('unexpected Codex'); },
    async modelProvider() { return 'test'; },
  }, process.execPath, root, [adapter]);
  const resetEpoch = () => setCurrentDbClient(client, 'first');
  if (mode === 'complete') {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    scanPause = { entered: entered.resolve, wait: release.promise };
    const stale = imports.scan(true);
    await entered.promise;
    clearCurrentDbClient(client);
    resetEpoch();
    release.resolve();
    await assert.rejects(stale, /changed/);
    scanPause = undefined;
  }
  const scan = await imports.scan();
  assert.equal(scan.candidates.length, 2);
  starting = true;
  const job = await imports.start(scan.candidates.map(c => c.key));
  starting = false;
  await started.promise;
  assert.equal((await imports.status(job.requestId))?.requestId, job.requestId);
  let drained = false;
  if (mode === 'cancel-requeued' || mode === 'cancel-requeued-and-revoke') {
    const pendingCommits = Promise.withResolvers<void>();
    const releaseCommits = Promise.withResolvers<void>();
    const tx = client.tx.bind(client);
    let commits = 0;
    client.tx = (async (name: string, args: unknown, transferList?: unknown[], preSend?: () => void) => {
      if (name === 'sessionImport.execute' && (args as { action: string }).action === 'commit') {
        if (++commits === 2) pendingCommits.resolve();
        await releaseCommits.promise;
      }
      return tx(name, args, transferList, preSend);
    }) as typeof client.tx;
    gates.forEach(gate => gate.resolve());
    await pendingCommits.promise;
    const receipt = path.join(root, fs.readdirSync(root, { recursive: true, encoding: 'utf8' })
      .find(file => path.basename(file) === job.requestId + '.json')!);
    const sessionIds = job.items.map(item => item.sessionId).sort();
    assert.equal(reader.prepare('SELECT count(*) FROM sessions WHERE hidden_at IS NOT NULL').pluck().get(), 2);
    fs.writeFileSync(receipt, JSON.stringify({ keys: job.items.map(item => item.key), view: job }));
    generation++;
    releaseCommits.resolve();
    await closed.promise;
    client.tx = tx;

    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const { invalidateImportScan } = await import('../../../desktop/src/main/session-import/scan.ts');
    invalidateImportScan();
    scanPause = { entered: entered.resolve, wait: release.promise };
    const scanResult = imports.scan().then(() => null, (error: unknown) => error);
    try {
      await entered.promise;
      const recovered = await imports.status(job.requestId);
      const revoke = mode === 'cancel-requeued-and-revoke';
      assert.deepEqual(recovered?.items.map(item => item.status), ['queued', 'queued']);
      assert.deepEqual(recovered.items.map(item => item.sessionId).sort(), sessionIds);
      assert.equal(await imports.cancel(job.requestId), true);
      if (revoke) generation++;
      release.resolve();
      const scanError = await scanResult;
      if (revoke) assert.match(String(scanError), /withdrawn/);
      else assert.equal(scanError, null);
      await recoveryClosed.promise;
      if (revoke) await imports.scan();
      const cancelled = await imports.status(job.requestId);
      assert.equal(cancelled?.status, 'cancelled');
      assert.deepEqual(cancelled.items.map(item => [item.status, item.sessionId]), [['cancelled', null], ['cancelled', null]]);
      assert.equal(JSON.parse(fs.readFileSync(receipt, 'utf8')).abandoned, undefined);
      assert.equal(count, 2);
    } finally {
      release.resolve();
      scanPause = undefined;
      await scanResult;
      await recoveryClosed.promise;
    }
  } else if (mode === 'resume') {
    const commitEntered = Promise.withResolvers<void>();
    const commitRelease = Promise.withResolvers<void>();
    const tx = client.tx.bind(client);
    client.tx = (async (name: string, args: unknown, transferList?: unknown[], preSend?: () => void) => {
      if (name === 'sessionImport.execute' && (args as { action: string }).action === 'commit') {
        commitEntered.resolve();
        await commitRelease.promise;
      }
      return tx(name, args, transferList, preSend);
    }) as typeof client.tx;
    gates.forEach(gate => gate.resolve());
    await commitEntered.promise;
    generation++;
    commitRelease.resolve();
    await closed.promise;
    assert.equal(job.status, 'running');
    assert.ok(job.items.every(item => item.status === 'queued'));
    assert.equal(reader.prepare('SELECT count(*) FROM sessions WHERE hidden_at IS NULL').pluck().get(), 0);
    client.tx = tx;
    await imports.scan();
    await finished.promise;
    const recovered = await imports.status(job.requestId);
    assert.deepEqual(recovered?.items.map(item => item.status), ['ready', 'ready']);
    assert.equal(reader.prepare('SELECT count(*) FROM sessions WHERE hidden_at IS NULL').pluck().get(), 2);
  } else if (mode === 'cancel-before-abort' || mode === 'cancel-during-abort') {
    const tx = client.tx.bind(client);
    const abortEntered = Promise.withResolvers<void>();
    const abortRelease = Promise.withResolvers<void>();
    let aborts = 0;
    if (mode === 'cancel-during-abort') {
      client.tx = (async (name: string, args: unknown, transferList?: unknown[], preSend?: () => void) => {
        if (name === 'sessionImport.execute') {
          const { action } = args as { action: string };
          if (action === 'messages') throw Error('message write interrupted');
          if (action === 'abort') {
            if (++aborts === 2) abortEntered.resolve();
            await abortRelease.promise;
          }
        }
        return tx(name, args, transferList, preSend);
      }) as typeof client.tx;
      gates.forEach(gate => gate.resolve());
      await abortEntered.promise;
    }
    const cancelled = await imports.cancel(job.requestId);
    generation++;
    gates.forEach(gate => gate.resolve());
    abortRelease.resolve();
    await closed.promise;
    client.tx = tx;
    assert.equal(cancelled, true);
    await imports.scan();
    const recovered = await imports.status(job.requestId);
    assert.equal(recovered?.status, 'cancelled');
    assert.deepEqual(recovered.items.map(item => item.status), ['cancelled', 'cancelled']);
    assert.equal(count, 2);
    assert.equal(reader.prepare('SELECT count(*) FROM sessions').pluck().get(), 0);
    const receipts = fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(file => path.basename(file) === job.requestId + '.json');
    assert.equal(receipts.length, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, receipts[0]), 'utf8')).abandoned, undefined);
  } else if (!retire) {
    gates.forEach(gate => gate.resolve());
    await finished.promise;
    assert.deepEqual(job.items.map(item => item.status), ['ready', 'ready']);
    await imports.relocate(job.items[0].sessionId!, root);
    const storedDirectory = () => reader.prepare('SELECT working_dir FROM sessions WHERE id=?').pluck().get(job.items[0].sessionId);
    assert.equal(storedDirectory(), normalizeWorkingDirForStorage(root));
    assert.equal(reader.prepare('SELECT count(*) FROM messages WHERE role=?').pluck().get('user'), 2);
    const select = client.queryOne.bind(client);
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    client.queryOne = async <T>(sql: string, args?: unknown[]) => {
      const row = await select<T>(sql, args);
      if (sql.includes('FROM session_imports')) { entered.resolve(); await resume.promise; }
      return row;
    };
    const move = imports.relocate(job.items[0].sessionId!, dir);
    await entered.promise;
    clearCurrentDbClient(client);
    resetEpoch();
    resume.resolve();
    await assert.rejects(move, /changed/);
    assert.equal(storedDirectory(), normalizeWorkingDirForStorage(root));
  } else {
    await assert.rejects(imports.scan(), /Project operation busy/);
    commitVolatileAppSession('cloud', 'other');
    await assert.rejects(imports.cancel(job.requestId), /database changed/);
    setCurrentDbClient(client, 'other');
    assert.equal(await imports.status(job.requestId), null);
    assert.equal(await imports.cancel(job.requestId), false);
  }
  const done = ops.drain().then(() => { drained = true; });
  gates[0].resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  if (retire) assert.equal(drained, false);
  gates[1].resolve();
  await done;
  assert.deepEqual(closedAfter, [2]);
  assert.equal(reader.prepare('SELECT count(*) FROM sessions').pluck().get(), retire || mode.startsWith('cancel-') ? 0 : 2);
  assert.ok(job.requestId);
});

test('checkout and branch sync receipts require live admission before delivery without repeating Git', async t => {
  const { execFileSync } = await import('node:child_process');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-read-')));
  const db = new Database(':memory:');
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  const repo = path.join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=t@example.invalid', 'commit', '--allow-empty', '-qm', 'init']);
  execFileSync('git', ['-C', repo, 'branch', 'feature']);
  let generation = 1, pins = 0, held = false;
  const pin = () => { pins++; return { identity: repo, assertCurrent() {}, pathFor: (p: string) => p, close() {} }; };
  const ops = createImportProjectOperations({ profileDir: root, lockRoot: root, pin, pinGit: pin, capture() {
    const captured = generation;
    const check = () => { if (captured !== generation) throw Error('withdrawn'); };
    return { client, lease: { profile: root, assertCurrent() { check(); if (held) throw Error('held'); }, assertReply: check } };
  } });
  let caller = 'owner';
  const { checkout, sync } = ops.worktree({ assertTrustedAppRendererEvent() {}, isDeviceLinkInvoke: () => false,
    getCallerScope: () => caller, listActivity: async () => [] });
  const lookup = { baseRepo: repo, operationId: '18189a0c-7658-4896-a0ab-142c86718646', action: 'result' };
  const initial = await checkout({}, { baseRepo: repo, action: 'status', branch: 'feature' });
  assert.ok('status' in initial);
  let receipt = await checkout({}, { ...lookup, action: 'switch', expected: initial.status.current, branch: 'feature',
    fingerprint: initial.status.fingerprint, strategy: 'carry' });
  while ('pending' in receipt) receipt = await checkout({}, lookup);
  assert.ok(receipt.receipt);
  assert.equal(execFileSync('git', ['-C', repo, 'branch', '--show-current'], { encoding: 'utf8' }).trim(), 'feature');
  const executions = pins;
  assert.deepEqual(await checkout({}, lookup), receipt);
  held = true;
  assert.deepEqual(await checkout({}, lookup), receipt);
  held = false;
  const late = checkout({}, lookup);
  generation++;
  await assert.rejects(late, /withdrawn/);
  await assert.rejects(checkout({}, lookup), /withdrawn/);
  const syncInput = { baseRepo: repo, branch: 'feature', waitForResult: true };
  const originalTimeout = globalThis.setTimeout;
  let shorten = true;
  const timer = t.mock.method(globalThis, 'setTimeout', (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (shorten && delay === 10_000) { shorten = false; delay = 0; }
    return originalTimeout(callback, delay, ...args);
  });
  const accepted = await sync({}, syncInput);
  timer.mock.restore();
  assert.ok('pending' in accepted);
  const syncLookup = { ...syncInput, operationId: accepted.operationId };
  const synced = await sync({}, syncLookup);
  assert.ok('status' in synced);
  const duringHold = sync({}, syncLookup);
  held = true;
  assert.deepEqual(await duringHold, synced);
  assert.deepEqual(await sync({}, syncLookup), synced);
  assert.throws(() => sync({}, syncInput), /held/);
  held = false;
  const swappedCaller = sync({}, syncLookup);
  caller = 'other';
  await assert.rejects(swappedCaller, /branch-sync:changed/);
  assert.throws(() => sync({}, syncLookup), /branch-sync:changed/);
  caller = 'owner';
  assert.deepEqual(await sync({}, syncLookup), synced);
  const staleSync = sync({}, syncLookup);
  generation++;
  await assert.rejects(staleSync, /withdrawn/);
  assert.throws(() => sync({}, syncLookup), /withdrawn/);
  await ops.drain();
  await assert.rejects(checkout({}, lookup), /unavailable/i);
  assert.equal(pins, executions + 1);
});
