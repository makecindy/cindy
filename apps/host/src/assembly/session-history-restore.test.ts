import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { after, test, type TestContext } from 'node:test';
import { bindSessionHistoryRestore } from './session-history-restore.js';
import { bindHistoryRoot, digestHistoryBytes, type BoundHistoryRoot } from '../../../desktop/src/main/turn-change-set/workspaceHistoryWriteCore.js';
import { applyHistoryPatch } from '../../../desktop/src/main/turn-change-set/turnChangeApplyCore.js';
import { commitGuardedRewind } from '../../../desktop/src/main/maker-orchestration/sessionRewindCommitCore.js';
import { listTurnChangeSets } from '../../../desktop/src/main/turn-change-set/store.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { WorkerThreadTransport } from '../../../desktop/src/main/localDb/client/WorkerThreadTransport.js';
import { readRewindHistoryState, tx } from '../../../desktop/src/main/localDb/worker/opHandlers/tx.js';
import Database from 'better-sqlite3';
import { openForkDatabase } from '../test-support/fork-receipt-fixture.js';

const gitApply = ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', 'apply'];
const testDirectories: string[] = [];

after(() => {
  for (const root of testDirectories) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'history-restore-')));
  testDirectories.push(root);
  return root;
}

function patch() {
  const root = fixture();
  const work = path.join(root, 'workspace');
  fs.mkdirSync(path.join(work, 'dir'), { recursive: true });
  const file = path.join(work, 'dir', 'file');
  fs.writeFileSync(file, 'old\n');
  const diff = '--- a/dir/file\n+++ b/dir/file\n@@ -1 +1 @@\n-old\n+new\n';
  let commands = 0;
  let published = 0;
  let crash = false;
  function run() {
    const workspace = bindHistoryRoot(work);
    return applyHistoryPatch({ workspace, records: bindHistoryRoot(root), assertCurrent() {}, record: 'intent', direction: 'reapply', detailDigest: digestHistoryBytes(diff),
      prepare() {
        workspace.read('dir/file');
        return [{ path: 'dir/file', before: digestHistoryBytes('old\n'), after: digestHistoryBytes('new\n') }];
      },
      async apply(beforeSend) {
        beforeSend();
        commands++;
        execFileSync('git', [...gitApply, '-'], { cwd: work, input: diff });
      },
      async publish(check) {
        if (crash) throw new Error('lost state publication');
        check();
        published++;
      },
    });
  }
  return { root, work, run, fail(value: boolean) { crash = value; }, counts: () => [commands, published] };
}

test('a restarted change completes publication after Git applied the patch exactly once', async () => {
  const f = patch();
  f.fail(true);
  await assert.rejects(f.run(), /lost state/);
  f.fail(false);
  assert.equal(await f.run(), false);
  assert.deepEqual(f.counts(), [1, 1]);
});

test('damaged stored action state cannot erase neighboring change sets', async () => {
  const root = fixture();
  configureUserDataDir(root);
  const dir = path.join(root, 'turn-change-sets', 'source');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'action-state.json'), '{');
  await assert.rejects(listTurnChangeSets('source'));
  assert.equal(fs.readFileSync(path.join(dir, 'action-state.json'), 'utf8'), '{');
});

test('a replaced workspace parent blocks recovery even with identical file contents', async () => {
  const f = patch();
  f.fail(true);
  await assert.rejects(f.run(), /lost state/);
  const parent = path.join(f.work, 'dir');
  fs.renameSync(parent, parent + '-retired');
  fs.mkdirSync(parent);
  fs.writeFileSync(path.join(parent, 'file'), 'new\n');
  f.fail(false);
  await assert.rejects(f.run(), /identity changed/);
  assert.deepEqual(f.counts(), [1, 0]);
});

const args = { sessionId: 'source', targetMessageId: 'q', targetClientId: 'q', targetCreatedAt: 1,
  expectedClearedAt: null, requireHistoryWriter: true as const, now: 10 };

