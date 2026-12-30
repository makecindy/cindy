import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { captureProjectRoot } from '@cindy/maker-core/at-resources';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { forgetProjectRootIdentity, recordProjectRoot } from '../../../../desktop/src/main/projectDirectoryStore.js';
import { geminiAdapter } from '../../../../desktop/src/main/session-import/sources/gemini.js';
import type { ImportJobView } from '../../../../desktop/src/main/session-import/types.js';
import { recordClientDirectorySelection, takeClientDirectorySelections } from '../../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { pinDirectory } from '../../../../desktop/src/main/utils/pinnedDirectory.js';
import { normalizeWorkingDirForStorage } from '../../../../desktop/src/shared/workingDir.js';
import { createHostDocumentRegistry, getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createHostSessionImportRuntime, isRecordedRootSpelling } from './sessionImportRuntime.js';

const probeEntry = fileURLToPath(new URL('../../../../desktop/src/main/session-import/importDirectoryProcess.ts', import.meta.url));
const key = 'gemini:first';
const timeout = 60000;

async function fixture(t: TestContext, legacy = false) {
  const cleanup = lifoCleanup(t);
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'session-owner-')));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = base;
  cleanup.after(() => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    fs.rmSync(base, { recursive: true, force: true });
  });
  const profile = path.join(base, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const source = path.join(base, 'retired');
  const project = path.join(base, 'project');
  const lockRoot = path.join(profile, 'locks');
  for (const dir of [profile, source, project]) fs.mkdirSync(dir, { recursive: true });
  const state = {
    active: true, held: false, generation: 0, stream: true, paused: false, scanPaused: false, refusal: '',
    before: undefined as (() => Promise<void> | void) | undefined,
    after: undefined as (() => void) | undefined,
  };
  const occupancy = await admitHostProfile(profile, base, {
    target: profile, importSource: source,
    assertCurrent() { if (!state.active) throw Error('retired'); },
    async verifyRetirement(root) {
      return { profile: root, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => state.held);
  cleanup.after(() => occupancy.release());
  const real = occupancy.admission!;
  assert.ok(real);
  const lease = legacy ? { profile, assertCurrent: () => real.assertCurrent() } : real;
  configureHostOwner({ userDataDir: profile, ownerId: 'first' });
  configureAppDataDir(base);
  fs.mkdirSync(lockRoot);
  const raw = new Database(path.join(profile, 'account.db'));
  const client = createDbClientForHandle({ db: raw, drizzle: drizzle(raw, { schema }) });
  setCurrentDbClient(client, 'first');
  cleanup.after(() => { clearCurrentDbClient(client); raw.close(); });
  for (const table of [schema.sessions, schema.messages, schema.sessionImports, schema.sessionPrRefs, schema.ghostCards]) {
    const { name, columns } = getTableConfig(table);
    raw.exec('CREATE TABLE "' + name + '" (' + columns.map(c => '"' + c.name + '" ' + c.getSQLType() + (c.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
  }
  raw.exec('CREATE UNIQUE INDEX msgs ON messages(session_id,client_id)');
  const tx = client.tx.bind(client);
  client.tx = (async (name: string, args: unknown, transfers?: unknown[], preSend?: () => void) => {
    if (name === 'sessionImport.execute') await state.before?.();
    const result = await tx(name, args, transfers, preSend);
    if (name === 'sessionImport.execute') state.after?.();
    return result;
  }) as typeof client.tx;
  const dir = path.join(base, '.gemini', 'tmp', 'example', 'chats');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '..', '.project_root'), project);
  fs.writeFileSync(path.join(dir, 'session-first.json'),
    JSON.stringify({ sessionId: 'first', messages: [{ id: 'q', type: 'user', content: 'Hello' }] }));
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const scanGate = Promise.withResolvers<void>();
  const scanEntered = Promise.withResolvers<void>();
  const adapter = {
    ...geminiAdapter,
    async list(ctx: Parameters<typeof geminiAdapter.list>[0]) {
      scanEntered.resolve();
      if (state.scanPaused) await scanGate.promise;
      return geminiAdapter.list(ctx);
    },
  };
  const progress: ImportJobView[] = [];
  const created: string[] = [];
  const closed: Promise<void>[] = [];
  const runtime = createHostSessionImportRuntime({
    profileDir: profile, lockRoot, probeEntry, homeDir: base, sources: [adapter],
    admission: () => lease, maker: () => null,
    hostWriteRefusal: () => state.refusal || (state.held ? 'holding' : null),
    profileHoldReason: () => state.held ? 'holding' : null,
    profileHoldGeneration: () => state.generation,
    async listProviders() {
      entered.resolve();
      if (state.paused) await gate.promise;
      return [];
    },
    codexAuthInjection: () => null,
    sendProgress(view, stamp) { assert.deepEqual(stamp, getActiveDataOwnerPushStamp()); progress.push(view); },
    sessionCreated(id) { created.push(id); },
    pinImport(root) {
      assert.equal(root, profile);
      const pin = pinDirectory(profile, profile, { allowChildChanges: true });
      const done = Promise.withResolvers<void>();
      closed.push(done.promise);
      return {
        identity: profile,
        assertCurrent() {
          const now = fs.lstatSync(profile, { bigint: true });
          assert.equal(now.ino, pin.stat.ino);
          assert.equal(now.dev, pin.stat.dev);
        },
        pathFor(file) {
          assert.ok(file.startsWith(profile + path.sep));
          return path.join(pin.path, path.relative(profile, file));
        },
        close() { pin.close(); done.resolve(); },
      };
    },
  });
  cleanup.after(async () => { gate.resolve(); scanGate.resolve(); await runtime.drain(); });
  const documents = createHostDocumentRegistry();
  function open() {
    const scope = { instance: 'host', document: randomUUID(), owner: getActiveDataOwnerPushStamp() };
    const ticket = documents.control(scope, 'open', Date.now(), undefined, undefined);
    const retire = () => documents.control(scope, 'retire', null, null, null);
    cleanup.after(() => { retire(); });
    function call(args: unknown[] = [], packet?: unknown, relocate = false) {
      const abort = new AbortController();
      const checks: Array<() => boolean> = [];
      const ctx: HostIpcHandlerContext = {
        caller: 'local', callerDocument: scope.document, signal: abort.signal, owner: scope.owner,
        assertCallerAuthorized() { getHostDocumentLifetime(ctx); },
        registerReplyCheck(check) { checks.push(check); },
      };
      documents.bind(ctx, scope, ticket, () => state.stream, false, args, packet, undefined, relocate);
      return { ctx, abort, valid: () => checks.length > 0 && checks.every(check => check()) };
    }
    return { call, retire, scope };
  }
  const window = open();
  const count = () => raw.prepare('SELECT count(*) FROM sessions').pluck().get();
  const wait = () => Promise.all(closed);
  const grant = async () => recordProjectRoot(await captureProjectRoot(project), () => real.assertCurrent());
  return { runtime, window, open, state, raw, project, client, gate, entered, scanGate, scanEntered, progress, created, count, wait, grant,
    release: () => occupancy.release(), check: () => real.assertCurrent() };
}

test('scan probes a real directory and start publishes progress and a persisted session', { timeout }, async t => {
  const f = await fixture(t);
  const scan = await f.runtime.scan(f.window.call().ctx, true);
  await f.wait();
  assert.deepEqual(scan.sourceErrors, []);
  assert.deepEqual(scan.candidates.map(c => [c.key, c.missingDir]), [[key, false]]);
  const job = await f.runtime.start(f.window.call().ctx, [key]);
  await f.wait();
  const result = await f.runtime.status(f.window.call().ctx, job.requestId);
  assert.equal(result?.status, 'done');
  assert.equal(f.count(), 1);
  assert.deepEqual(f.created, [result!.items[0].sessionId]);
  assert.equal(f.progress.at(-1)?.status, 'done');
  assert.equal(await f.runtime.cancel(f.window.call().ctx, job.requestId), false);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs'));
    assert.ok(slow.first.some((delay: number) => delay > 0));
    t.diagnostic('slow fs seed=' + slow.seed + ' max observed ms=' + Math.max(...slow.first));
  }
});

for (const method of ['scan', 'status'] as const) {
  test(method + ' resumes an interrupted receipt only under current write admission', { timeout }, async t => {
    const f = await fixture(t);
    const id = randomUUID();
    const file = ownerScopedUserDataPath('session-imports', id + '.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const receipt = JSON.stringify({ keys: [key], view: { requestId: id, status: 'running', startedAt: Date.now(),
      finishedAt: null, items: [{ key, source: 'gemini', title: 'Hello', status: 'running', messagesWritten: 0 }] } });
    fs.writeFileSync(file, receipt);
    const recover = () => method === 'scan' ? f.runtime.scan(f.window.call().ctx, true) : f.runtime.status(f.window.call().ctx, id);
    f.state.held = true;
    await assert.rejects(recover());
    f.state.held = false;
    f.state.active = false;
    await assert.rejects(recover());
    assert.equal(f.count(), 0);
    assert.equal(fs.readFileSync(file, 'utf8'), receipt);
    f.state.active = true;
    await recover();
    await f.wait();
    assert.equal(f.count(), 1);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).view.status, 'done');
  });
}

