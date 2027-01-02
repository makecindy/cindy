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

for (const revokeAt of ['beforeTemporary', 'beforePublish', ...(process.platform === 'win32' ? [] : ['replaceParent']), 'prepare', 'preSend', 'directory', 'committedHold', 'committedOwner', 'committedLease', 'never']) {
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
        const committed = () => revokeAt.startsWith('committed') &&
          reader.prepare('SELECT count(*) FROM schedules').pluck().get() === 1;
        const assertReply = () => {
          check();
          if (committed() && revokeAt !== 'committedHold') throw Error(revokeAt);
        };
        return { client, lease: { profile: dir, assertReply, assertCurrent() {
          assertReply();
          if (committed()) throw Error('hold advanced');
        } } };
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
    let temporaryWrites = 0;
    let publications = 0;
    const early = ['beforeTemporary', 'beforePublish', 'replaceParent'].includes(revokeAt);
    if (early) {
      const mkdir = fs.promises.mkdir.bind(fs.promises);
      const write = fs.promises.writeFile.bind(fs.promises);
      const rename = fs.promises.rename.bind(fs.promises);
      t.mock.method(fs.promises, 'mkdir', async (...args: Parameters<typeof mkdir>) => {
        const result = await mkdir(...args);
        if (path.basename(String(args[0])) === 'automations' && revokeAt === 'beforeTemporary') valid = false;
        return result;
      });
      t.mock.method(fs.promises, 'writeFile', async (...args: Parameters<typeof write>) => {
        await write(...args);
        if (path.basename(String(args[0])).startsWith('schedules.json.tmp.')) {
          temporaryWrites++;
          if (revokeAt === 'beforePublish') valid = false;
          if (revokeAt === 'replaceParent') {
            const folder = path.join(project, '.cindy', 'automations');
            fs.renameSync(folder, folder + '.old');
            fs.mkdirSync(folder);
          }
        }
      });
      t.mock.method(fs.promises, 'rename', async (...args: Parameters<typeof rename>) => {
        if (path.basename(String(args[1])) === 'schedules.json') publications++;
        return rename(...args);
      });
    }
    const job = loader.upsertSchedule(project, { id: 'daily', name: 'Daily', prompt: 'test', manual: true, cronExpr: '0 1 * * *' });
    if (early) {
      await assert.rejects(job, revokeAt === 'replaceParent' ? /directory changed/ : /withdrawn/);
      assert.deepEqual([temporaryWrites, publications], [revokeAt === 'beforeTemporary' ? 0 : 1, 0]);
      assert.deepEqual(fs.readdirSync(path.join(project, '.cindy', 'automations')), []);
      assert.equal(reader.prepare('SELECT count(*) FROM schedules').pluck().get(), 0);
      await ops.drain();
      return;
    }
    await Promise.race([entered.promise, job.then(() => { throw Error('storage barrier missed'); })]);
    const success = revokeAt === 'never';
    valid = success || revokeAt === 'directory' || revokeAt.startsWith('committed');
    const configuration = path.join(project, '.cindy', 'automations', 'schedules.json');
    if (revokeAt === 'directory') {
      fs.renameSync(project, project + '.old');
      fs.mkdirSync(path.dirname(configuration), { recursive: true });
      fs.writeFileSync(configuration, 'replacement');
    }
    release.resolve();
    if (revokeAt.startsWith('committed')) {
      if (revokeAt === 'committedHold') assert.equal((await job).inserted, 1);
      else await assert.rejects(job, new RegExp(revokeAt));
      assert.equal(JSON.parse(fs.readFileSync(configuration, 'utf8')).schedules[0].id, 'daily');
      await ops.drain();
    } else if (success) {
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
    assert.equal(count, success || revokeAt.startsWith('committed') ? 1 : 0);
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
    allocateDialogueWorkspace: async (sessionId) => path.join(root, 'dialogues', sessionId),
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
  }, undefined, root, [adapter]);
  const resetEpoch = () => setCurrentDbClient(client, 'first');
  if (mode === 'complete') {
    const { ownerScopedUserDataPath } = await import('../../../desktop/src/main/appSessionState.ts');
    const receipt = ownerScopedUserDataPath('session-imports', 'expired.json');
    fs.mkdirSync(path.dirname(receipt), { recursive: true });
    const content = JSON.stringify({ keys: [], abandoned: ['unfinished'], view: {
      requestId: 'expired', status: 'done', items: [], finishedAt: Date.now() - 9 * 86400_000,
    } });
    fs.writeFileSync(receipt, content);
    const tx = client.tx.bind(client);
    client.tx = async (...args: Parameters<typeof client.tx>) => {
      const result = await tx(...args);
      if (args[0] === 'sessionImport.execute' && (args[1] as { action: string }).action === 'abort') generation++;
      return result;
    };
    await assert.rejects(imports.status('expired'), /withdrawn/);
    assert.equal(fs.readFileSync(receipt, 'utf8'), content);
    client.tx = tx;
    assert.equal(await imports.status('expired'), null);
    assert.equal(fs.existsSync(receipt), false);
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

for (const operation of ['checkout', 'sync'] as const) {
  test(operation + ' delivers the committed Git result across hold and refuses another write', async t => {
    const { execFileSync } = await import('node:child_process');
    const { randomUUID } = await import('node:crypto');
    const { captureProjectRoot } = await import('@cindy/maker-core/at-resources');
    const { pinImportProjectDirectory } = await import('../agent/import-project-sources.ts');
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'project-git-result-')));
    const repo = path.join(root, 'project');
    const origin = path.join(root, 'origin');
    const db = new Database(path.join(root, 'owner.db'));
    let ops: ReturnType<typeof createImportProjectOperations> | undefined;
    t.after(async () => { await ops?.drain(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
    fs.mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    const commit = (cwd: string) => git(cwd, '-c', 'user.name=test', '-c', 'user.email=t@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture');
    commit(repo);
    git(repo, 'branch', 'feature');
    git(root, 'clone', '--quiet', '--local', repo, origin);
    commit(origin);
    const next = git(origin, 'rev-parse', 'HEAD');
    git(repo, 'remote', 'add', 'origin', origin);
    git(repo, 'update-ref', 'refs/remotes/origin/main', git(repo, 'rev-parse', 'HEAD'));
    const committed = operation === 'checkout' ? () => fs.readFileSync(path.join(repo, '.git/HEAD'), 'utf8').trim() === 'ref: refs/heads/feature'
      : () => fs.readFileSync(path.join(repo, '.git/refs/heads/main'), 'utf8').trim() === next;
    const grant = await captureProjectRoot(repo);
    const pin = (dir: string) => {
      assert.equal(dir, grant.path);
      return pinImportProjectDirectory(grant, () => assert.equal(db.open, true));
    };
    const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
    let readWhileHeld = false;
    ops = createImportProjectOperations({ profileDir: root, lockRoot: root, pin, pinGit: pin,
      capture: () => ({ client, lease: { profile: root, assertCurrent() { if (committed()) throw Error('profile held'); },
        assertReply() { if (committed()) readWhileHeld = true; } } }) });
    const { checkout, sync } = ops.worktree({ getCallerScope: () => 'owner', listActivity: async () => [], isDeviceLinkInvoke: () => false,
      assertTrustedAppRendererEvent() {} });
    if (operation === 'checkout') {
      const before = await checkout({}, { baseRepo: repo, branch: 'feature', action: 'status' });
      assert.ok('status' in before);
      const req = { baseRepo: repo, branch: 'feature', action: 'switch', operationId: randomUUID(), strategy: 'carry',
        expected: before.status.current, fingerprint: before.status.fingerprint };
      let reply = await checkout({}, req);
      const lookup = { ...req, action: 'result' };
      while ('pending' in reply) reply = await checkout({}, lookup);
      assert.equal(reply.receipt?.to, 'feature');
      assert.deepEqual(await checkout({}, lookup), reply);
      await assert.rejects(checkout({}, { ...req, operationId: randomUUID() }), /profile held/);
    } else {
      const req = { baseRepo: repo, branch: 'main', waitForResult: true };
      let reply = await sync({}, req);
      while ('pending' in reply) reply = await sync({}, { ...req, operationId: reply.operationId });
      assert.equal(reply.updated, 1);
      assert.throws(() => sync({}, req), /profile held/);
    }
    assert.ok(committed());
    assert.ok(readWhileHeld);
  });
}

test('captured project directory keeps its original file target across directory and symlink replacement', async t => {
  const { captureProjectRoot } = await import('@cindy/maker-core/at-resources');
  const { pinImportProjectDirectory } = await import('../agent/import-project-sources.ts');
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'project-directory-')));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  for (const kind of ['directory', 'link']) {
    const root = path.join(temp, 'project-' + kind);
    const other = path.join(temp, 'other-' + kind);
    fs.mkdirSync(root);
    fs.mkdirSync(other);
    const pin = pinImportProjectDirectory(await captureProjectRoot(root), () => {});
    try {
      const logical = path.join(root, 'file');
      const bound = pin.pathFor(logical);
      fs.writeFileSync(bound, 'original');
      if (process.platform === 'win32') {
        assert.throws(() => fs.renameSync(root, root + '.old'));
        continue;
      }
      fs.renameSync(root, root + '.old');
      if (kind === 'directory') fs.mkdirSync(root);
      else fs.symlinkSync(other, root);
      fs.writeFileSync(logical, 'replacement');
      assert.throws(() => pin.pathFor(logical));
      assert.equal(fs.readFileSync(bound, 'utf8'), 'original');
      assert.equal(fs.readFileSync(logical, 'utf8'), 'replacement');
    } finally { pin.close(); }
  }
});