for (const inline of [false, true]) {
  test('rewind validates writer, anchor and clear boundary inside SQLite, inline=' + inline, async t => {
    const root = fixture();
    const f = openForkDatabase(root);
    t.after(() => f.close());
    const worker = inline ? new WorkerThreadTransport({ useInlineWorker: true, dbPath: path.join(root, 'sessions.db'), drizzleDir: root }) : null;
    t.after(async () => { await worker?.close(); });
    const run = async (values = args, check?: () => void) => {
      const call = { name: 'rewind.commit', args: values };
      return worker ? worker.send('tx', call, undefined, check) : tx(f.raw, call, check);
    };
    await assert.rejects(run(), /writer is unavailable/);
    await assert.rejects(run({ ...args, targetClientId: 'different' }, () => {}), /anchor changed/);
    f.raw.prepare('UPDATE sessions SET cleared_at=2').run();
    await assert.rejects(run(args, () => {}), /CLEAR_GENERATION_CHANGED/);
    f.raw.prepare('UPDATE sessions SET cleared_at=NULL').run();
    let checks = 0;
    await assert.rejects(run(args, () => { if (++checks === (inline ? 3 : 2)) throw Error('writer changed'); }), /writer changed|transaction expired/);
    assert.equal(f.raw.prepare('SELECT count(*) FROM messages WHERE rewind_at IS NOT NULL').pluck().get(), 0);
    await run(args, () => {});
    assert.ok(f.raw.prepare('SELECT count(*) FROM messages WHERE rewind_at IS NOT NULL').pluck().get());
  });
}

test('conversation rewind skips files and refuses a delayed send after lease withdrawal', async t => {
  for (const revoke of [false, true]) {
    const root = fixture();
    const f = openForkDatabase(root);
    t.after(() => f.close());
    const original = {};
    let valid = true;
    let sends = 0;
    let publications = 0;
    const live = bindSessionHistoryRestore(root, { profile: root, assertCurrent() {
      if (!valid) throw Error('retired writer');
    } }, () => {});
    const result = live.rewind({ args, allowFileRestore: false,
      authority: { original, current: () => original, clearBoundary: () => null, assertWriter() {}, assertRecipient() {} },
      effects: { async restoreWorkspace() { assert.fail('Files must stay unchanged'); },
        native: { finalDispatchGuard: true, async send(_, check) { await Promise.resolve(); valid = !revoke; check(); sends++; return {}; } },
        async publish(_, check) { check(); publications++; },
      },
    }, async () => {});
    if (revoke) await assert.rejects(result, /retired writer/);
    else await result;
    assert.deepEqual([sends, publications], revoke ? [0, 0] : [1, 1]);
  }
});

function rewindHarness(t: TestContext) {
  const root = fixture();
  const db = openForkDatabase(root);
  t.after(() => db.close());
  db.raw.prepare(`INSERT INTO messages (id, client_id, session_id, role, content, created_at)
    VALUES ('q2', 'q2', 'source', 'user', '"again"', 3), ('a2', 'reply2', 'source', 'assistant', '"later"', 4)`).run();
  const counts = { stops: 0, restores: 0, sends: 0, commits: 0, publications: 0 };
  const faults = { stop: false, send: false, receipt: false, revokeBeforeSend: false, revoked: false,
    revokeBeforeRestore: false, revokeAfterRestore: false, restoredReceiptFails: false };
  const original = {};
  const receipts = (): BoundHistoryRoot => {
    const bound = bindHistoryRoot(root);
    return { ...bound, publish(relative, value, beforeWrite) {
      if (faults.restoredReceiptFails && (value as { restored?: boolean }).restored)
        throw Object.assign(Error('EIO: restored receipt'), { code: 'EIO' });
      bound.publish(relative, value, beforeWrite);
    } };
  };
  const run = (values = args, allowFileRestore = false) => commitGuardedRewind({
    args: values, allowFileRestore, records: receipts(), record: 'receipt',
    authority: { original, current: () => original, clearBoundary: () => null, assertRecipient() {},
      assertWriter() { if (faults.revoked) throw Error('retired writer'); } },
    effects: {
      historyState: ({ anchor, clear, requireLatestUser }) => readRewindHistoryState(db.raw, { ...anchor, clear, requireLatestUser }),
      async stop(_, check) { check(); counts.stops++; if (faults.stop) throw Error('stop failed'); },
      async restoreWorkspace(beforeWrite) {
        if (faults.revokeBeforeRestore) faults.revoked = true;
        beforeWrite();
        counts.restores++;
        if (faults.revokeAfterRestore) faults.revoked = true;
      },
      native: { finalDispatchGuard: true, async send(_, beforeSend) {
        await Promise.resolve();
        if (faults.revokeBeforeSend) faults.revoked = true;
        beforeSend();
        counts.sends++;
        if (faults.send) throw Error('native failed');
        return {};
      } },
      async commit(values, check) {
        const ids = tx(db.raw, { name: 'rewind.commit', args: values }, check) as string[];
        counts.commits++;
        if (faults.receipt) throw Error('unknown SQL receipt');
        return ids;
      },
      async publish(_, check) { check(); counts.publications++; },
    },
  });
  const later = { ...args, targetMessageId: 'q2', targetClientId: 'q2', targetCreatedAt: 3, now: 20 };
  return { db, run, counts, faults, later, visible: (id: string) =>
    db.raw.prepare('SELECT rewind_at IS NULL FROM messages WHERE id=?').pluck().get(id) === 1 };
}