test('cancel is scoped to the original document and live job', { timeout }, async t => {
  const f = await fixture(t);
  f.state.paused = true;
  const job = await f.runtime.start(f.window.call().ctx, [key]);
  await f.entered.promise;
  assert.equal(await f.runtime.cancel(f.window.call().ctx, randomUUID()), false);
  await assert.rejects(f.runtime.cancel(f.open().call().ctx, job.requestId));
  const status = await f.runtime.status(f.window.call().ctx, job.requestId);
  assert.equal(status?.status, 'running');
  assert.equal(await f.runtime.cancel(f.window.call().ctx, job.requestId), true);
  f.gate.resolve();
  await f.wait();
  assert.equal((await f.runtime.status(f.window.call().ctx, job.requestId))?.status, 'cancelled');
  assert.equal(f.count(), 0);
});

for (const reason of ['account', 'generation', 'navigation', 'abort', 'release', 'database']) {
  test('cancel cannot take over the running job after ' + reason, { timeout }, async t => {
    const f = await fixture(t);
    f.state.paused = true;
    const start = f.window.call();
    const job = await f.runtime.start(start.ctx, [key]);
    await f.entered.promise;
    const file = ownerScopedUserDataPath('session-imports', job.requestId + '.json');
    const before = fs.readFileSync(file, 'utf8');
    const cancel = f.window.call();
    if (reason === 'account') commitVolatileAppSession('cloud', 'second', true);
    if (reason === 'generation') f.state.generation++;
    if (reason === 'navigation') f.window.retire();
    if (reason === 'abort') start.abort.abort();
    if (reason === 'release') f.release();
    if (reason === 'database') setCurrentDbClient(f.client, 'first');
    if (reason === 'database') assert.equal(await f.runtime.cancel(cancel.ctx, job.requestId), false);
    else await assert.rejects(f.runtime.cancel(cancel.ctx, job.requestId));
    f.gate.resolve();
    await f.wait();
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.equal(f.count(), 0);
    assert.equal(start.valid(), false);
  });
}

