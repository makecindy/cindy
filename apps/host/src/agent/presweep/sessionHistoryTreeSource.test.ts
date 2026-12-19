import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Maker, Session, type Logger } from '@cindy/maker-core';
import { AdmissionError, WRITER_ADMISSION_LEDGER_FILE } from '@cindy/maker-core/handover-gate';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { ghostCards, sessionPrRefs } from '../../../../desktop/src/main/localDb/schema.js';
import { createShadowSavepoint } from '../../../../desktop/src/main/git-snapshot/gitSnapshotService.js';
import { openForkDatabase } from '../../test-support/fork-receipt-fixture.js';
import { admitHostProfile } from '../handover-admission.js';
import { bindSessionHistoryTreeSource } from './sessionHistoryTreeSource.js';

const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
const tree = { roots: [], leafId: 'leaf', activePathIds: ['leaf'] };

class HistoryMaker extends Maker {
  install(session?: Session) {
    if (session) this.activeSessions.set(session.id, session);
    else this.activeSessions.delete('source');
  }
}

async function fixture(t: TestContext, mode = 'guarded') {
  const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-tree-')));
  const cleanup: Array<() => unknown> = [];
  t.after(async () => {
    try { for (const done of cleanup.reverse()) await done(); }
    finally { fs.rmSync(temp, { recursive: true, force: true }); }
  });
  const profile = path.join(temp, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const importSource = path.join(temp, 'legacy');
  const repo = path.join(temp, 'repo');
  for (const dir of [profile, importSource, repo]) fs.mkdirSync(dir, { recursive: true });
  if (process.platform === 'linux') {
    const prior = process.env.CINDY_HOST_APP_DATA_DIR;
    process.env.CINDY_HOST_APP_DATA_DIR = temp;
    cleanup.push(() => {
      if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = prior;
    });
  }
  const state = {
    held: false, epoch: 1, retired: false, document: 'original', writable: true,
    sends: 0, starts: 0, closes: 0, reads: 0, notices: 0, deleted: 0, caches: 0, derived: 0,
    onRead() {}, onStart() {}, beforeDispatch() {}, afterDispatch() {}, onTx() {}, afterCommit() {}, onDerived() {},
    delivery: () => false, onCheck() {},
  };
  const occupancy = await admitHostProfile(profile, profile, {
    target: profile, importSource,
    assertCurrent() { if (state.retired) throw Error('cutover retired'); },
    verifyRetirement: async root => ({
      profile: root, inventory: 'complete', writerPids: [], telegram: 'closed', discord: 'unused', feishu: 'closed',
    }),
  });
  cleanup.push(() => occupancy.release());
  const admission = occupancy.admission!;
  const lease = {
    profile: admission.profile,
    assertCurrent() {
      admission.assertCurrent();
      if (state.held) throw new AdmissionError('WRITER_STILL_RUNNING');
    },
    ...(mode === 'legacy' ? {} : { assertDeliveryCurrent: () => admission.assertCurrent() }),
  };
  const f = openForkDatabase(profile);
  cleanup.push(() => f.close());
  f.raw.exec('CREATE UNIQUE INDEX identity ON messages(session_id,client_id)');
  f.raw.prepare("UPDATE sessions SET working_dir=?, status='active'").run(repo);
  for (const table of [ghostCards, sessionPrRefs]) {
    const { name, columns } = getTableConfig(table);
    f.raw.exec(`CREATE TABLE "${name}" (${columns.map(c => `"${c.name}" ${c.getSQLType()}`).join(', ')})`);
  }
  f.raw.exec("INSERT INTO session_pr_refs(id,session_id,manually_added,provider,host,owner,repo,pr_number) VALUES('obsolete','source',0,'github','github.com','fixture','test',12)");
  const visible = () => f.raw.prepare('SELECT count(*) FROM messages WHERE rewind_at IS NULL').pluck().get();
  const refs = () => f.raw.prepare('SELECT count(*) FROM session_pr_refs').pluck().get();
  const snapshot = getCurrentDbClientSnapshot();
  const originalTx = f.client.tx.bind(f.client);
  f.client.tx = (async (name: string, args: unknown, transfer?: unknown[], preSend?: () => void) => {
    assert.equal(name, 'session.treeRehydrate');
    const result = await originalTx(name, args, transfer, () => {
      state.onTx();
      assert.ok(preSend);
      preSend();
    });
    assert.equal(f.raw.inTransaction, false);
    assert.equal(visible(), 0);
    state.afterCommit();
    return result;
  }) as typeof f.client.tx;
  const originalExec = f.client.exec.bind(f.client);
  f.client.exec = (sql, params, preSend) => {
    state.onDerived();
    return originalExec(sql, params, () => {
      assert.ok(preSend);
      preSend();
      state.derived++;
    });
  };
  const maker = new HistoryMaker({ agents: {}, logger } as ConstructorParameters<typeof Maker>[0]);
  const makeSession = (remote = false) => {
    let session: Session;
    session = new Session({
      id: 'source', agentKind: 'pi', workDir: repo, agentDeviceId: remote ? 'device' : null,
      logger, turnStallMs: 0,
      capabilities: { sessionTree: { supported: true } } as Session['capabilities'],
      handle: {
        id: 'source-native',
        setInteractionResolver() {},
        async getSessionTree() {
          state.reads++;
          await Promise.resolve();
          state.onRead();
          return tree;
        },
        navigationDispatchGuard: mode !== 'unguarded',
        async navigateSessionTree(entry: string, options: { summarize: boolean }, guard?: () => void) {
          if (!guard) {
            state.sends++;
            throw Error('unguarded dispatch');
          }
          assert.equal(entry, 'entry');
          assert.equal(options.summarize, true);
          await session.getSessionTree();
          state.beforeDispatch();
          guard();
          state.sends++;
          state.afterDispatch();
          return { tree, messages: [], contextTokens: 3, contextWindow: 100, draftText: 'draft' };
        },
        async close() {
          state.closes++;
          if (maker.getSession('source') === session) maker.install();
        },
      } as unknown as ConstructorParameters<typeof Session>[0]['handle'],
    });
    cleanup.push(() => session.close());
    return session;
  };
  const original = makeSession(mode === 'remote');
  if (mode !== 'cold') maker.install(original);
  const controller = new AbortController();
  const owner = { dataOwnerId: f.owner, ownerGeneration: 1 };
  const active = { ...owner };
  const ctx = {
    caller: 'local' as const, owner, callerDocument: 'original', signal: controller.signal,
    assertCallerAuthorized() { state.onCheck(); },
    registerReplyCheck(check: () => boolean) { state.delivery = check; },
  };
  const bindings = bindSessionHistoryTreeSource({
    profile, getMaker: () => maker, admission: () => lease, readOwner: () => active,
    holdGeneration: () => state.epoch, isDocumentCurrent: value => state.document === value,
    async restoreHistory(id, purpose, check) {
      assert.equal(id, 'source');
      assert.ok(purpose === 'tree' || purpose === 'preview' || purpose === 'navigate');
      await Promise.resolve();
      state.onStart();
      check();
      state.starts++;
      const next = state.starts === 1 ? original : makeSession();
      maker.install(next);
      return next;
    },
    resolveHandoffWindow: async () => null,
    setLastAssistantTranscriptUuid() { assert.fail('preview mutated transcript'); },
    navigation: {
      admitsCommitFor: current => current === snapshot && state.writable,
      clearTaskCaches() { state.caches++; },
      deleted(event) { assert.deepEqual(event.clientIds.sort(), ['q', 'reply']); state.deleted++; },
      row() { assert.fail('unexpected visible message'); },
      patched(id, patch) {
        assert.equal(id, 'source');
        assert.equal(patch.contextTokens, 3);
        assert.equal(patch._count.messages, 0);
        state.notices++;
      },
    },
  });
  const change = (cut: string) => {
    switch (cut) {
      case 'hold': state.held = true; state.epoch++; break;
      case 'renew': state.epoch++; break;
      case 'cutover': state.retired = true; break;
      case 'release': admission.release(); break;
      case 'ledger': {
        const ledger = path.join(profile, WRITER_ADMISSION_LEDGER_FILE);
        try {
          fs.renameSync(ledger, ledger + '.old');
        } catch (error) {
          if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code!)) throw error;
          t.skip('OS prevents replacement of the open SQLite ledger');
          admission.release();
          break;
        }
        fs.copyFileSync(ledger + '.old', ledger);
        break;
      }
      case 'owner': active.dataOwnerId = 'other'; break;
      case 'generation': active.ownerGeneration++; break;
      case 'database': setCurrentDbClient(f.client, f.owner); break;
      case 'abort': controller.abort(); break;
      case 'document': state.document = 'replaced'; break;
      case 'live': maker.install(makeSession()); break;
      case 'deleted': f.raw.exec("UPDATE sessions SET status='deleted'"); break;
      case 'missing': f.raw.exec('DELETE FROM sessions'); break;
      case 'anchor': f.raw.exec("UPDATE messages SET rewind_at=123 WHERE client_id='q'"); break;
      case 'boundary': f.raw.exec('UPDATE sessions SET cleared_at=8'); break;
      case 'worker': state.writable = false; break;
      default: assert.fail(cut);
    }
  };
  return {
    f, state, maker, original, repo, visible, refs, change,
    get: () => bindings['maker:get-session-tree'](['source'], ctx),
    navigate: () => bindings['maker:navigate-session-tree'](['source', 'entry', { summarize: true }], ctx),
    preview: () => bindings['maker:rewind:preview'](['source', 'q'], ctx),
  };
}