test('an uncertain SQLite receipt after native rollback survives restart without resending', async t => {
  const h = rewindHarness(t);
  h.faults.receipt = true;
  await assert.rejects(h.run(), /unknown SQL receipt/);
  await assert.rejects(h.run(), /already committed/);
  assert.deepEqual([h.counts.sends, h.counts.commits], [1, 1]);
  assert.equal(h.db.raw.prepare('SELECT rewind_at FROM messages WHERE id=?').pluck().get('q'), args.now);
});

test('a landed rewind with an unfinished receipt does not block rewinding another message', async t => {
  const h = rewindHarness(t);
  h.faults.receipt = true;
  await assert.rejects(h.run(h.later), /unknown SQL receipt/);
  h.faults.receipt = false;
  await h.run();
  assert.deepEqual([h.visible('q'), h.visible('q2')], [false, false]);
  assert.deepEqual([h.counts.sends, h.counts.commits, h.counts.publications], [2, 2, 1]);
});

test('a rewind that failed before native dispatch can be replaced by any rewind', async t => {
  const h = rewindHarness(t);
  h.faults.stop = true;
  await assert.rejects(h.run(h.later), /stop failed/);
  h.faults.stop = false;
  await h.run();
  assert.equal(h.visible('q'), false);
  assert.deepEqual([h.counts.sends, h.counts.commits], [1, 1]);
});

test('a rewind interrupted after native dispatch is reconciled by retrying the same message', async t => {
  const h = rewindHarness(t);
  h.faults.send = true;
  await assert.rejects(h.run(h.later), /native failed/);
  h.faults.send = false;
  await assert.rejects(h.run(), /requires reconciliation/);
  assert.equal(h.counts.sends, 1);
  await h.run(h.later);
  await h.run();
  assert.deepEqual([h.visible('q'), h.visible('q2')], [false, false]);
  assert.deepEqual([h.counts.sends, h.counts.commits], [3, 2]);
});

test('reconciling a dispatched rewind does not restore the workspace files a second time', async t => {
  const h = rewindHarness(t);
  h.faults.send = true;
  await assert.rejects(h.run(h.later, true), /native failed/);
  h.faults.send = false;
  await h.run(h.later, true);
  assert.equal(h.visible('q2'), false);
  assert.deepEqual([h.counts.restores, h.counts.sends, h.counts.commits], [1, 2, 1]);
});

test('a dispatched rewind first sent without file restore still restores files once when retried with restore', async t => {
  const h = rewindHarness(t);
  h.faults.send = true;
  await assert.rejects(h.run(h.later, false), /native failed/);
  h.faults.send = false;
  h.faults.stop = true;
  await assert.rejects(h.run(h.later, true), /stop failed/);
  h.faults.stop = false;
  await h.run(h.later, true);
  assert.equal(h.visible('q2'), false);
  assert.deepEqual([h.counts.restores, h.counts.commits, h.counts.publications], [1, 1, 1]);
});