async function relocation(t: TestContext, legacy = false) {
  const f = await fixture(t, legacy);
  const id = randomUUID();
  f.raw.prepare("INSERT INTO sessions (id,working_dir) VALUES (?, 'old')").run(id);
  f.raw.prepare("INSERT INTO session_imports (session_id,source,source_session_id,status) VALUES (?, 'gemini','first','action')").run(id);
  const read = () => f.raw.prepare('SELECT working_dir FROM sessions WHERE id = ?').pluck().get(id);
  const request = f.window.call();
  const move = () => f.runtime.relocate(request.ctx, id, f.project);
  return { ...f, id, request, read, move };
}

test('relocate rejects an existing directory without a recorded root grant', { timeout }, async t => {
  const f = await relocation(t);
  await assert.rejects(f.move());
  assert.equal(f.read(), 'old');
});

for (const reason of ['grant', 'replacement', 'generation', 'hold', 'release', 'database', 'stream', 'abort']) {
  test('relocate checks authority at the final SQLite write after ' + reason, { timeout }, async t => {
    const f = await relocation(t);
    await f.grant();
    let reached = false;
    f.state.before = async () => {
      reached = true;
      if (reason === 'grant' || reason === 'replacement') await forgetProjectRootIdentity(f.project, f.check);
      if (reason === 'replacement') {
        fs.renameSync(f.project, f.project + '-old');
        fs.mkdirSync(f.project);
        await f.grant();
      }
      if (reason === 'generation') f.state.generation++;
      if (reason === 'hold') f.state.held = true;
      if (reason === 'release') f.release();
      if (reason === 'database') setCurrentDbClient(f.client, 'first');
      if (reason === 'stream') f.state.stream = false;
      if (reason === 'abort') f.request.abort.abort();
    };
    await assert.rejects(f.move());
    assert.ok(reached);
    assert.equal(f.read(), 'old');
  });
}

