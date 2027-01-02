import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { Session, type AgentSessionHandle, type Capabilities, type Logger } from '@cindy/maker-core';
import { createShadowSavepoint } from '../../../../desktop/src/main/git-snapshot/gitSnapshotService.js';
import { sessionToCamel } from '../../../../desktop/src/main/localDb/mapper.js';
import { sessions } from '../../../../desktop/src/main/localDb/schema.js';
import { isSendToSessionLockHeldByCurrentCall } from '../../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { prepareSessionRewindWorkspace } from '../../../../desktop/src/main/maker-orchestration/sessionRewindWorkspaceCore.js';
import { gitExec } from '../../../../desktop/src/main/worktree/gitExec.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { openForkDatabase } from '../../test-support/fork-receipt-fixture.js';
import { admitHostProfile } from '../handover-admission.js';
import { createNodeRewindCommit } from './nodeAdaptersRuntime.js';
import { createRestoreWorkspace } from './restoreWorkspace.js';

const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
const temp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-host-')));
let template: string | undefined;
after(() => { if (template) fs.rmSync(template, { force: true, recursive: true }); });

async function seed() {
  const repo = temp();
  const git = (...args: string[]) => gitExec(args, repo);
  await git('init');
  await git('config', 'user.name', 'Fixture');
  await git('config', 'user.email', 'test@example.org');
  await git('config', 'commit.gpgsign', 'false');
  const file = path.join(repo, 'note.txt');
  fs.writeFileSync(file, 'before');
  await git('add', '.');
  await git('commit', '-m', 'base');
  const sessionId = 'source', anchor = 'q';
  const { commit } = await createShadowSavepoint(repo, {
    sessionId, label: 'start', meta: { kind: 'turn-start', anchor },
  });
  assert.ok(commit);
  fs.writeFileSync(file, 'edited');
  await createShadowSavepoint(repo, {
    sessionId, label: 'edit', meta: { kind: 'after-edit', anchor, baselineCommit: commit },
  });
  return repo;
}

