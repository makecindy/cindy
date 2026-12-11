import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import { bindSessionHistoryRestore } from './session-history-restore.js';
import { bindHistoryRoot, digestHistoryBytes } from '../../../desktop/src/main/turn-change-set/workspaceHistoryWriteCore.js';
import { applyHistoryPatch } from '../../../desktop/src/main/turn-change-set/turnChangeApplyCore.js';
import { commitGuardedRewind } from '../../../desktop/src/main/maker-orchestration/sessionRewindCommitCore.js';
import { listTurnChangeSets } from '../../../desktop/src/main/turn-change-set/store.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { WorkerThreadTransport } from '../../../desktop/src/main/localDb/client/WorkerThreadTransport.js';
import { tx } from '../../../desktop/src/main/localDb/worker/opHandlers/tx.js';
import { openForkDatabase } from '../test-support/fork-receipt-fixture.js';

function fixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'history-restore-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function patch(t: TestContext) {
  const root = fixture(t);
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
        execFileSync('git', ['apply', '-'], { cwd: work, input: diff });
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

test('a restarted change completes publication after Git applied the patch exactly once', async t => {
  const f = patch(t);
  f.fail(true);
  await assert.rejects(f.run(), /lost state/);
  f.fail(false);
  assert.equal(await f.run(), false);
  assert.deepEqual(f.counts(), [1, 1]);
});

test('damaged stored action state cannot erase neighboring change sets', async t => {
  const root = fixture(t);
  configureUserDataDir(root);
  const dir = path.join(root, 'turn-change-sets', 'source');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'action-state.json'), '{');
  await assert.rejects(listTurnChangeSets('source'));
  assert.equal(fs.readFileSync(path.join(dir, 'action-state.json'), 'utf8'), '{');
});

test('a replaced workspace parent blocks recovery even with identical file contents', async t => {
  const f = patch(t);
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
    const root = fixture(t);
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
    const root = fixture(t);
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

test('an uncertain SQLite receipt after native rollback survives restart without resending', async t => {
  const root = fixture(t);
  const fixtureDb = openForkDatabase(root);
  t.after(() => fixtureDb.close());
  let sends = 0;
  let commits = 0;
  const original = {};
  const run = () => commitGuardedRewind({
    args, allowFileRestore: false, records: bindHistoryRoot(root), record: 'receipt',
    authority: { original, current: () => original, clearBoundary: () => null, assertWriter() {}, assertRecipient() {} },
    effects: { native: { finalDispatchGuard: true, async send(_, check) { check(); sends++; return {}; } },
      async commit(values, check) {
        tx(fixtureDb.raw, { name: 'rewind.commit', args: values }, check);
        commits++;
        throw Error('unknown SQL receipt');
      }, async publish() { assert.fail(); } },
  });
  await assert.rejects(run(), /unknown SQL receipt/);
  await assert.rejects(run(), /requires reconciliation/);
  assert.deepEqual([sends, commits], [1, 1]);
  assert.equal(fixtureDb.raw.prepare('SELECT rewind_at FROM messages WHERE id=?').pluck().get('q'), args.now);
});

test('an engine without final dispatch admission cannot stop or stage a rewind', async t => {
  const root = fixture(t);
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

test('delayed stop cannot touch a replacement live session', async t => {
  const root = fixture(t);
  const original = {};
  let current = original;
  let stopped = 0;
  await assert.rejects(commitGuardedRewind({ args, allowFileRestore: false, records: bindHistoryRoot(root), record: 'receipt',
    authority: { original, current: () => current, clearBoundary: () => null, assertWriter() {}, assertRecipient() {} },
    effects: {
      async stop(session, check) { assert.equal(session, original); current = {}; check(); stopped++; },
      native: { finalDispatchGuard: true, async send() { assert.fail(); } },
      async commit() { assert.fail(); }, async publish() { assert.fail(); },
    },
  }), /session or clear boundary changed/);
  assert.equal(stopped, 0);
});

test('publishes a Git deletion that prunes the last file and its empty parent', async t => {
  const root = fixture(t);
  const work = path.join(root, 'workspace');
  fs.mkdirSync(path.join(work, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(work, 'nested', 'x'), 'old\n');
  const patch = 'diff --git a/nested/x b/nested/x\ndeleted file mode 100644\n--- a/nested/x\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n';
  const workspace = bindHistoryRoot(work);
  const value = await applyHistoryPatch({ workspace, records: bindHistoryRoot(root), record: 'intent',
    direction: 'reapply', detailDigest: digestHistoryBytes(patch), assertCurrent() {},
    prepare() { return [{ path: 'nested/x', before: digestHistoryBytes(workspace.read('nested/x')!), after: null }]; },
    async apply(check) { check(); execFileSync('git', ['apply', '-'], { cwd: work, input: patch }); },
    async publish(check) { check(); },
  });
  assert.equal(value, true);
  assert.equal(fs.existsSync(path.join(work, 'nested', 'x')), false);
});
