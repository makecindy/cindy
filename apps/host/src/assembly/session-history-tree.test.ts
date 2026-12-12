import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { openForkDatabase } from '../test-support/fork-receipt-fixture.js';
import { bindSessionHistoryTree } from './session-history-tree.js';
import { WorkerThreadTransport } from '../../../desktop/src/main/localDb/client/WorkerThreadTransport.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { configureOwnerContext } from '../../../desktop/src/main/ownerContext.js';

const roots: string[] = [];
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }); });

function fixture(t: TestContext, packaged = false) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'session-tree-')));
  roots.push(root);
  const f = openForkDatabase(root);
  f.raw.exec('CREATE UNIQUE INDEX identity ON messages(session_id,client_id)');
  f.raw.pragma('journal_mode = WAL');
  const require = createRequire(import.meta.url);
  const script = path.join(root, 'worker.cjs');
  if (packaged) {
    const loader = require.resolve('tsx/cjs');
    const entry = require.resolve('../../../desktop/src/main/localDb/worker/dbWorker.ts');
    fs.writeFileSync(script, 'require(' + JSON.stringify(loader) + ');require(' + JSON.stringify(entry) + ');');
  }
  const worker = new WorkerThreadTransport({ dbPath: path.join(root, 'sessions.db'), drizzleDir: root,
    ...(packaged ? { workerScriptPath: script } : { useInlineWorker: true }) });
  t.after(async () => { try { await worker.close(); } finally { await f.close(); } });
  const owner = getCurrentDbClientSnapshot();
  const live = { isTurnRunning: () => false };
  const state = { lease: true, source: true, generation: 1, live: true, worker: true, prepares: 0, sends: 0, commits: 0, notices: 0, closes: 0,
    row: { status: 'active', agentKind: 'acp', sdkSessionId: null as string | null },
    duringPrepare: async () => {}, afterResume: () => {}, onPreview: () => {}, beforeSend: async () => {}, beforeCommit: () => {} };
  configureOwnerContext({ read: () => ({ dataOwnerId: f.owner, generation: state.generation, boundaryPending: false }), fallbackBaseDir: () => root });
  f.client.tx = (async (name: string, args: unknown, transfer?: unknown[], preSend?: () => void) => {
    let count = 0;
    return worker.send('tx', { name, args }, transfer, () => {
      if (++count === 3) { state.commits++; state.beforeCommit(); }
      preSend?.();
    });
  }) as typeof f.client.tx;
  const tree = { roots: [], leafId: 'leaf', activePathIds: ['leaf'] };
  const ports: Parameters<typeof bindSessionHistoryTree<typeof live>>[2] = {
    assertSource() { if (!state.source) throw Error('untrusted source'); },
    runtime: { getLive: () => state.live ? live : undefined,
      async load() {
        state.prepares++;
        await state.duringPrepare();
        return state.row;
      },
      ownerGeneration: () => state.generation, hasPendingMessageRewind: async () => false,
      holdsPendingRewind: () => false,
      async resume() { state.live = true; state.afterResume(); return live; },
      async close() { state.closes++; state.live = false; } },
    supportsTree: () => true,
    async tree(_, check) { state.prepares++; await state.duringPrepare(); check(); return tree; },
    navigation: {
      finalDispatchGuard: true,
      admitsCommitFor: snapshot => snapshot === owner && state.worker,
      async send(_, entry, opts, check) {
        await state.beforeSend(); check(); state.sends++;
        assert.equal(entry, 'entry');
        assert.equal(opts.summarize, false);
        return { tree, contextTokens: 3, contextWindow: 100, messages: [] };
      },
      clearTaskCaches() {},
      deleted(value) { assert.deepEqual(value.clientIds.sort(), ['q', 'reply']); },
      row() { assert.fail('rehydrated tree has no visible rows'); },
      patched(id, patch) {
        state.notices++;
        assert.equal(id, 'source');
        assert.equal(patch._count.messages, 0);
        assert.equal(patch.contextTokens, 3);
      },
    },
  };
  const api = bindSessionHistoryTree(root, { profile: root, assertCurrent() { if (!state.lease) throw Error('lease retired'); } }, ports,
    { getMaker: () => ({ getSession: () => { state.onPreview(); return (state.live ? live : undefined) as never; }, getSessionMeta: async () => null, closeSession: async () => {} }),
      resolveHandoffWindow: async () => null, setLastAssistantTranscriptUuid() {} });
  return { api, state, f, root, tree, visible: () => f.raw.prepare('SELECT count(*) FROM messages WHERE rewind_at IS NULL').pluck().get() };
}

test('tree and navigation preserve the original task and publish only committed history', async t => {
  const { api, state, tree, visible, f } = fixture(t);
  f.raw.prepare('UPDATE sessions SET cleared_at=1').run();
  assert.deepEqual(await api.get('source'), tree);
  assert.deepEqual(await api.navigate('source', 'entry'), { tree, draftText: undefined, cancelled: false });
  assert.deepEqual([state.sends, state.commits, state.notices, visible()], [1, 1, 1, 0]);
  assert.equal(f.raw.prepare('SELECT cleared_at FROM sessions').pluck().get(), null);
});