async function fixture(
  t: TestContext,
  mode: 'normal' | 'legacy' | 'missing' | 'unsupported' = 'normal',
  expected: { tailTurnsToDrop?: number; ids?: string[]; onDrainAsync?: () => Promise<void> } = {},
) {
  const root = temp();
  const cleanup: Array<() => unknown> = [];
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(async () => {
    try { for (const close of cleanup.reverse()) await close(); }
    finally {
      if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = previous;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const importSource = path.join(root, 'retired');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const workDir = path.join(root, 'repo');
  template ??= await seed();
  fs.cpSync(template, workDir, { recursive: true });
  const file = path.join(workDir, 'note.txt');
  const bytes = () => fs.readFileSync(file, 'utf8');
  const state = { held: false, generation: 1, owner: 'fixture-owner', document: 'original', hold: 1, live: true,
    onDrain() {}, beforeDispatch() {}, afterSql() {}, onNative() {}, afterPublish() {}, dispatched: 0, published: 0, drains: 0 };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.live); },
    verifyRetirement: async directory => ({
      profile: directory, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  cleanup.push(occupancy.release);
  const active = occupancy.admission;
  assert.ok(active);
  const lease = mode === 'legacy' ? { profile, assertCurrent: active.assertCurrent } : active;
  const db = openForkDatabase(profile);
  cleanup.push(() => db.close());
  db.raw.prepare("UPDATE sessions SET working_dir = ?, agent_kind = 'codex'").run(workDir);
  const count = () => db.raw.prepare('SELECT count(*) FROM messages WHERE rewind_at IS NOT NULL').pluck().get();
  const snapshot = () => sessionToCamel({ ...db.db.select().from(sessions).all()[0], messageCount: 0 });
  const controller = new AbortController();
  const replies: Array<() => boolean> = [];
  const caller = {
    owner: { dataOwnerId: db.owner, ownerGeneration: 1 }, caller: 'local' as const, callerDocument: 'original',
    signal: controller.signal, assertCallerAuthorized() { assert.ok(state.live); },
    registerReplyCheck(check: () => boolean) { replies.push(check); },
  };
  const handle = {
    id: 'source-native', finalDispatchGuard: mode !== 'unsupported', setInteractionResolver() {}, async close() {},
    async commitRewindFiles(_user: string, _prior: string, options: { tailTurnsToDrop: number }, dispatch: () => void) {
      assert.equal(options.tailTurnsToDrop, expected.tailTurnsToDrop ?? 1);
      assert.ok(isSendToSessionLockHeldByCurrentCall('source'));
      assert.ok(state.drains > 0);
      state.beforeDispatch();
      dispatch();
      state.dispatched++;
      state.onNative();
      return { sdkSessionId: 'source-native' };
    },
  } as unknown as AgentSessionHandle;
  const session = new Session({ id: 'source', agentKind: 'codex', workDir, handle,
    capabilities: { rewind: { supported: true } } as Capabilities, logger, turnStallMs: 0 });
  cleanup.push(() => session.close());
  const maker = { getSession: (id: string) => id === 'source' ? session : undefined };
  const failures: unknown[] = [];
  const engine = {
    getMaker: () => maker,
    assertWritable(s: Session) { assert.equal(s, session); },
    async drain(s: Session) {
      assert.equal(s, session);
      assert.ok(!isSendToSessionLockHeldByCurrentCall(s.id));
      state.drains++;
      state.onDrain();
      if (expected.onDrainAsync) await expected.onDrainAsync();
    },
    restoreWorkspace: mode === 'missing' ? undefined : createRestoreWorkspace(error => failures.push(error)),
    async publish(s: Session, ids: string[], check: () => void) {
      check();
      assert.equal(s, session);
      const wantIds = expected.ids ?? ['q', 'reply'];
      assert.deepEqual(ids, wantIds);
      assert.equal(count(), wantIds.length);
      state.published++;
      state.afterPublish();
    },
  };
  const createCommit = () => createNodeRewindCommit({
    admission: () => lease, engine: () => engine, holdGeneration: () => state.hold,
    isDocumentCurrent: document => document === state.document,
    readOwner() {
      if (!db.raw.inTransaction && count()) state.afterSql();
      return { dataOwnerId: state.owner, ownerGeneration: state.generation };
    },
  });
  const run = (allowFileRestore = true, workspaceRevision?: string) =>
    createCommit()(['source', 'q', { allowFileRestore, workspaceRevision }], caller);
  const preview = async () => (await prepareSessionRewindWorkspace({
    original: session, current: () => session, ownerRoot: ownerScopedPath(profile, db.owner),
    targetMessageClientId: 'q', userMessages: () => [{ clientId: 'q', createdAt: 1 }], assertCurrent: active.assertCurrent,
  })).revision;
  const undo = async () => (await gitExec(['log', '--format=%B', 'refs/cindy/savepoints/source'], workDir))
    .stdout.match(/^X-Cindy-Kind: rollback-undo$/gm)?.length ?? 0;
  const revoke = (cut: string) => {
    if (cut === 'hold' || cut === 'legacy') { state.held = true; state.hold++; }
    if (cut === 'generation') state.generation++;
    if (cut === 'owner') state.owner = 'next';
    if (cut === 'document') state.document = 'new';
    if (cut === 'lease') active.release();
    if (cut === 'abort') controller.abort();
    if (cut === 'retire') state.live = false;
  };
  const journal = () => {
    const name = fs.readdirSync(profile).find(name => name.startsWith('.rewind-'));
    assert.ok(name);
    return path.join(profile, name);
  };
  const receipt = () => JSON.parse(fs.readFileSync(journal(), 'utf8'));
  const restart = () => { engine.restoreWorkspace = createRestoreWorkspace(error => failures.push(error)); };
  return { journal, receipt, restart, state, session, workDir, file, db, lease, profile, bytes, snapshot, preview, undo, count, run, failures, revoke,
    reply: () => replies.length > 0 && replies.every(check => check()) };
}

for (const files of [true, false]) {
  test('returns the committed Session and publishes ids once, files=' + files, async t => {
    const f = await fixture(t);
    const revision = files ? await f.preview() : undefined;
    f.state.onNative = () => assert.equal(f.bytes(), files ? 'before' : 'edited');
    const result = await f.run(files, revision);
    assert.deepEqual(result, f.snapshot());
    assert.deepEqual(await f.run(files, revision), result);
    assert.equal(f.state.dispatched, 1);
    assert.equal(f.state.published, 1);
    assert.equal(f.count(), 2);
    assert.equal(f.bytes(), files ? 'before' : 'edited');
    assert.ok(f.reply());
    assert.equal(await f.undo(), 0);
  });
}

for (const cut of ['native', 'history', 'concurrent edit']) {
  test('compensates only once or preserves concurrent edits on ' + cut, async t => {
    const f = await fixture(t);
    if (cut === 'history') f.db.raw.exec("CREATE TRIGGER reject_history BEFORE UPDATE OF rewind_at ON messages BEGIN SELECT RAISE(ABORT,'reject'); END");
    f.state.onNative = () => {
      assert.equal(f.bytes(), 'before');
      if (cut === 'concurrent edit') fs.writeFileSync(f.file, 'user');
      if (cut !== 'history') throw Error('native reply lost');
    };
    await assert.rejects(f.run(), { code: 'RESULT_UNKNOWN' });
    await assert.rejects(f.run(), { code: 'RESULT_UNKNOWN' });
    assert.equal(f.state.dispatched, 1);
    assert.equal(f.state.published, 0);
    assert.equal(f.count(), 0);
    assert.equal(f.bytes(), cut === 'concurrent edit' ? 'user' : 'edited');
    assert.equal(await f.undo(), cut === 'concurrent edit' ? 0 : 1);
    assert.equal(f.failures.length, cut === 'concurrent edit' ? 1 : 0);
  });
}

for (const cut of ['missing', 'unsupported', 'busy', 'drain', 'preview', 'file', 'directory', 'hold', 'generation', 'owner', 'lease', 'document', 'abort']) {
  test('declines before changing files or history on ' + cut, async t => {
    const f = await fixture(t, cut === 'missing' || cut === 'unsupported' ? cut : 'normal');
    const revision = cut === 'file' ? await f.preview() : cut === 'preview' ? 'stale' : undefined;
    f.state.onDrain = () => {
      if (cut === 'drain') throw Error('drain failed');
      if (cut === 'busy') t.mock.method(f.session, 'isTurnRunning', () => true);
      if (cut === 'file') fs.writeFileSync(f.file, 'updated');
      if (cut === 'directory') {
        fs.renameSync(f.workDir, f.workDir + '-old');
        fs.cpSync(f.workDir + '-old', f.workDir, { recursive: true });
      }
      f.revoke(cut);
    };
    await assert.rejects(f.run(true, revision));
    assert.equal(f.count(), 0);
    assert.equal(f.state.dispatched, 0);
    assert.equal(f.bytes(), cut === 'file' ? 'updated' : 'edited');
    assert.equal(await f.undo(), 0);
  });
}

for (const cut of ['hold', 'legacy', 'generation', 'owner', 'lease', 'document', 'abort', 'retire']) {
  test('committed receipt and original recipient on ' + cut, async t => {
    const f = await fixture(t, cut === 'legacy' ? cut : 'normal');
    f.state.afterSql = () => { f.state.afterSql = () => {}; f.revoke(cut); };
    if (cut === 'hold') assert.deepEqual(await f.run(), f.snapshot());
    else await assert.rejects(f.run());
    assert.equal(f.count(), 2);
    assert.equal(f.bytes(), 'before');
    assert.equal(f.state.dispatched, 1);
    assert.equal(f.state.published, Number(cut === 'hold'));
    assert.equal(f.reply(), cut === 'hold');
    assert.equal(await f.undo(), 0);
  });
}

test('a lost Session reply never repeats native rollback, history or publication', async t => {
  const f = await fixture(t);
  f.state.afterPublish = () => f.revoke('abort');
  await assert.rejects(f.run());
  assert.equal(f.count(), 2);
  assert.equal(f.bytes(), 'before');
  assert.equal(f.state.published, 1);
  assert.equal(f.state.dispatched, 1);
  assert.equal(await f.undo(), 0);
  assert.ok(!f.reply());
});

test('rejects a replacement engine while draining before the first file write', async t => {
  const f = await fixture(t);
  f.state.onDrain = () => { t.mock.getter(f.session, 'sdkSessionId', () => 'next'); };
  await assert.rejects(f.run(), { code: 'PRECONDITION_FAILED' });
  assert.equal(f.state.dispatched, 0);
  assert.equal(f.count(), 0);
  assert.equal(f.bytes(), 'edited');
});

test('conversation-only history is delivered through hold without touching the workspace', async t => {
  const f = await fixture(t);
  f.state.afterSql = () => { f.state.afterSql = () => {}; f.revoke('hold'); };
  assert.deepEqual(await f.run(false), f.snapshot());
  assert.equal(f.bytes(), 'edited');
  assert.equal(f.count(), 2);
  assert.ok(f.reply());
});

test('an incomplete Git plan cannot degrade to conversation-only', async t => {
  const f = await fixture(t);
  await gitExec(['update-ref', '-d', 'refs/cindy/savepoints/source'], f.workDir);
  await assert.rejects(f.run(), { code: 'REWIND_UNSUPPORTED_HISTORY' });
  assert.equal(f.count(), 0);
  assert.equal(f.state.dispatched, 0);
  assert.equal(f.bytes(), 'edited');
});

for (const cut of ['before dispatch', 'locked conflict', 'temporary hold']) {
  test('fresh port retries the same anchor after ' + cut, async t => {
    const f = await fixture(t);
    let injected = false;
    const rename = fs.renameSync;
    const spy = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      rename(from, to);
      if (injected || !path.basename(String(to)).startsWith('.rewind-') || !f.receipt().restoring) return;
      if (cut === 'locked conflict') fs.writeFileSync(f.file, 'drift');
      if (cut === 'temporary hold') f.revoke('hold');
      injected = cut !== 'before dispatch';
    });
    f.state.beforeDispatch = () => {
      if (cut !== 'before dispatch') return;
      injected = true;
      throw Error('temporarily offline');
    };
    await assert.rejects(f.run());
    spy.mock.restore();
    assert.ok(injected);
    assert.equal(f.count(), 0);
    assert.equal(f.state.dispatched, 0);
    assert.equal(f.bytes(), cut === 'locked conflict' ? 'drift' : 'edited');
    assert.equal(await f.undo(), Number(cut === 'before dispatch'));
    f.state.held = false;
    f.state.beforeDispatch = () => {};
    f.restart();
    assert.deepEqual(await f.run(), f.snapshot());
    assert.equal(f.state.dispatched, 1);
    assert.equal(f.count(), 2);
    assert.equal(f.bytes(), 'before');
  });
}

test('interrupted file write preserves the reconciliation barrier across restart', async t => {
  const f = await fixture(t);
  const check = t.mock.method(f.session, 'isTurnRunning', () => {
    if (f.bytes() === 'before' && !f.state.held) f.revoke('hold');
    return false;
  });
  await assert.rejects(f.run());
  check.mock.restore();
  assert.equal(f.bytes(), 'before');
  assert.equal(f.state.dispatched, 0);
  assert.equal(f.receipt().restoring, true);
  assert.notEqual(f.receipt().restored, true);
  const saved = fs.readFileSync(f.journal());
  f.state.held = false;
  f.restart();
  await assert.rejects(f.run(), /reconciliation/);
  await assert.rejects(f.run(false), /reconciliation/);
  assert.deepEqual(fs.readFileSync(f.journal()), saved);
  assert.equal(f.count(), 0);
  assert.equal(f.state.dispatched, 0);
});

test('failed compensation before dispatch blocks both retry modes', async t => {
  const f = await fixture(t);
  f.state.beforeDispatch = () => { fs.writeFileSync(f.file, 'manual'); throw Error('offline'); };
  await assert.rejects(f.run());
  assert.equal(f.failures.length, 1);
  assert.equal(f.receipt().restoring, true);
  assert.notEqual(f.receipt().restored, true);
  f.restart();
  await assert.rejects(f.run(), /reconciliation/);
  await assert.rejects(f.run(false), /reconciliation/);
  assert.equal(f.bytes(), 'manual');
  assert.equal(f.count(), 0);
  assert.equal(f.state.dispatched, 0);
});

test('readTimeline breaks same-millisecond created_at ties by id like tx.ts under slow-disk drain and refuses inverted native order', async t => {
  const slowGate = Promise.withResolvers<void>();
  const f = await fixture(t, 'normal', {
    tailTurnsToDrop: 1,
    ids: ['q', 'reply'],
    onDrainAsync: () => slowGate.promise,
  });
  f.db.raw.prepare('DELETE FROM messages').run();
  f.db.raw.prepare(
    "INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, 'source', ?, ?, ?)",
  ).run('a-kept', 'kept-turn', 'user', '"kept"', 10);
  f.db.raw.prepare(
    "INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, 'source', ?, ?, ?)",
  ).run('z-target', 'q', 'user', '"question"', 10);
  f.db.raw.prepare(
    "INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, 'source', ?, ?, ?)",
  ).run('reply', 'reply', 'assistant', '"answer"', 11);

  const keptFile = path.join(f.workDir, 'kept.txt');
  fs.writeFileSync(keptFile, 'kept-v1');
  const { commit: keptCommit } = await createShadowSavepoint(f.workDir, {
    sessionId: 'source',
    label: 'kept-start',
    meta: { kind: 'turn-start', anchor: 'kept-turn' },
  });
  assert.ok(keptCommit);
  fs.writeFileSync(keptFile, 'kept-v2');
  await createShadowSavepoint(f.workDir, {
    sessionId: 'source',
    label: 'kept-after',
    meta: { kind: 'after-edit', anchor: 'kept-turn', baselineCommit: keptCommit },
  });

  const profileDir = path.join(path.dirname(f.workDir), 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const expectedRevision = (await prepareSessionRewindWorkspace({
    original: f.session,
    current: () => f.session,
    ownerRoot: ownerScopedPath(profileDir, f.db.owner),
    targetMessageClientId: 'q',
    userMessages: () => [{ clientId: 'q', createdAt: 10 }],
    assertCurrent() {},
  })).revision;

  const pending = f.run(true, expectedRevision);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.state.dispatched, 0);
  slowGate.resolve();
  await pending;
  assert.equal(f.state.dispatched, 1);
  assert.equal(f.state.published, 1);
  assert.equal(f.bytes(), 'before');
  assert.equal(fs.readFileSync(keptFile, 'utf8'), 'kept-v2');
  assert.equal(
    f.db.raw.prepare("SELECT rewind_at FROM messages WHERE client_id = 'kept-turn'").pluck().get(),
    null,
  );

  const inverted = await fixture(t, 'normal', { tailTurnsToDrop: 1 });
  inverted.db.raw.prepare('DELETE FROM messages').run();
  inverted.db.raw.prepare(
    "INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, 'source', ?, ?, ?)",
  ).run('z-first', 'first-turn', 'user', '"first"', 10);
  inverted.db.raw.prepare(
    "INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, 'source', ?, ?, ?)",
  ).run('a-second', 'q', 'user', '"second"', 10);
  inverted.db.raw.prepare(
    "INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, 'source', ?, ?, ?)",
  ).run('reply', 'reply', 'assistant', '"answer"', 11);
  await assert.rejects(inverted.run(), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.equal(inverted.state.dispatched, 0);
  assert.equal(inverted.count(), 0);
  assert.equal(inverted.bytes(), 'edited');

  const direct = await fixture(t);
  direct.db.raw.prepare('DELETE FROM messages').run();
  direct.db.raw.prepare(
    "INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, 'source', ?, ?, ?)",
  ).run('z-third', 'third-turn', 'user', '"third"', 10);
  direct.db.raw.prepare(
    "INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, 'source', ?, ?, ?)",
  ).run('p-second', 'second-turn', 'user', '"second"', 10);
  direct.db.raw.prepare(
    "INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, 'source', ?, ?, ?)",
  ).run('m-target', 'q', 'user', '"question"', 10);
  direct.db.raw.prepare(
    "INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, 'source', ?, ?, ?)",
  ).run('a-kept', 'kept-turn', 'user', '"kept"', 10);
  direct.db.raw.prepare(
    "INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, 'source', ?, ?, ?)",
  ).run('reply', 'reply', 'assistant', '"answer"', 11);

  const directKeptFile = path.join(direct.workDir, 'kept-inverted.txt');
  fs.writeFileSync(directKeptFile, 'kept-v1');
  const { commit: directKeptCommit } = await createShadowSavepoint(direct.workDir, {
    sessionId: 'source',
    label: 'kept-start',
    meta: { kind: 'turn-start', anchor: 'kept-turn' },
  });
  assert.ok(directKeptCommit);
  fs.writeFileSync(directKeptFile, 'kept-v2');
  await createShadowSavepoint(direct.workDir, {
    sessionId: 'source',
    label: 'kept-after',
    meta: { kind: 'after-edit', anchor: 'kept-turn', baselineCommit: directKeptCommit },
  });

  const directLaterFile = path.join(direct.workDir, 'later-inverted.txt');
  fs.writeFileSync(directLaterFile, 'later-v1');
  const { commit: directLaterCommit } = await createShadowSavepoint(direct.workDir, {
    sessionId: 'source',
    label: 'later-start',
    meta: { kind: 'turn-start', anchor: 'second-turn' },
  });
  assert.ok(directLaterCommit);
  fs.writeFileSync(directLaterFile, 'later-v2');
  await createShadowSavepoint(direct.workDir, {
    sessionId: 'source',
    label: 'later-after',
    meta: { kind: 'after-edit', anchor: 'second-turn', baselineCommit: directLaterCommit },
  });

  const directThirdFile = path.join(direct.workDir, 'third-inverted.txt');
  fs.writeFileSync(directThirdFile, 'third-v1');
  const { commit: directThirdCommit } = await createShadowSavepoint(direct.workDir, {
    sessionId: 'source',
    label: 'third-start',
    meta: { kind: 'turn-start', anchor: 'third-turn' },
  });
  assert.ok(directThirdCommit);
  fs.writeFileSync(directThirdFile, 'third-v2');
  await createShadowSavepoint(direct.workDir, {
    sessionId: 'source',
    label: 'third-after',
    meta: { kind: 'after-edit', anchor: 'third-turn', baselineCommit: directThirdCommit },
  });

  const observedTimelines: Array<Array<{ clientId: string; createdAt: number }>> = [];
  const wrappedClient = {
    drizzle: direct.db.client.drizzle,
    withMemberDatabase<T>(fn: (raw: typeof direct.db.raw) => T): T {
      const result = direct.db.client.withMemberDatabase!(fn);
      if (
        Array.isArray(result) &&
        result.length > 0 &&
        typeof result[0] === 'object' &&
        result[0] !== null &&
        'clientId' in result[0] &&
        'createdAt' in result[0]
      ) {
        observedTimelines.push(result as Array<{ clientId: string; createdAt: number }>);
      }
      return result;
    },
  };
  let publishedIds: string[] = [];
  const restorer = createRestoreWorkspace(error => direct.failures.push(error));
  await restorer.rewind(
    {
      allowFileRestore: true,
      authority: {
        original: direct.session,
        current: () => direct.session,
        clearBoundary: () => null,
        assertWriter() {},
        assertRecipient() {},
      },
      args: {
        sessionId: 'source',
        targetMessageId: 'm-target',
        targetClientId: 'q',
        targetCreatedAt: 10,
        expectedClearedAt: null,
        now: 20,
      },
      effects: {
        native: {
          finalDispatchGuard: true,
          async send(_session, markDispatched) {
            markDispatched();
            return { sdkSessionId: 'source-native' };
          },
        },
        async publish(ids, check) {
          check();
          publishedIds = ids;
        },
      },
    },
    async () => {},
    direct.lease,
    { client: wrappedClient as unknown as typeof direct.db.client, userId: direct.db.owner, clientEpoch: 1 },
    () => {},
  );

  const expectedTimeline = [
    { clientId: 'q', createdAt: 10 },
    { clientId: 'second-turn', createdAt: 10 },
    { clientId: 'third-turn', createdAt: 10 },
  ];
  assert.ok(observedTimelines.length > 0);
  for (const timeline of observedTimelines) {
    assert.deepEqual(timeline, expectedTimeline);
  }
  const txRewoundUserTurns = direct.db.raw
    .prepare(
      "SELECT client_id AS clientId, created_at AS createdAt FROM messages WHERE session_id = 'source' AND role = 'user' AND rewind_at IS NOT NULL ORDER BY created_at, id",
    )
    .all() as Array<{ clientId: string; createdAt: number }>;
  assert.deepEqual(txRewoundUserTurns, expectedTimeline);
  assert.deepEqual([...publishedIds].sort(), ['q', 'reply', 'second-turn', 'third-turn']);
  assert.equal(
    direct.db.raw.prepare("SELECT rewind_at FROM messages WHERE client_id = 'kept-turn'").pluck().get(),
    null,
  );
  assert.equal(direct.bytes(), 'before');
  assert.equal(fs.existsSync(directLaterFile), false);
  assert.equal(fs.existsSync(directThirdFile), false);
  assert.equal(fs.readFileSync(directKeptFile, 'utf8'), 'kept-v2');
});