test('reads the original Maker session tree and preserves an existing live session', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.get(), tree);
  assert.equal(f.state.delivery(), true);
  assert.equal(f.state.reads, 1);
  assert.equal(f.maker.getSession('source'), f.original);
  assert.equal(f.state.closes, 0);
  assert.equal(f.visible(), 2);
  f.change('document');
  assert.equal(f.state.delivery(), false);
});

for (const mode of ['unguarded', 'remote']) {
  test('no navigation without a local atomic dispatch capability: ' + mode, async t => {
    const f = await fixture(t, mode);
    await assert.rejects(f.navigate(), { code: 'UNSUPPORTED_CAPABILITY' });
    assert.deepEqual([f.state.starts, f.state.reads, f.state.sends, f.visible()], [0, 0, 0, 2]);
  });
}

test('a stopped Pi task is restored once for navigation, committed once and stays running like the desktop', async t => {
  const f = await fixture(t, 'cold');
  f.f.raw.exec('UPDATE sessions SET cleared_at=1');
  assert.deepEqual(await f.navigate(), { tree, draftText: 'draft', cancelled: false });
  assert.deepEqual([f.state.starts, f.state.sends, f.state.closes, f.visible(), f.state.deleted, f.state.notices], [1, 1, 0, 0, 1, 1]);
  assert.equal(f.maker.getSession('source'), f.original);
  assert.equal(f.state.delivery(), true);
});