test('a restore whose completion was never recorded is not replayed over later edits', async t => {
  for (const fault of ['restoredReceiptFails', 'revokeAfterRestore'] as const) {
    const h = rewindHarness(t);
    h.faults[fault] = true;
    await assert.rejects(h.run(h.later, true), fault === 'revokeAfterRestore' ? /retired writer/ : /EIO/);
    h.faults[fault] = false;
    h.faults.revoked = false;
    await assert.rejects(h.run(h.later, true), /restore requires reconciliation/);
    await assert.rejects(h.run(args, true), /restore requires reconciliation/);
    assert.deepEqual([h.counts.restores, h.counts.sends, h.counts.commits], [1, 0, 0], fault);
  }
});

test('a lease withdrawn before the restore writes leaves a clean retry', async t => {
  const h = rewindHarness(t);
  h.faults.revokeBeforeRestore = true;
  await assert.rejects(h.run(h.later, true), /retired writer/);
  h.faults.revokeBeforeRestore = false;
  h.faults.revoked = false;
  await h.run(h.later, true);
  assert.equal(h.visible('q2'), false);
  assert.deepEqual([h.counts.restores, h.counts.sends, h.counts.commits], [1, 1, 1]);
});

test('retrying a dispatched rewind keeps it unreconciled even when the retry fails before dispatch', async t => {
  const h = rewindHarness(t);
  h.faults.send = true;
  await assert.rejects(h.run(h.later), /native failed/);
  h.faults.send = false;
  h.faults.stop = true;
  await assert.rejects(h.run(h.later), /stop failed/);
  h.faults.stop = false;
  await assert.rejects(h.run(), /requires reconciliation/);
  assert.deepEqual([h.counts.sends, h.counts.commits], [1, 0]);
});