test('standalone import worker inspects an existing directory and a missing entry exits without a result', async t => {
  const { once } = await import('node:events');
  const { build } = await import('esbuild');
  const { startHostImportProbe } = await import('../agent/import-project-probe.ts');
  const { hostRuntimeLayout } = await import('../runtime-layout.mjs');
  const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'session-import-bin-')));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const { fileURLToPath, pathToFileURL } = await import('node:url');
  const layoutEntry = fileURLToPath(new URL('../runtime-layout.mjs', import.meta.url));
  const bundledLayout = path.join(temp, 'bin', 'layout.mjs');
  await build({ entryPoints: [layoutEntry], outfile: bundledLayout, platform: 'node', format: 'esm',
    define: { __CINDY_HOST_RELEASE__: JSON.stringify({ platform: process.platform, arch: process.arch, modules: process.versions.modules, version: 'test' }) } });
  const entry = (await import(pathToFileURL(bundledLayout).href)).hostRuntimeLayout().sessionImportProbe;
  assert.equal(entry, path.join(temp, 'bin', 'session-import-probe.cjs'));
  const source = hostRuntimeLayout().sessionImportProbe;
  await build({ entryPoints: [source], outfile: entry,
    platform: 'node', target: 'node22', bundle: true, format: 'cjs' });
  const child = startHostImportProbe(entry);
  try {
    const response = new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', () => reject(Error('import probe exited')));
      child.once('message', first => {
        try { assert.deepEqual(first, { started: true }); }
        catch (error) { reject(error); }
      });
      child.on('message', info => {
        if (info && typeof info === 'object' && !('partial' in info) && !('started' in info)) {
          try { assert.deepEqual(info, { exists: true, worktreeRoot: null }); resolve(); }
          catch (error) { reject(error); }
        }
      });
    });
    child.postMessage(temp);
    await response;
  } finally { child.kill(); await child.closed; }
  const missing = startHostImportProbe(path.join(temp, 'missing.cjs'));
  const replies: unknown[] = [];
  missing.on('message', reply => replies.push(reply));
  const [code] = await once(missing, 'exit');
  await missing.closed;
  assert.equal(code, 1);
  assert.deepEqual(replies, []);
});