test('a stopped task that is not Pi is refused before any restore', async t => {
  const f = await fixture(t, 'cold');
  f.f.raw.exec("UPDATE sessions SET agent_kind='codex'");
  await assert.rejects(f.navigate(), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.deepEqual([f.state.starts, f.state.sends, f.visible()], [0, 0, 2]);
});

const revoked = ['release', 'ledger', 'cutover', 'owner', 'generation', 'document', 'abort', 'database', 'live'];
for (const cut of [...revoked, 'hold', 'renew', 'deleted', 'missing', 'boundary', 'worker']) {
  test('rechecks after the Pi tree read before branch dispatch: ' + cut, async t => {
    const f = await fixture(t);
    f.state.beforeDispatch = () => f.change(cut);
    await assert.rejects(f.navigate());
    assert.deepEqual([f.state.reads, f.state.sends, f.visible(), f.state.notices], [1, 0, 2, 0]);
  });
}

for (const cut of ['hold', 'renew', 'document', 'release', 'worker']) {
  test('SQLite write admission remains strict through the transaction: ' + cut, async t => {
    const f = await fixture(t);
    f.state.onTx = () => f.change(cut);
    await assert.rejects(f.navigate());
    assert.deepEqual([f.state.sends, f.visible(), f.state.notices, f.refs()], [1, 2, 0, 1]);
  });
}

for (const cut of revoked) {
  test('committed navigation cannot be delivered across ' + cut, async t => {
    const f = await fixture(t);
    f.state.afterCommit = () => f.change(cut);
    await assert.rejects(f.navigate());
    assert.deepEqual([f.state.sends, f.visible(), f.state.caches, f.state.notices], [1, 0, 0, 0]);
  });
}

for (const cut of ['valid', 'hold', 'renew', 'derived']) {
  test('publishes committed history once with independently guarded PR pruning: ' + cut, async t => {
    const f = await fixture(t);
    f.f.raw.exec('UPDATE sessions SET cleared_at=1');
    let attempted = false;
    if (cut === 'derived') f.state.onDerived = () => { attempted = true; f.change('hold'); };
    else if (cut !== 'valid') f.state.afterCommit = () => f.change(cut);
    assert.deepEqual(await f.navigate(), { tree, draftText: 'draft', cancelled: false });
    assert.deepEqual([f.state.sends, f.visible(), f.state.caches, f.state.deleted, f.state.notices], [1, 0, 1, 1, 1]);
    assert.equal(attempted, cut === 'derived');
    assert.deepEqual([f.refs(), f.state.derived], cut === 'valid' ? [0, 1] : [1, 0]);
    assert.equal(f.state.delivery(), true);
    f.change('release');
    assert.equal(f.state.delivery(), false);
  });
}

test('a legacy admission with no delivery guard falls back to strict writer admission', async t => {
  const f = await fixture(t, 'legacy');
  f.state.afterCommit = () => f.change('hold');
  await assert.rejects(f.navigate(), (error: { code?: string; cause?: { code?: string } }) => error.code === 'RESULT_UNKNOWN' && error.cause?.code === 'WRITER_STILL_RUNNING');
  assert.deepEqual([f.visible(), f.state.notices], [0, 0]);
});

for (const cut of ['anchor', 'deleted', 'live', 'release']) {
  test('cold preview aborts during preparation without a restore or cleanup of a successor: ' + cut, async t => {
    const f = await fixture(t, 'cold');
    f.state.onStart = () => f.change(cut);
    await assert.rejects(f.preview());
    assert.deepEqual([f.state.starts, f.state.closes, f.state.sends], [0, 0, 0]);
    if (cut === 'live') assert.equal(f.maker.getSession('source')?.getStatus(), 'active');
  });
}

test('a restored preview closes only its own Session even when it loses the history anchor', async t => {
  const f = await fixture(t, 'cold');
  f.state.onCheck = () => {
    if (f.state.starts && f.maker.getSession('source')) {
      f.state.onCheck = () => {};
      f.change('anchor');
    }
  };
  await assert.rejects(f.preview());
  assert.deepEqual([f.state.starts, f.state.closes, f.state.sends], [1, 1, 0]);
  assert.equal(f.maker.getSession('source'), undefined);
});

test('preview cleanup leaves a successor Session active after a successful resume', async t => {
  const f = await fixture(t, 'cold');
  f.state.onCheck = () => {
    if (f.state.starts && f.maker.getSession('source')) {
      f.state.onCheck = () => {};
      f.change('live');
    }
  };
  await assert.rejects(f.preview());
  assert.deepEqual([f.state.starts, f.state.closes, f.state.sends], [1, 0, 0]);
  const successor = f.maker.getSession('source');
  assert.notEqual(successor, f.original);
  assert.equal(successor?.getStatus(), 'active');
});

test('a cold Pi history read keeps the restored runtime and drops a stale tree response', async t => {
  const f = await fixture(t, 'cold');
  assert.deepEqual(await f.get(), tree);
  assert.equal(f.maker.getSession('source'), f.original);
  f.state.onRead = () => f.change('live');
  await assert.rejects(f.get());
  assert.deepEqual([f.state.starts, f.state.closes, f.state.reads], [1, 0, 2]);
});

test('Git preview with real shadow savepoints never publishes the unstaged blob, index or SQLite changes', async t => {
  const f = await fixture(t, 'cold');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args],
    { cwd: f.repo, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  const file = path.join(f.repo, 'sample.txt');
  fs.writeFileSync(file, 'initial\n');
  git('add', 'sample.txt');
  git('commit', '-qm', 'initial');
  const start = await createShadowSavepoint(f.repo, {
    sessionId: 'source', label: 'before', meta: { kind: 'turn-start', anchor: 'q' }, recordUnchanged: true,
  });
  assert.ok(start.commit);
  fs.writeFileSync(file, 'changed\n');
  await createShadowSavepoint(f.repo, {
    sessionId: 'source', label: 'after', meta: { kind: 'after-edit', anchor: 'q', baselineCommit: start.commit },
  });
  git('add', 'sample.txt');
  fs.writeFileSync(file, 'uncommitted user text\n');
  const blob = git('hash-object', 'sample.txt');
  const objects = path.join(f.repo, '.git', 'objects');
  const checkDisk = () => ({
    file: fs.readFileSync(file), index: fs.readFileSync(path.join(f.repo, '.git', 'index')),
    objects: fs.readdirSync(objects, { recursive: true }).sort(),
    userBlob: fs.existsSync(path.join(objects, blob.slice(0, 2), blob.slice(2))),
    refs: git('show-ref'), changes: f.f.raw.prepare('SELECT total_changes()').pluck().get(), visible: f.visible(),
  });
  const staging: string[] = [];
  const createTemp = fs.promises.mkdtemp;
  t.mock.method(fs.promises, 'mkdtemp', async (prefix: string) => {
    const dir = await createTemp(prefix);
    if (path.basename(dir).startsWith('xdt-snapshot-index-')) staging.push(dir);
    return dir;
  });
  const before = checkDisk();
  assert.equal(before.userBlob, false);
  assert.deepEqual(await f.preview(), { canRewind: true, filesChanged: ['sample.txt'], insertions: 1, deletions: 1 });
  assert.deepEqual(checkDisk(), before);
  assert.deepEqual([f.state.starts, f.state.closes, f.state.sends, f.state.notices], [1, 1, 0, 0]);
  assert.equal(f.state.delivery(), true);
  assert.equal(f.maker.getSession('source'), undefined);
  assert.ok(staging.length);
  assert.ok(staging.every(dir => !fs.existsSync(dir)));
  staging.length = 0;
  let interrupted = false;
  f.state.onCheck = () => {
    if (staging.some(dir => fs.existsSync(path.join(dir, 'objects', blob.slice(0, 2), blob.slice(2))))) {
      interrupted = true;
      f.change('abort');
    }
  };
  await assert.rejects(f.preview());
  assert.ok(interrupted);
  assert.ok(staging.every(dir => !fs.existsSync(dir)));
  assert.deepEqual(checkDisk(), before);
  assert.equal(f.state.closes, 2);
});

test('the history leaf refuses archived sessions before any runtime calls', async t => {
  const f = await fixture(t);
  f.f.raw.exec("UPDATE sessions SET status='archived'");
  for (const invoke of [f.get, f.navigate, f.preview]) await assert.rejects(invoke(), { code: 'NOT_FOUND' });
  assert.deepEqual([f.state.reads, f.state.sends, f.state.closes, f.visible()], [0, 0, 0, 2]);
});

for (const cut of revoked) {
  test('the final reply check still rejects ' + cut + ' after publication', async t => {
    const f = await fixture(t);
    await f.navigate();
    assert.equal(f.state.notices, 1);
    f.change('hold');
    assert.equal(f.state.delivery(), true);
    f.change(cut);
    assert.equal(f.state.delivery(), false);
    assert.equal(f.state.sends, 1);
  });
}

test('hold after native navigation prevents a new SQLite transaction', async t => {
  const f = await fixture(t);
  let attempts = 0;
  f.state.afterDispatch = () => f.change('hold');
  f.state.onTx = () => attempts++;
  await assert.rejects(f.navigate(), (error: { code?: string; cause?: { code?: string } }) => error.code === 'RESULT_UNKNOWN' && error.cause?.code === 'WRITER_STILL_RUNNING');
  assert.deepEqual([f.state.sends, attempts, f.visible(), f.state.notices], [1, 0, 2, 0]);
});