for (const packaged of [false, true]) test('retiring the lease at the worker commit handshake rolls back rehydration, packaged=' + packaged, async t => {
  const { api, state, visible, f } = fixture(t, packaged);
  const before = f.raw.prepare('SELECT context_tokens FROM sessions').pluck().get();
  state.beforeCommit = () => { state.lease = false; };
  await assert.rejects(api.navigate('source', 'entry'), /expired|retired/);
  assert.deepEqual([state.sends, state.commits, state.notices, visible()], [1, 1, 0, 2]);
  assert.equal(f.raw.prepare('SELECT context_tokens FROM sessions').pluck().get(), before);
});

for (const reason of ['owner', 'clear', 'lease'] as const) {
  test('navigation stops before native dispatch after ' + reason + ' changes', async t => {
    const { api, state, f, visible } = fixture(t);
    state.beforeSend = async () => {
      await Promise.resolve();
      if (reason === 'owner') state.generation++;
      if (reason === 'lease') state.lease = false;
      if (reason === 'clear') f.raw.prepare('UPDATE sessions SET cleared_at=9').run();
    };
    await assert.rejects(api.navigate('source', 'entry'), /changed|retired/);
    assert.deepEqual([state.sends, state.commits, state.notices, visible()], [0, 0, 0, 2]);
  });
}

test('navigation refuses unguarded storage before restoring a runtime', t => {
  const { api, state } = fixture(t);
  state.worker = false;
  assert.throws(() => api.navigate('source', 'entry'), /unavailable/);
  assert.equal(state.prepares, 0);
});

test('untrusted requests cannot enter history runtime', t => {
  const { api, state } = fixture(t);
  state.source = false;
  for (const call of [() => api.get('source'), () => api.navigate('source', 'entry'), () => api.preview('source', 'q')])
    assert.throws(call, /untrusted/);
  assert.equal(state.prepares, 0);
});

test('a pending tree read holds the send lock through delivery', async t => {
  const { api, state } = fixture(t);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  state.duringPrepare = async () => { entered.resolve(); await release.promise; };
  const first = api.get('source');
  await entered.promise;
  const second = api.get('source');
  try { await new Promise(resolve => setImmediate(resolve)); assert.equal(state.prepares, 1); }
  finally { release.resolve(); }
  await Promise.all([first, second]);
  assert.equal(state.prepares, 2);
});

test('preview inspects a temporary Git repository and preserves worktree and index', async t => {
  const { api, root, state, f } = fixture(t);
  state.live = false;
  f.raw.prepare("UPDATE sessions SET agent_kind='acp'").run();
  const git = (...args: string[]) => execFileSync('git', ['-c','core.autocrlf=false','-c','core.safecrlf=false',...args], { cwd: root });
  git('init', '-q');
  fs.writeFileSync(path.join(root, 'tracked'), 'staged\n');
  git('add','tracked');
  fs.writeFileSync(path.join(root, 'tracked'), 'user edit\n');
  const index = git('ls-files', '--stage');
  const result = await api.preview('source','q');
  assert.equal(result.canRewind, true);
  assert.deepEqual(git('ls-files','--stage'), index);
  assert.equal(fs.readFileSync(path.join(root,'tracked'),'utf8'), 'user edit\n');
});

test('preview rejects a hidden anchor after runtime preparation', async t => {
  const { api, state, f } = fixture(t);
  state.live = false;
  state.duringPrepare = async () => { f.raw.prepare("UPDATE messages SET rewind_at=9 WHERE client_id='q'").run(); };
  await assert.rejects(api.preview('source','q'), /target unavailable/);
});

for (const kind of ['codex', 'pi'] as const) test('a healthy preview of a cold ' + kind + ' task closes the runtime it restored', async t => {
  const { api, state } = fixture(t);
  state.live = false;
  state.row = { status: 'active', agentKind: kind, sdkSessionId: 'native' };
  const result = await api.preview('source', 'q');
  assert.equal(result.canRewind, true);
  assert.deepEqual([state.closes, state.live], [1, false]);
});

for (const stage of ['resume', 'preview'] as const) test('a preview rejected after its ' + stage + ' still closes the runtime it restored', async t => {
  const { api, state } = fixture(t);
  state.live = false;
  state.row = { status: 'active', agentKind: 'codex', sdkSessionId: 'native' };
  if (stage === 'resume') state.afterResume = () => { state.lease = false; };
  else state.onPreview = () => { state.lease = false; };
  await assert.rejects(api.preview('source', 'q'), /retired/);
  assert.deepEqual([state.closes, state.live], [1, false]);
});

test('a preview does not close a runtime that replaced the one it restored', async t => {
  const { api, state } = fixture(t);
  state.live = false;
  state.row = { status: 'active', agentKind: 'codex', sdkSessionId: 'native' };
  state.onPreview = () => { state.live = false; };
  await assert.rejects(api.preview('source', 'q'), /changed|replaced/);
  assert.equal(state.closes, 0);
});