test('the eligibility read sees one snapshot when a clear commits between its statements', async t => {
  const root = fixture();
  const db = openForkDatabase(root);
  t.after(() => db.close());
  db.raw.pragma('journal_mode = WAL');
  const other = new Database(path.join(root, 'sessions.db'));
  t.after(() => other.close());
  const clearBetweenReads = () => other.transaction(() => {
    other.prepare('UPDATE sessions SET cleared_at = 5 WHERE id = ?').run('source');
    other.prepare('UPDATE messages SET rewind_at = 5 WHERE id = ?').run('q');
  })();
  const interleaved = new Proxy(db.raw, { get(target, key) {
    if (key === 'prepare') return (sql: string) => {
      const statement = target.prepare(sql);
      if (!sql.includes('cleared_at FROM sessions')) return statement;
      return { get: (...values: unknown[]) => { const row = statement.get(...values); clearBetweenReads(); return row; } };
    };
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const target = { sessionId: 'source', messageId: 'q', clientId: 'q', createdAt: 1, clear: null, requireLatestUser: false };
  assert.equal(readRewindHistoryState(interleaved, target), 'eligible');
  assert.equal(readRewindHistoryState(db.raw, target), 'clear_mismatch');
});

test('a writer withdrawn at the final send guard leaves no dispatch to reconcile', async t => {
  const h = rewindHarness(t);
  h.faults.revokeBeforeSend = true;
  await assert.rejects(h.run(h.later), /retired writer/);
  h.faults.revokeBeforeSend = false;
  h.faults.revoked = false;
  await h.run();
  assert.equal(h.visible('q'), false);
  assert.deepEqual([h.counts.sends, h.counts.commits], [1, 1]);
});

test('Host refuses native dispatch when history moved its clear boundary past the cached session', async t => {
  const root = fixture();
  const f = openForkDatabase(root);
  t.after(() => f.close());
  f.raw.prepare('UPDATE sessions SET cleared_at = 10').run();
  const original = {};
  let sends = 0;
  const host = bindSessionHistoryRestore(root, { profile: root, assertCurrent() {} }, () => {});
  await assert.rejects(host.rewind({ args, allowFileRestore: false,
    authority: { original, current: () => original, clearBoundary: () => null, assertWriter() {}, assertRecipient() {} },
    effects: { native: { finalDispatchGuard: true, async send(_, beforeSend) { beforeSend(); sends++; return {}; } },
      async publish() { assert.fail(); } },
  }, async () => {}), /not eligible: clear_mismatch/);
  assert.equal(sends, 0);
  assert.equal(f.raw.prepare('SELECT count(*) FROM messages WHERE rewind_at IS NOT NULL').pluck().get(), 0);
});

function hostRewind(t: TestContext, clear: number | null) {
  const root = fixture();
  const f = openForkDatabase(root);
  t.after(() => f.close());
  const counts = { stops: 0, sends: 0, publications: 0 };
  let failPublication = false;
  let beforeDelivery = () => {};
  const original = {};
  const host = bindSessionHistoryRestore(root, { profile: root, assertCurrent() {} }, () => {});
  const run = (values: Omit<typeof args, 'expectedClearedAt'> & { expectedClearedAt: number | null; requireLatestUser?: boolean }) => host.rewind({ args: values, allowFileRestore: false,
    authority: { original, current: () => original, clearBoundary: () => clear, assertWriter() {}, assertRecipient() {} },
    effects: {
      async stop(_, check) { check(); counts.stops++; },
      native: { finalDispatchGuard: true, async send(_, beforeSend) { beforeSend(); counts.sends++; return {}; } },
      async publish(_, check) {
        await Promise.resolve();
        beforeDelivery();
        check();
        counts.publications++;
        if (failPublication) throw Error('delivery failed');
      },
    },
  }, async () => {});
  return { f, counts, run, failPublication(value: boolean) { failPublication = value; },
    beforeDelivery(value: () => void) { beforeDelivery = value; } };
}

test('Host refuses to stop or dispatch a rewind that SQLite would reject', async t => {
  const cleared = hostRewind(t, 10);
  cleared.f.raw.prepare('UPDATE sessions SET cleared_at = 10').run();
  await assert.rejects(cleared.run({ ...args, expectedClearedAt: 10 }), /not eligible: clear_mismatch/);
  assert.deepEqual([cleared.counts.stops, cleared.counts.sends], [0, 0]);

  const latest = hostRewind(t, null);
  latest.f.raw.prepare(`INSERT INTO messages (id, client_id, session_id, role, content, created_at)
    VALUES ('q2', 'q2', 'source', 'user', '"again"', 3)`).run();
  await assert.rejects(latest.run({ ...args, requireLatestUser: true }), /not eligible: not_latest_user/);
  assert.deepEqual([latest.counts.stops, latest.counts.sends], [0, 0]);
  assert.equal(latest.f.raw.prepare('SELECT count(*) FROM messages WHERE rewind_at IS NOT NULL').pluck().get(), 0);
});

test('a committed receipt from an older clear generation is never delivered again', async t => {
  const h = hostRewind(t, null);
  h.failPublication(true);
  await assert.rejects(h.run(args), /delivery failed/);
  h.failPublication(false);
  h.f.raw.prepare('UPDATE sessions SET cleared_at = 10').run();
  await assert.rejects(h.run(args), /not eligible: clear_mismatch/);
  assert.deepEqual([h.counts.sends, h.counts.publications], [1, 1]);
});

test('a newer user message during stop or file restore stops the rewind before it acts', async t => {
  for (const phase of ['stop', 'restore'] as const) {
    const root = fixture();
    const f = openForkDatabase(root);
    t.after(() => f.close());
    const acted = { stops: 0, writes: 0, sends: 0 };
    const addNewerUser = () => f.raw.prepare(`INSERT INTO messages (id, client_id, session_id, role, content, created_at)
      VALUES ('q2', 'q2', 'source', 'user', '"again"', 3)`).run();
    const original = {};
    const host = bindSessionHistoryRestore(root, { profile: root, assertCurrent() {} }, () => {});
    await assert.rejects(host.rewind({ args: { ...args, requireLatestUser: true }, allowFileRestore: true,
      authority: { original, current: () => original, clearBoundary: () => null, assertWriter() {}, assertRecipient() {} },
      effects: {
        async stop(_, beforeStop) { await Promise.resolve(); if (phase === 'stop') addNewerUser(); beforeStop(); acted.stops++; },
        async restoreWorkspace(beforeWrite) { await Promise.resolve(); if (phase === 'restore') addNewerUser(); beforeWrite(); acted.writes++; },
        native: { finalDispatchGuard: true, async send(_, beforeSend) { beforeSend(); acted.sends++; return {}; } },
        async publish() { assert.fail(); },
      },
    }, async () => {}), /not eligible: not_latest_user/);
    assert.deepEqual(acted, phase === 'stop' ? { stops: 0, writes: 0, sends: 0 } : { stops: 1, writes: 0, sends: 0 });
  }
});

test('a committed receipt is not delivered once history moves while delivery waits', async t => {
  const changes = {
    clear: (db: ReturnType<typeof openForkDatabase>['raw']) => db.prepare('UPDATE sessions SET cleared_at = 10').run(),
    deleted: (db: ReturnType<typeof openForkDatabase>['raw']) => db.prepare('DELETE FROM sessions').run(),
    revived: (db: ReturnType<typeof openForkDatabase>['raw']) => db.prepare('UPDATE messages SET rewind_at = NULL').run(),
  };
  for (const change of Object.values(changes)) {
    const h = hostRewind(t, null);
    h.failPublication(true);
    await assert.rejects(h.run(args), /delivery failed/);
    h.failPublication(false);
    h.beforeDelivery(() => change(h.f.raw));
    await assert.rejects(h.run(args), /no longer matches history/);
    assert.deepEqual([h.counts.sends, h.counts.publications], [1, 1]);
  }
});

test('a repeated rewind returns the committed receipt but reruns once the anchor is restored', async t => {
  const h = rewindHarness(t);
  const first = await h.run(h.later);
  assert.deepEqual(await h.run(h.later), first);
  assert.deepEqual([h.counts.sends, h.counts.commits], [1, 1]);
  h.db.raw.prepare('UPDATE messages SET rewind_at = NULL').run();
  await h.run(h.later);
  assert.equal(h.visible('q2'), false);
  assert.deepEqual([h.counts.sends, h.counts.commits, h.counts.publications], [2, 2, 2]);
});

test('an engine without final dispatch admission cannot stop or stage a rewind', async t => {
  const root = fixture();
  const f = openForkDatabase(root);
  t.after(() => f.close());
  const original = {};
  const host = bindSessionHistoryRestore(root, { profile: root, assertCurrent() {} }, () => {});
  await assert.rejects(host.rewind({ args, allowFileRestore: false,
    authority: { original, current: () => original, clearBoundary: () => null, assertWriter() {}, assertRecipient() {} },
    effects: { async stop() { assert.fail(); }, async publish() { assert.fail(); } },
  }, async () => {}), /dispatch guard unavailable/);
  assert.equal(fs.readdirSync(root).filter(name => name.startsWith('.rewind-')).length, 0);
  assert.equal(f.raw.prepare('SELECT count(*) FROM messages WHERE rewind_at IS NOT NULL').pluck().get(), 0);
});

test('delayed stop cannot touch a replacement live session', async () => {
  const root = fixture();
  const original = {};
  let current = original;
  let stopped = 0;
  await assert.rejects(commitGuardedRewind({ args, allowFileRestore: false, records: bindHistoryRoot(root), record: 'receipt',
    authority: { original, current: () => current, clearBoundary: () => null, assertWriter() {}, assertRecipient() {} },
    effects: {
      historyState: () => 'eligible' as const,
      async stop(session, check) { assert.equal(session, original); current = {}; check(); stopped++; },
      native: { finalDispatchGuard: true, async send() { assert.fail(); } },
      async commit() { assert.fail(); }, async publish() { assert.fail(); },
    },
  }), /session or clear boundary changed/);
  assert.equal(stopped, 0);
});

test('publishes a Git deletion that prunes the last file and its empty parent', async () => {
  const root = fixture();
  const work = path.join(root, 'workspace');
  fs.mkdirSync(path.join(work, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(work, 'nested', 'x'), 'old\n');
  const patch = 'diff --git a/nested/x b/nested/x\ndeleted file mode 100644\n--- a/nested/x\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n';
  const workspace = bindHistoryRoot(work);
  const value = await applyHistoryPatch({ workspace, records: bindHistoryRoot(root), record: 'intent',
    direction: 'reapply', detailDigest: digestHistoryBytes(patch), assertCurrent() {},
    prepare() { return [{ path: 'nested/x', before: digestHistoryBytes(workspace.read('nested/x')!), after: null }]; },
    async apply(check) { check(); execFileSync('git', [...gitApply, '-'], { cwd: work, input: patch }); },
    async publish(check) { check(); },
  });
  assert.equal(value, true);
  assert.equal(fs.existsSync(path.join(work, 'nested', 'x')), false);
});