for (const reason of ['hold', 'legacy', 'release', 'account', 'database', 'stream', 'abort', 'navigation', 'refusal']) {
  test('relocate preserves committed data and checks delivery after ' + reason, { timeout }, async t => {
    const f = await relocation(t, reason === 'legacy');
    await f.grant();
    f.state.after = () => {
      f.state.held = true;
      f.state.generation++;
      if (reason === 'release') f.release();
      if (reason === 'account') commitVolatileAppSession('cloud', 'second', true);
      if (reason === 'database') setCurrentDbClient(f.client, 'first');
      if (reason === 'stream') f.state.stream = false;
      if (reason === 'abort') f.request.abort.abort();
      if (reason === 'navigation') f.window.retire();
      if (reason === 'refusal') f.state.refusal = 'maintenance';
    };
    if (reason === 'hold') assert.deepEqual(await f.move(), { ok: true });
    else await assert.rejects(f.move());
    await f.wait();
    assert.equal(f.read(), normalizeWorkingDirForStorage(f.project));
    assert.equal(f.request.valid(), reason === 'hold');
    if (reason === 'hold') {
      f.window.retire();
      assert.equal(f.request.valid(), false);
    }
  });
}

test('relocate accepts the root recorded in the storage form of the picked directory', { timeout }, async t => {
  const f = await relocation(t);
  await recordProjectRoot(await captureProjectRoot(normalizeWorkingDirForStorage(f.project)!), f.check);
  assert.deepEqual(await f.move(), { ok: true });
  await f.wait();
  assert.equal(f.read(), normalizeWorkingDirForStorage(f.project));
});

test('relocate refuses a picked selection that expires before the final write', { timeout }, async t => {
  const f = await relocation(t);
  const window = f.open();
  const scope = { instance: 'host', document: window.scope.document, sessionId: f.id, owner: window.scope.owner };
  const signal = new AbortController().signal;
  await recordClientDirectorySelection(scope, signal, f.project);
  const [selection] = takeClientDirectorySelections(scope, signal, [f.project]);
  const request = window.call([{ sessionId: f.id, workingDir: f.project }], [selection], true);
  let reached = false;
  f.state.before = async () => { reached = true; selection.expiresAt = Date.now() - 1; };
  await assert.rejects(f.runtime.relocate(request.ctx, f.id, f.project));
  assert.ok(reached);
  assert.equal(f.read(), 'old');
});

for (const [name, spelling] of [['trailing separator', (p: string) => p + path.sep],
  ['dot segment', (p: string) => path.dirname(p) + path.sep + '.' + path.sep + path.basename(p)],
  ['doubled separator', (p: string) => path.dirname(p) + path.sep + path.sep + path.basename(p)]] as const) {
  test('relocate refuses a root recorded with a ' + name + ' and keeps the grant and request checks', { timeout }, async t => {
    const f = await relocation(t);
    const recorded = spelling(f.project);
    const sibling = f.project + '-sibling';
    fs.mkdirSync(sibling);
    await recordProjectRoot(await captureProjectRoot(recorded), f.check);
    for (const target of [f.project, recorded, sibling, path.relative(process.cwd(), f.project)]) {
      await assert.rejects(f.runtime.relocate(f.request.ctx, f.id, target), /PRECONDITION_FAILED/);
      assert.equal(f.read(), 'old');
    }
  });
}

test('relocate refuses once the storage-form grant is revoked before the final write', { timeout }, async t => {
  const f = await relocation(t);
  const recorded = normalizeWorkingDirForStorage(f.project)!;
  await recordProjectRoot(await captureProjectRoot(recorded), f.check);
  let reached = false;
  f.state.before = async () => {
    reached = true;
    await forgetProjectRootIdentity(recorded, f.check);
  };
  await assert.rejects(f.move());
  assert.ok(reached);
  assert.equal(f.read(), 'old');
});