for (const outcome of ['withdrawn', 'denied']) {
  test('Codex import preserves the original rollout when replacement is ' + outcome, async t => {
    const { copyNativeFile } = await import('../../../desktop/src/main/session-import/sources/codex.ts');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'import-codex-rollout-'));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
    const source = path.join(temp, 'source.jsonl'), target = path.join(temp, 'saved.jsonl');
    const original = Buffer.from([0, 13, 10, 255]);
    fs.writeFileSync(source, 'replacement');
    fs.writeFileSync(target, original);
    const rename = fs.promises.rename;
    let valid = true, attempts = 0;
    t.mock.method(fs.promises, 'rename', async (from: string, to: string) => {
      const originalDir = fs.statSync(temp, { bigint: true });
      const destDir = fs.statSync(path.dirname(to), { bigint: true });
      if (from.endsWith('.tmp') && path.basename(to) === path.basename(target)
        && originalDir.dev === destDir.dev && originalDir.ino === destDir.ino) {
        if (++attempts === 1) throw Object.assign(Error('busy'), { code: 'EPERM' });
        if (outcome === 'denied') throw Object.assign(Error('denied'), { code: 'EACCES' });
        valid = false;
      }
      return rename(from, to);
    });
    await assert.rejects(copyNativeFile(source, target, () => {
      if (!valid) throw Error('withdrawn');
    }), new RegExp(outcome));
    assert.equal(attempts, 2);
    assert.deepEqual(fs.readFileSync(target), original);
    assert.deepEqual(fs.readdirSync(temp).sort(), ['saved.jsonl', 'source.jsonl']);
  });
}

