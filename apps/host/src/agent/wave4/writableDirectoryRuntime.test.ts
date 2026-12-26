import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { Maker } from '@cindy/maker-core';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { OwnerSessionStorage } from '../../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { persistSessionFieldsWith } from '../../../../desktop/src/main/localDb/sessionFieldPersistence.js';
import { acquireSendToSessionLock, sendToSessionLocks } from '../../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { recordClientDirectorySelection, takeClientDirectorySelections } from '../../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { createRequestDocumentRegistry } from '../../assembly/request-document.js';
import { createHostDocumentRegistry, getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createWritableDirectoryRuntime } from './writableDirectoryRuntime.js';

async function setup(t: TestContext, mode: 'connection' | 'lifetime' = 'connection') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'writable-session-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const [source, work, a, b] = ['old', 'project', 'one', 'two'].map(s => path.join(root, s));
  for (const dir of [profile, source, work, a, b]) fs.mkdirSync(dir, { recursive: true });
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const state = { generation: 0, held: false, writes: 0, live: [] as string[], applies: 0,
    afterApply: undefined as (() => void) | undefined, afterCommit: undefined as (() => void) | undefined };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource: source, assertCurrent() { assert.ok(fs.existsSync(source)); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(root);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  const owner = getActiveDataOwnerPushStamp();
  fs.mkdirSync(ownerScopedUserDataPath(), { recursive: true });
  const file = path.join(ownerScopedUserDataPath(), 'grants.sqlite');
  const db = new Database(file);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  for (const table of [schema.sessions, schema.recentWorkdirs, schema.messages]) {
    const columns = Object.values(getTableColumns(table)).map(c => '"' + c.name + '" ' + c.getSQLType() + (c.primary ? ' PRIMARY KEY' : ''));
    db.exec('CREATE TABLE "' + getTableName(table) + '" (' + columns.join(',') + ')');
  }
  const storage = new OwnerSessionStorage({ db: () => client });
  const maker = new Maker({
    storage, logger: { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} },
    agents: { codex: {
      async dispose() {},
      capabilities: { writableDirs: { supported: true }, availableModels: [] },
      async startSession() {
        const stopped = Promise.withResolvers<void>();
        return {
          id: '<pending>', setInteractionResolver() {}, async *events() { await stopped.promise; },
          async setWritableDirs(next: string[]) {
            state.live = [...next];
            state.applies++;
            state.afterApply?.();
          },
          async close() { state.live = []; stopped.resolve(); },
        };
      },
    } },
  } as never);
  const host = createHostDocumentRegistry();
  const registry = createRequestDocumentRegistry();
  const patches: unknown[] = [];
  const ports: Parameters<typeof createWritableDirectoryRuntime>[0] = {
    profile, documentScope: mode, getMaker: () => maker, admission: () => lease, captureDocument: registry.capture,
    profileHoldGeneration: () => state.generation, profileHoldReason: () => state.held ? 'held' : null,
    assertWritable: () => lease.assertCurrent(),
    async persistSessionFields(id, patch, beforeDirectoryCommit) {
      await persistSessionFieldsWith({
        captureOwnerScope: () => null, isOwnerScopeCurrent: () => getActiveDataOwnerPushStamp().dataOwnerId === 'A',
        broadcastSessionPatched: (_, value) => patches.push(value), applyContextWindowBudget: () => undefined,
      }, id, patch, { beforeDirectoryCommit });
      state.writes++;
      state.afterCommit?.();
    },
  };
  const runtime = createWritableDirectoryRuntime(ports);
  const streams = new AbortController();
  t.after(async () => {
    streams.abort();
    runtime.retire();
    await maker.shutdown();
    clearCurrentDbClient(client);
    db.close();
    occupancy.release();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  const sessionId = 'task';
  const start = () => maker.createSession({
    id: sessionId, agentKind: 'codex', workingDir: work, model: 'local', providerId: 'test', permissionMode: 'auto',
  } as Parameters<typeof maker.createSession>[0]);
  await start();
  db.prepare("UPDATE sessions SET writable_dirs='[]', extra_dirs='[]' WHERE id=?").run(sessionId);
  function cold() {
    const reader = new Database(file, { readonly: true });
    try { return JSON.parse(reader.prepare('SELECT writable_dirs FROM sessions WHERE id=?').pluck().get(sessionId) as string); }
    finally { reader.close(); }
  }
  function window(connected = mode === 'connection') {
    const document = randomUUID();
    const instance = 'host';
    const channel = new AbortController();
    const signal = AbortSignal.any([channel.signal, streams.signal]);
    const stream = connected ? { id: randomUUID(), signal } : undefined;
    const scope = { document, owner, instance, stream };
    const ticket = host.control(scope, 'open', Date.now(), undefined, undefined);
    const picker = { document, owner, instance, sessionId };
    const pick = async (dir: string) => {
      await recordClientDirectorySelection(picker, signal, dir);
      return takeClientDirectorySelections(picker, signal, [dir]);
    };
    function bind(dirs: string[], packet?: unknown, key = sessionId) {
      const request = new AbortController();
      const finished: Array<() => void> = [], checks: Array<() => boolean> = [];
      const ctx: HostIpcHandlerContext = {
        caller: 'local', callerDocument: document, signal: request.signal, owner,
        registerReplyCheck: check => checks.push(check), onReplyFinished: done => finished.push(done),
        assertCallerAuthorized: () => { getHostDocumentLifetime(ctx); },
      };
      Object.freeze(ctx);
      host.bind(ctx, scope, ticket, () => !request.signal.aborted, true, [key, dirs], packet);
      if (stream) registry.bindAuthenticatedRequest(ctx, { owner, document, connection: Symbol(), signal });
      return {
        ctx, request, reply: () => checks.length > 0 && checks.every(check => check()),
        finish: () => finished.forEach(done => done()),
        send: () => runtime.setWritableDirs(ctx, key, dirs),
      };
    }
    return { pick, bind, disconnect: () => channel.abort(), retire: () => { host.control(scope, 'retire', undefined, ticket, undefined); } };
  }
  const primary = window();
  const hold = () => { state.generation++; state.held = true; };
  return { db, client, runtime, maker, state, patches, ports, primary, window, start, cold, a, b, work, hold, release: occupancy.release };
}

for (const mode of ['lifetime', 'connection'] as const) {
  test(mode + ' native selections update the live session and a second SQLite reader', async t => {
    const f = await setup(t, mode);
    const { primary, a, b, state, cold } = f;
    const selection = await primary.pick(a);
    assert.throws(() => f.window().bind([a], selection));
    assert.throws(() => primary.bind([a], selection, 'another'));
    const req = primary.bind([a, a], selection);
    await assert.rejects(f.runtime.setWritableDirs({ ...req.ctx }, 'task', [a]));
    assert.deepEqual(await req.send(), [a]);
    assert.ok(req.reply());
    req.finish();
    assert.equal(req.reply(), false);
    assert.deepEqual(cold(), [a]);
    assert.deepEqual(state.live, [a]);
    await assert.rejects(primary.bind([a], selection).send());
    assert.deepEqual(await primary.bind([a]).send(), [a]);
    assert.equal(state.writes, 1);
    assert.deepEqual(await primary.bind([a, b], await primary.pick(b)).send(), [a, b]);
    assert.deepEqual(state.live, [a, b]);
    assert.deepEqual(cold(), [a, b]);
    assert.deepEqual(await primary.bind([b]).send(), [b]);
    assert.deepEqual(cold(), [b]);
    assert.deepEqual(state.live, [b]);
    await assert.rejects(primary.bind([a, b]).send());
    assert.deepEqual(await primary.bind([]).send(), []);
    assert.deepEqual(state.live, []);
    assert.deepEqual(cold(), []);
    assert.equal(f.patches.length, 4);
    primary.retire();
    const slow = (globalThis as typeof globalThis & { [key: symbol]: { first: number[] } })[Symbol.for('cindy.testSlowFs')];
    if (process.env.CINDY_TEST_SLOW_FS === '1') {
      assert.ok(slow.first.some(ms => ms > 0));
      t.diagnostic('slow fs peak ms=' + Math.max(...slow.first));
    }
  });
}

test('connection cannot downgrade, impersonate a native caller, or grant remote access', async t => {
  const f = await setup(t);
  const { primary, a } = f;
  const legacy = f.window(false);
  await assert.rejects(legacy.bind([a], await legacy.pick(a)).send());
  legacy.retire();
  const req = primary.bind([a], await primary.pick(a));
  await assert.rejects(runDeviceLinkInvokeContext({
    controllerDeviceId: 'other', channel: 'maker:set-writable-dirs',
  }, req.send));
  f.db.prepare("UPDATE sessions SET remote_host_id='ssh'").run();
  await assert.rejects(primary.bind([a], await primary.pick(a)).send(), /PERMISSION_DENIED/);
  f.db.prepare("UPDATE sessions SET remote_host_id=NULL, source='review'").run();
  await assert.rejects(primary.bind([a], await primary.pick(a)).send(), /UNSUPPORTED_CAPABILITY/);
  f.db.prepare("UPDATE sessions SET source=NULL, writable_dirs='{}'").run();
  await assert.rejects(primary.bind([a], await primary.pick(a)).send());
  assert.equal(f.state.applies, 0);
  assert.equal(f.state.writes, 0);
});

test('committed roots survive a cold runtime but never permit an unpicked replacement', async t => {
  const f = await setup(t);
  const { primary, a, b, maker } = f;
  await maker.closeSession('task');
  assert.deepEqual(await primary.bind([a], await primary.pick(a)).send(), [a]);
  assert.deepEqual(f.cold(), [a]);
  assert.equal(f.state.applies, 0);
  const cold = createWritableDirectoryRuntime(f.ports);
  assert.deepEqual(await cold.setWritableDirs(primary.bind([a]).ctx, 'task', [a]), [a]);
  fs.renameSync(a, a + '-old');
  fs.mkdirSync(a);
  await assert.rejects(cold.setWritableDirs(primary.bind([a]).ctx, 'task', [a]));
  assert.deepEqual(await cold.setWritableDirs(primary.bind([]).ctx, 'task', []), []);
  const packet = await primary.pick(b);
  fs.renameSync(b, b + '-old');
  fs.symlinkSync(a, b, 'junction');
  await assert.rejects(cold.setWritableDirs(primary.bind([b], packet).ctx, 'task', [b]));
  assert.deepEqual(f.cold(), []);
  cold.retire();
});

async function queued(run: () => Promise<unknown>, change: () => void | Promise<void>) {
  const release = await acquireSendToSessionLock('task');
  const lock = sendToSessionLocks.get('task');
  const pending = assert.rejects(run());
  try {
    const until = Date.now() + 10000;
    while (sendToSessionLocks.get('task') === lock) {
      if (Date.now() > until) assert.fail('Failed to reach session lock');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    await change();
  } finally { release(); }
  await pending;
}

test('a queued change rechecks the physical root, SQLite snapshot, hold epoch and session object', async t => {
  const f = await setup(t);
  const { primary, a, b, state } = f;
  await queued(primary.bind([a], await primary.pick(a)).send, () => {
    fs.renameSync(a, a + '-old');
    fs.mkdirSync(a);
  });
  await queued(primary.bind([a], await primary.pick(a)).send, () => {
    f.db.prepare("UPDATE sessions SET working_dir=? WHERE id='task'").run(b);
  });
  await queued(primary.bind([a], await primary.pick(a)).send, () => { state.generation++; });
  await queued(primary.bind([a], await primary.pick(a)).send, async () => {
    await f.maker.closeSession('task');
    await f.start();
  });
  assert.equal(state.applies, 0);
  assert.deepEqual(f.cold(), []);
  f.hold();
  await assert.rejects(primary.bind([a], await primary.pick(a)).send());
  assert.equal(state.writes, 0);
  assert.equal(state.applies, 0);
});

test('a queued change for a cold session cannot skip a newly attached worker', async t => {
  const f = await setup(t);
  await f.maker.closeSession('task');
  assert.equal(f.maker.getSession('task'), undefined);
  const row = f.db.prepare("SELECT rowid, created_at FROM sessions WHERE id='task'").get();
  await queued(f.primary.bind([f.a], await f.primary.pick(f.a)).send, async () => {
    await f.start();
    f.db.prepare("UPDATE sessions SET rowid=@rowid, created_at=@created_at WHERE id='task'").run(row);
    assert.ok(f.maker.getSession('task'));
  });
  assert.equal(f.state.applies, 0);
  assert.equal(f.state.writes, 0);
  assert.deepEqual(f.cold(), []);
});

test('SQL failure rolls back live authority to the committed roots before unlocking', async t => {
  const f = await setup(t);
  const { primary, a, b } = f;
  await primary.bind([a], await primary.pick(a)).send();
  f.db.exec("CREATE TRIGGER deny_grant BEFORE UPDATE OF writable_dirs ON sessions WHEN NEW.writable_dirs <> OLD.writable_dirs BEGIN SELECT RAISE(ABORT, 'persist failure'); END");
  await assert.rejects(primary.bind([a, b], await primary.pick(b)).send(), /persist failure/);
  assert.deepEqual(f.cold(), [a]);
  assert.deepEqual(f.state.live, [a]);
  assert.ok(f.maker.getSession('task'));
});

test('a silent SQLite zero-row update cannot leave a live expansion', async t => {
  const f = await setup(t);
  f.db.exec("CREATE TRIGGER ignore_grant BEFORE UPDATE OF writable_dirs ON sessions BEGIN SELECT RAISE(IGNORE); END");
  await assert.rejects(f.primary.bind([f.a], await f.primary.pick(f.a)).send());
  assert.deepEqual(f.cold(), []);
  assert.deepEqual(f.state.live, []);
  assert.equal(f.state.applies, 2);
});

test('a retired document cannot authorize rollback and the original worker is closed', async t => {
  const f = await setup(t);
  f.state.afterApply = f.primary.retire;
  await assert.rejects(f.primary.bind([f.a], await f.primary.pick(f.a)).send());
  assert.equal(f.state.applies, 1);
  assert.deepEqual(f.cold(), []);
  assert.deepEqual(f.state.live, []);
  assert.equal(f.maker.getSession('task'), undefined);
});

test('last SQLite pre-send rechecks a directory swapped after live application', async t => {
  const f = await setup(t);
  const exec = f.client.exec.bind(f.client);
  let changed = false;
  t.mock.method(f.client, 'exec', (...args: Parameters<typeof exec>) => {
    if (!changed && args[0].includes('writable_dirs')) {
      changed = true;
      fs.renameSync(f.a, f.a + '-old');
      fs.mkdirSync(f.a);
    }
    return exec(...args);
  });
  await assert.rejects(f.primary.bind([f.a], await f.primary.pick(f.a)).send());
  assert.ok(changed);
  assert.deepEqual(f.cold(), []);
  assert.deepEqual(f.state.live, []);
});

test('hold after commit allows only delivery and losing the writer denies the final reply', async t => {
  const f = await setup(t);
  f.state.afterCommit = f.hold;
  const req = f.primary.bind([f.a], await f.primary.pick(f.a));
  assert.deepEqual(await req.send(), [f.a]);
  assert.deepEqual(f.cold(), [f.a]);
  assert.ok(req.reply());
  f.release();
  assert.equal(req.reply(), false);
});

for (const event of ['disconnect', 'navigation', 'abort', 'switch', 'database', 'retire', 'release']) {
  test('after commit delivery refuses ' + event + ' without another write', async t => {
    const f = await setup(t);
    const req = f.primary.bind([f.a], await f.primary.pick(f.a));
    f.state.afterCommit = () => {
      if (event === 'disconnect') f.primary.disconnect();
      if (event === 'navigation') f.primary.retire();
      if (event === 'abort') req.request.abort();
      if (event === 'switch') commitVolatileAppSession('cloud', 'B', true);
      if (event === 'database') setCurrentDbClient(f.client, 'A');
      if (event === 'retire') f.runtime.retire();
      if (event === 'release') f.release();
    };
    await assert.rejects(req.send());
    assert.equal(req.reply(), false);
    assert.equal(f.state.writes, 1);
    assert.deepEqual(f.cold(), [f.a]);
  });
}

test('lease and account loss inside the session lock cannot write any directory', async t => {
  const f = await setup(t);
  const { primary, a } = f;
  const first = f.window();
  await queued(first.bind([a], await first.pick(a)).send, first.disconnect);
  const second = f.window();
  await queued(second.bind([a], await second.pick(a)).send, second.retire);
  const writer = f.ports.admission;
  await queued(primary.bind([a], await primary.pick(a)).send, () => { f.ports.admission = () => null; });
  f.ports.admission = writer;
  await queued(primary.bind([a], await primary.pick(a)).send, () => { commitVolatileAppSession('cloud', 'B', true); });
  assert.equal(f.state.applies, 0);
  assert.deepEqual(f.cold(), []);
});

for (const mode of ['lifetime', 'connection'] as const) test(mode + ' interrupted hold before SQL denies expansion even when resumed', async t => {
  const f = await setup(t, mode);
  f.state.afterApply = () => { f.hold(); f.state.held = false; };
  await assert.rejects(f.primary.bind([f.a], await f.primary.pick(f.a)).send());
  assert.equal(f.state.writes, 0);
  assert.deepEqual(f.cold(), []);
  assert.deepEqual(f.state.live, []);
});

test('a legacy writer with no delivery method refuses replies during hold', async t => {
  const f = await setup(t);
  const original = f.ports.admission()!;
  const lease = { profile: original.profile, assertCurrent: () => original.assertCurrent() };
  const runtime = createWritableDirectoryRuntime({ ...f.ports, admission: () => lease });
  const req = f.primary.bind([f.a], await f.primary.pick(f.a));
  f.state.afterCommit = f.hold;
  await assert.rejects(runtime.setWritableDirs(req.ctx, 'task', [f.a]));
  assert.deepEqual(f.cold(), [f.a]);
  assert.equal(req.reply(), false);
  runtime.retire();
});