test('recorded root spelling only adds the win32 storage separator form of a canonical directory', () => {
  const picked = 'C:\\Users\\qa\\workdirs\\relocate-target';
  assert.equal(path.win32.resolve(picked), picked);
  assert.equal(normalizeWorkingDirForStorage(picked), 'C:/Users/qa/workdirs/relocate-target');
  assert.equal(isRecordedRootSpelling('C:/Users/qa/workdirs/relocate-target', picked, 'win32'), true);
  assert.equal(isRecordedRootSpelling(picked, picked, 'win32'), true);
  assert.equal(isRecordedRootSpelling('C:/', 'C:\\', 'win32'), true);
  assert.equal(isRecordedRootSpelling('//server/share/relocate-target', '\\\\server\\share\\relocate-target', 'win32'), true);
  for (const recorded of [
    'c:/users/qa/workdirs/relocate-target', 'C:/Users/qa/workdirs/Relocate-Target',
    'C:/Users/qa/workdirs/relocate-target/', 'C:/Users/qa/workdirs/./relocate-target',
    'C:/Users/qa/workdirs/x/../relocate-target', 'C://Users/qa/workdirs/relocate-target',
    'C:/Users/qa/workdirs/relocate-target2', 'C:/Users/qa/workdirs', 'C:/Users/qa/workdirs/relocate-target/child',
    'D:/Users/qa/workdirs/relocate-target', '/Users/qa/workdirs/relocate-target', 'Users/qa/workdirs/relocate-target',
    'C:\\Users/qa\\workdirs/relocate-target', '//?/C:/Users/qa/workdirs/relocate-target',
  ]) assert.equal(isRecordedRootSpelling(recorded, picked, 'win32'), false, recorded);
  assert.equal(isRecordedRootSpelling('C:/Users/qa/workdirs/relocate-target', '\\\\?\\' + picked, 'win32'), false);
  assert.equal(isRecordedRootSpelling('//server/share', '\\\\server\\share\\', 'win32'), false);
  assert.equal(isRecordedRootSpelling('//?/UNC/server/share/x', '\\\\?\\UNC\\server\\share\\x', 'win32'), false);
  assert.equal(isRecordedRootSpelling('//server/share/x', '\\\\?\\UNC\\server\\share\\x', 'win32'), false);
  for (const platform of ['darwin', 'linux'] as const) {
    assert.equal(isRecordedRootSpelling('/srv/qa/relocate-target', '/srv/qa/relocate-target', platform), true);
    for (const recorded of ['/srv/qa/relocate-target/', '/srv/qa/./relocate-target', '/srv//qa/relocate-target',
      '/srv/qa/x/../relocate-target', '/srv/qa/Relocate-Target', '\\srv\\qa\\relocate-target', 'srv/qa/relocate-target'])
      assert.equal(isRecordedRootSpelling(recorded, '/srv/qa/relocate-target', platform), false, recorded);
    assert.equal(isRecordedRootSpelling('C:/Users/qa/workdirs/relocate-target', picked, platform), false);
  }
});

test('cancel before the first worker notification requires the submitting document', { timeout }, async t => {
  const f = await fixture(t);
  f.state.paused = true;
  const job = await f.runtime.start(f.window.call().ctx, [key]);
  const other = f.open();
  assert.equal((await f.runtime.status(other.call().ctx, job.requestId))?.requestId, job.requestId);
  await assert.rejects(f.runtime.cancel(other.call().ctx, job.requestId));
  assert.equal(await f.runtime.cancel(f.window.call().ctx, job.requestId), true);
  f.gate.resolve();
  await f.wait();
  assert.equal(f.count(), 0);
});

for (const method of ['status', 'scan'] as const) {
  test(method + ' registers the recovering document before the first progress notification', { timeout }, async t => {
    const f = await fixture(t);
    const id = randomUUID();
    const file = ownerScopedUserDataPath('session-imports', id + '.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      keys: [key],
      view: {
        requestId: id,
        status: 'running',
        startedAt: Date.now(),
        finishedAt: null,
        items: [{ key, source: 'gemini', title: 'Hello', status: 'running', messagesWritten: 0 }],
      },
    }));
    f.state.scanPaused = true;
    const other = f.open();
    const statusPending = method === 'status' ? f.runtime.status(f.window.call().ctx, id) : null;
    const scanPending = method === 'scan' ? f.runtime.scan(f.window.call().ctx, true) : null;
    await f.scanEntered.promise;
    const active = statusPending ? await statusPending : await f.runtime.status(other.call().ctx, id);
    assert.equal(active?.status, 'running');
    assert.equal(f.progress.length, 0);
    await assert.rejects(f.runtime.cancel(other.call().ctx, id));
    assert.equal(await f.runtime.cancel(f.window.call().ctx, id), true);
    f.scanGate.resolve();
    await scanPending;
    await f.wait();
    assert.equal((await f.runtime.status(f.window.call().ctx, id))?.status, 'cancelled');
    assert.equal(f.count(), 0);
  });
}

test('an unbound caller cannot start a job or obtain a receipt', { timeout }, async t => {
  const f = await fixture(t);
  const request = f.window.call();
  await assert.rejects(f.runtime.start({ ...request.ctx }, [key]));
  await assert.rejects(f.runtime.start(request.ctx, ['bad-key']));
  await assert.rejects(f.runtime.start(request.ctx, Array(5001).fill(key)));
  assert.equal(fs.existsSync(ownerScopedUserDataPath('session-imports')), false);
});