test('Host session import keeps registered project images and refuses an unregistered image', { timeout: 20_000 }, async t => {
  const { createHostImportProjectSources } = await import('../agent/import-project-sources.ts');
  const { SOURCE_ADAPTERS } = await import('../../../desktop/src/main/session-import/sources/index.ts');
  const { captureProjectRoot } = await import('@cindy/maker-core/at-resources');
  const { recordProjectRoot } = await import('../../../desktop/src/main/projectDirectoryStore.ts');
  const { hostBlobStore } = await import('../media-store.ts');
  const { configureUserDataDir } = await import('../../../desktop/src/main/userDataPath.ts');
  const { commitVolatileAppSession, getActiveDataOwnerPushStamp } = await import('../../../desktop/src/main/appSessionState.ts');
  const { setCurrentDbClient, clearCurrentDbClient } = await import('../../../desktop/src/main/localDb/client/current.ts');
  const { getTableConfig } = await import('drizzle-orm/sqlite-core');
  const profile = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'import-picture-')));
  const project = path.join(profile, 'project');
  const dbFile = path.join(profile, 'account.db');
  const sql = new Database(dbFile);
  const client = createDbClientForHandle({ db: sql, drizzle: drizzle(sql, { schema }) });
  const oldHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(profile, 'dsh');
  t.after(() => {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    clearCurrentDbClient(client);
    if (sql.open) sql.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  for (const adapter of SOURCE_ADAPTERS) {
    if (adapter.id !== 'deepseek') t.mock.method(adapter, 'list', async () => ({ sessions: [], internalCount: 0, unreadableCount: 0 }));
  }
  for (const table of [schema.sessions, schema.messages, schema.sessionImports, schema.sessionPrRefs, schema.ghostCards, schema.mediaBlobs, schema.mediaRefs]) {
    const { name, columns } = getTableConfig(table);
    sql.exec('CREATE TABLE "' + name + '" (' + columns.map(c => '"' + c.name + '" ' + c.getSQLType() + (c.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
  }
  sql.exec('CREATE UNIQUE INDEX msgs ON messages(session_id,client_id)');
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'images');
  setCurrentDbClient(client, 'images');
  fs.mkdirSync(project);
  const lease = { profile, assertCurrent: () => assert.ok(sql.open), release() {} };
  await recordProjectRoot(await captureProjectRoot(project), lease.assertCurrent);
  const ops = createHostImportProjectSources({ profileDir: profile, admission: () => lease, authority: {
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false, profileHoldGeneration: () => 0, assertWritable: lease.assertCurrent,
  } });
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6g2AAAAAASUVORK5CYII=', 'base64');
  for (const [id, directory] of [['allowed', project], ['unregistered', profile]]) {
    const file = path.join(directory, 'image.png');
    fs.writeFileSync(file, image);
    const location = path.join(process.env.DSH_HOME, 'sessions', id);
    fs.mkdirSync(location, { recursive: true });
    const records = [{ type: 'session', id, cwd: project, version: 1 }, { type: 'user/message', seq: 1, data: {
      content: [{ type: 'text', text: id }, { type: 'image', attachment: { path: file, mimeType: 'image/png' } }],
    } }];
    fs.writeFileSync(path.join(location, 'session.jsonl'), records.map(row => JSON.stringify(row)).join('\n') + '\n');
  }
  const done = Promise.withResolvers<void>();
  const imports = ops.sessionImport({ listProviders: async () => [], codexAuthInjection: () => { throw Error('unexpected Codex route'); },
    sendProgress(view) { if (view.status === 'done') done.resolve(); }, sessionCreated() {} });
  try {
    const job = await imports.start(['deepseek:allowed', 'deepseek:unregistered']);
    await done.promise;
    const view = await imports.status(job.requestId);
    assert.deepEqual(view?.items.map(item => item.status), ['ready', 'failed']);
  } finally { await ops.drain(); }
  sql.close();
  const reopened = new Database(dbFile, { readonly: true });
  try {
    const messages = reopened.prepare("SELECT content FROM messages WHERE role='user'").pluck().all();
    assert.equal(messages.length, 1);
    const { url } = JSON.parse(String(messages[0])).images[0];
    const { absPath, hash } = hostBlobStore.resolveSafe(url);
    assert.deepEqual(fs.readFileSync(absPath), image);
    assert.deepEqual(reopened.prepare('SELECT hash FROM media_refs').pluck().all(), [hash]);
  } finally { reopened.close(); }
});

test('registered project dispatch skips instead of falling through when authorization capture fails', async () => {
  const { bindProjectDispatch, runRegisteredProject } = await import('../agent/import-project-dispatch.ts');
  const scheduler = {} as Scheduler;
  let fires = 0;
  let closed = 0;
  let allowCapture = false;
  const release = bindProjectDispatch(scheduler, directory => {
    if (!allowCapture) throw Object.assign(Error('Project resource unavailable'), { code: 'PRECONDITION_FAILED' });
    return {
      identity: directory,
      assertCurrent() {},
      pathFor: file => file,
      close() { closed += 1; },
    };
  });
  const runner = {
    async fire() {
      fires += 1;
      return { sessionId: 's1', resultText: 'ok' };
    },
  };
  const ctx = { runId: 'r1', firedAt: 1, signal: new AbortController().signal };
  const baseSchedule = { id: 'sch-1', source: 'project', workingDir: '/tmp/project' } as Parameters<typeof runRegisteredProject>[2];
  try {
    const failedCapture = runRegisteredProject(scheduler, runner, baseSchedule, ctx);
    assert.notEqual(failedCapture, null);
    assert.deepEqual(await failedCapture, { sessionId: '', skipped: true, resultText: 'Skipped: project authorization changed' });
    assert.equal(fires, 0);

    const missingDir = runRegisteredProject(scheduler, runner, { ...baseSchedule, workingDir: undefined }, ctx);
    assert.notEqual(missingDir, null);
    assert.deepEqual(await missingDir, { sessionId: '', skipped: true, resultText: 'Skipped: project authorization changed' });
    assert.equal(fires, 0);

    allowCapture = true;
    const allowed = runRegisteredProject(scheduler, runner, baseSchedule, ctx);
    assert.notEqual(allowed, null);
    assert.deepEqual(await allowed, { sessionId: 's1', resultText: 'ok' });
    assert.equal(fires, 1);
    assert.equal(closed, 1);
  } finally {
    release();
  }
  assert.equal(runRegisteredProject(scheduler, runner, baseSchedule, ctx), null);
});

test('checkout and branch sync succeed on a repository with a populated submodule while writable', { timeout: 30_000 }, async t => {
  const { execFileSync } = await import('node:child_process');
  const { randomUUID } = await import('node:crypto');
  const { captureProjectRoot } = await import('@cindy/maker-core/at-resources');
  const { pinImportProjectDirectory } = await import('../agent/import-project-sources.ts');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'project-submodule-git-')));
  const submoduleSource = path.join(root, 'sub-origin');
  const repo = path.join(root, 'project');
  const origin = path.join(root, 'origin');
  const db = new Database(path.join(root, 'owner.db'));
  let ops: ReturnType<typeof createImportProjectOperations> | undefined;
  t.after(async () => { await ops?.drain(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  const commit = (cwd: string, message: string) => git(cwd, '-c', 'user.name=test', '-c', 'user.email=t@example.invalid', 'commit', '--allow-empty', '-qm', message);
  fs.mkdirSync(submoduleSource);
  git(submoduleSource, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(submoduleSource, 'sub.txt'), 'sub\n');
  git(submoduleSource, 'add', 'sub.txt');
  commit(submoduleSource, 'sub-init');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  commit(repo, 'init');
  git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', submoduleSource, 'deps/sub');
  git(repo, '-c', 'user.name=test', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'add-submodule');
  git(repo, 'branch', 'feature');
  git(root, 'clone', '--quiet', '--local', repo, origin);
  commit(origin, 'upstream');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'update-ref', 'refs/remotes/origin/main', git(repo, 'rev-parse', 'HEAD'));
  const grant = await captureProjectRoot(repo);
  const pin = (dir: string) => {
    assert.equal(dir, grant.path);
    return pinImportProjectDirectory(grant, () => assert.equal(db.open, true));
  };
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  ops = createImportProjectOperations({
    profileDir: root,
    lockRoot: root,
    pin,
    pinGit: pin,
    capture: () => ({ client, lease: { profile: root, assertCurrent() {}, assertReply() {} } }),
  });
  const { checkout, sync } = ops.worktree({
    getCallerScope: () => 'owner',
    listActivity: async () => [],
    isDeviceLinkInvoke: () => false,
    assertTrustedAppRendererEvent() {},
  });
  const before = await checkout({}, { baseRepo: repo, branch: 'feature', action: 'status' });
  assert.ok('status' in before);
  const switchReq = {
    baseRepo: repo,
    branch: 'feature',
    action: 'switch',
    operationId: randomUUID(),
    strategy: 'carry',
    expected: before.status.current,
    fingerprint: before.status.fingerprint,
  };
  let switched = await checkout({}, switchReq);
  while ('pending' in switched) switched = await checkout({}, { ...switchReq, action: 'result' });
  assert.equal(switched.receipt?.to, 'feature');
  assert.equal(switched.status.current, 'feature');

  const undoReq = { baseRepo: repo, action: 'undo', receiptId: switched.receipt!.id, operationId: randomUUID() };
  let undone = await checkout({}, undoReq);
  while ('pending' in undone) undone = await checkout({}, { ...undoReq, action: 'result' });
  assert.equal(undone.undoApplied, true);
  assert.equal(undone.status.current, 'main');

  const syncReq = { baseRepo: repo, branch: 'main', waitForResult: true };
  let synced = await sync({}, syncReq);
  while ('pending' in synced) synced = await sync({}, { ...syncReq, operationId: synced.operationId });
  assert.equal(synced.updated, 1);
  assert.equal(synced.status.blocked, undefined);
});

for (const operation of ['checkout', 'sync'] as const) {
  test(operation + ' reads committed status across hold on a partial clone repository according to Git capability', { timeout: 30_000 }, async t => {
    const { execFileSync } = await import('node:child_process');
    const { randomUUID } = await import('node:crypto');
    const { captureProjectRoot } = await import('@cindy/maker-core/at-resources');
    const { pinImportProjectDirectory } = await import('../agent/import-project-sources.ts');
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'project-partial-git-result-')));
    const repo = path.join(root, 'project');
    const origin = path.join(root, 'origin');
    const extraBin = path.join(root, 'extra-bin');
    fs.mkdirSync(extraBin);
    const originalPath = process.env.PATH;
    process.env.PATH = `${originalPath ?? ''}${path.delimiter}${extraBin}`;
    const db = new Database(path.join(root, 'owner.db'));
    let ops: ReturnType<typeof createImportProjectOperations> | undefined;
    t.after(async () => {
      process.env.PATH = originalPath;
      await ops?.drain();
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    });
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
    const version = /(\d+)\.(\d+)/.exec(git(root, '--version'));
    assert.ok(version);
    const [, major, minor] = version.map(Number);
    const supportsNoLazyFetch = major > 2 || (major === 2 && minor >= 45);
    const commit = (cwd: string) => git(cwd, '-c', 'user.name=test', '-c', 'user.email=t@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture');
    fs.mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    commit(repo);
    git(repo, 'branch', 'feature');
    git(root, 'clone', '--quiet', '--local', repo, origin);
    commit(origin);
    const next = git(origin, 'rev-parse', 'HEAD');
    git(repo, 'remote', 'add', 'origin', origin);
    git(repo, 'update-ref', 'refs/remotes/origin/main', git(repo, 'rev-parse', 'HEAD'));
    git(repo, 'config', 'extensions.partialClone', 'origin');
    const committed = operation === 'checkout'
      ? () => fs.readFileSync(path.join(repo, '.git/HEAD'), 'utf8').trim() === 'ref: refs/heads/feature'
      : () => fs.readFileSync(path.join(repo, '.git/refs/heads/main'), 'utf8').trim() === next;
    const grant = await captureProjectRoot(repo);
    const pin = (dir: string) => {
      assert.equal(dir, grant.path);
      return pinImportProjectDirectory(grant, () => assert.equal(db.open, true));
    };
    const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
    ops = createImportProjectOperations({
      profileDir: root,
      lockRoot: root,
      pin,
      pinGit: pin,
      capture: () => ({
        client,
        lease: {
          profile: root,
          assertCurrent() { if (committed()) throw Error('profile held'); },
          assertReply() {},
        },
      }),
    });
    const { checkout, sync } = ops.worktree({
      getCallerScope: () => 'owner',
      listActivity: async () => [],
      isDeviceLinkInvoke: () => false,
      assertTrustedAppRendererEvent() {},
    });
    if (operation === 'checkout') {
      const before = await checkout({}, { baseRepo: repo, branch: 'feature', action: 'status' });
      assert.ok('status' in before);
      const req = {
        baseRepo: repo, branch: 'feature', action: 'switch', operationId: randomUUID(),
        strategy: 'carry', expected: before.status.current, fingerprint: before.status.fingerprint,
      };
      const switchBranch = async () => {
        let reply = await checkout({}, req);
        const lookup = { ...req, action: 'result' };
        while ('pending' in reply) reply = await checkout({}, lookup);
        return reply;
      };
      if (supportsNoLazyFetch) {
        const reply = await switchBranch();
        assert.equal(reply.receipt?.to, 'feature');
        assert.equal(reply.status.current, 'feature');
      } else {
        await assert.rejects(switchBranch(), /checkout:git/);
      }
    } else {
      const req = { baseRepo: repo, branch: 'main', waitForResult: true };
      let reply = await sync({}, req);
      while ('pending' in reply) reply = await sync({}, { ...req, operationId: reply.operationId });
      assert.equal(reply.updated, 1);
      assert.equal(reply.status.blocked, supportsNoLazyFetch ? undefined : 'diverged');
      if (!supportsNoLazyFetch) assert.equal(reply.status.divergedConflict, true);
    }
    assert.ok(committed());
  });
}
