import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Maker, Session, type Logger } from '@cindy/maker-core';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { botProfiles, botSessionLinks, ghostCards, sessionPrRefs } from '../../../../desktop/src/main/localDb/schema.js';
import { createShadowSavepoint } from '../../../../desktop/src/main/git-snapshot/gitSnapshotService.js';
import { openForkDatabase } from '../../test-support/fork-receipt-fixture.js';
import { createHostSessionReader } from '../companion-assembly.js';
import { admitHostProfile } from '../handover-admission.js';
import { createTurnExecutor } from '../turn-executor.mjs';
import { createHistoryReadRuntime } from './historyReadRuntime.js';

const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
const tree = { roots: [], leafId: 'leaf', activePathIds: ['leaf'] };

async function fixture(t: TestContext, mode: 'live' | 'cold' = 'cold') {
  const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-history-read-')));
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
  const state = { held: false, epoch: 1, document: 'original', starts: 0, reads: 0, windows: 0, onStart() {}, onRead() {}, onCheck() {},
    delivery: () => false };
  const occupancy = await admitHostProfile(profile, profile, {
    target: profile, importSource, assertCurrent() {},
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
    assertDeliveryCurrent: () => admission.assertCurrent(),
  };
  const f = openForkDatabase(profile);
  cleanup.push(() => f.close());
  f.raw.exec('CREATE UNIQUE INDEX identity ON messages(session_id,client_id)');
  f.raw.prepare("UPDATE sessions SET working_dir=?, status='active', source='desktop'").run(repo);
  for (const table of [ghostCards, sessionPrRefs, botSessionLinks, botProfiles]) {
    const { name, columns } = getTableConfig(table);
    f.raw.exec(`CREATE TABLE "${name}" (${columns.map(c => `"${c.name}" ${c.getSQLType()}`).join(', ')})`);
  }
  const messages = () => f.raw.prepare('SELECT id, client_id, rewind_at, content FROM messages ORDER BY id').all();
  const maker = new (class extends Maker {
    install(session?: Session) {
      if (session) this.activeSessions.set(session.id, session);
      else this.activeSessions.delete('source');
    }
    override async createSession(...[opts, , observer]: Parameters<Maker['createSession']>) {
      assert.deepEqual([opts.id, opts.agentKind, opts.workingDir, opts.resumeSessionId], ['source', 'pi', repo, 'source-native']);
      await Promise.resolve();
      observer?.assertStartCurrent();
      state.starts++;
      const next = makeSession();
      this.install(next);
      observer?.onCreated?.(next);
      state.onStart();
      return next;
    }
  })({ agents: {}, logger } as ConstructorParameters<typeof Maker>[0]);
  const makeSession = () => {
    let ended = (_: IteratorResult<never>) => {};
    const session: Session = new Session({
      id: 'source', agentKind: 'pi', workDir: repo, logger, turnStallMs: 0,
      capabilities: { sessionTree: { supported: true } } as Session['capabilities'],
      handle: {
        id: 'source-native',
        setInteractionResolver() {},
        events: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(resolve => { ended = resolve; }) }) }),
        async getSessionTree() {
          state.reads++;
          await Promise.resolve();
          state.onRead();
          return tree;
        },
        async close() {
          ended({ done: true, value: undefined });
          if (maker.getSession('source') === session) maker.install();
        },
      } as unknown as ConstructorParameters<typeof Session>[0]['handle'],
    });
    cleanup.push(() => session.close());
    return session;
  };
  const original = makeSession();
  if (mode === 'live') maker.install(original);
  const readSession = createHostSessionReader(() => false);
  const executor = createTurnExecutor({
    getMaker: () => maker, assertCurrent() {}, isCurrent: () => true, readSession, admitLocalRoute: async () => {},
    getOwner: () => null, readOwnerStamp: () => active, hub: { publish() {} },
  });
  const controller = new AbortController();
  const owner = { dataOwnerId: f.owner, ownerGeneration: 1 };
  const active = { ...owner };
  const ctx = {
    caller: 'local' as const, owner, callerDocument: 'original', signal: controller.signal,
    assertCallerAuthorized() { state.onCheck(); },
    registerReplyCheck(check: () => boolean) { state.delivery = check; },
  };
  let currentExecutor: typeof executor | null = executor;
  const runtime = createHistoryReadRuntime({
    profile, admission: () => lease, readOwner: () => active, holdGeneration: () => state.epoch,
    isDocumentCurrent: value => state.document === value, getMaker: () => maker, executor: () => currentExecutor, readSession,
    contextRecovery: () => ({ async resolveHandoffWindow() { state.windows++; return 200_000; } }),
  });
  const change = (cut: string) => {
    switch (cut) {
      case 'hold': state.held = true; state.epoch++; break;
      case 'release': admission.release(); break;
      case 'owner': active.dataOwnerId = 'other'; break;
      case 'generation': active.ownerGeneration++; break;
      case 'database': setCurrentDbClient(f.client, f.owner); break;
      case 'abort': controller.abort(); break;
      case 'document': state.document = 'replaced'; break;
      case 'executor': currentExecutor = createTurnExecutor({ getMaker: () => maker }); break;
      case 'live': maker.install(makeSession()); break;
      case 'workdir': fs.renameSync(repo, repo + '.old'); fs.mkdirSync(repo); break;
      default: assert.fail(cut);
    }
  };
  return {
    f, state, maker, executor, original, repo, messages, change, runtime, ctx,
    transcript: () => executor.autoResumeHistory('source').getLastAssistantTranscriptUuid('source'),
    get: (context: object = ctx) => runtime['maker:get-session-tree'](['source'], context as typeof ctx),
    preview: (context: object = ctx) => runtime['maker:rewind:preview'](['source', 'q'], context as typeof ctx),
  };
}

function commitChange(repo: string) {
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  const file = path.join(repo, 'sample.txt');
  fs.writeFileSync(file, 'initial\n');
  git('add', 'sample.txt');
  git('commit', '-qm', 'initial');
  return { git, file };
}

test('exposes the tree read and the rewind preview only', async t => {
  const f = await fixture(t);
  assert.deepEqual(Object.keys(f.runtime).sort(), ['maker:get-session-tree', 'maker:rewind:preview']);
});

test('reads a live tree through the original Maker without restoring or closing it', async t => {
  const f = await fixture(t, 'live');
  assert.deepEqual(await f.get(), tree);
  assert.deepEqual([f.state.starts, f.state.reads], [0, 1]);
  assert.equal(f.maker.getSession('source'), f.original);
  assert.equal(f.state.delivery(), true);
});

test('a cold tree read restores through the original executor from the stored task row', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.get(), tree);
  assert.deepEqual([f.state.starts, f.state.reads], [1, 1]);
  const restored = f.maker.getSession('source');
  assert.ok(restored);
  assert.equal(f.executor.boundSession('source'), restored);
  assert.deepEqual(await f.get(), tree);
  assert.deepEqual([f.state.starts, f.state.reads], [1, 2]);
});

test('a cold preview returns the real Git plan, never changes history and closes only its own runtime', async t => {
  const f = await fixture(t);
  const { git, file } = commitChange(f.repo);
  const start = await createShadowSavepoint(f.repo, {
    sessionId: 'source', label: 'before', meta: { kind: 'turn-start', anchor: 'q' }, recordUnchanged: true,
  });
  assert.ok(start.commit);
  fs.writeFileSync(file, 'changed\n');
  await createShadowSavepoint(f.repo, {
    sessionId: 'source', label: 'after', meta: { kind: 'after-edit', anchor: 'q', baselineCommit: start.commit },
  });
  const before = { messages: f.messages(), file: fs.readFileSync(file, 'utf8'), head: git('rev-parse', 'HEAD'), refs: git('show-ref') };
  assert.deepEqual(await f.preview(), { canRewind: true, filesChanged: ['sample.txt'], insertions: 1, deletions: 1 });
  assert.deepEqual({ messages: f.messages(), file: fs.readFileSync(file, 'utf8'), head: git('rev-parse', 'HEAD'), refs: git('show-ref') },
    before);
  assert.equal(f.state.starts, 1);
  assert.equal(f.maker.getSession('source'), undefined);
  assert.equal(f.executor.sessionBinding('source'), undefined);
  assert.deepEqual([f.transcript(), f.state.windows], [undefined, 0]);
  assert.equal(f.state.delivery(), true);
});

test('a preview over a live runtime keeps it and verifies the anchor under the history lock', async t => {
  const f = await fixture(t, 'live');
  commitChange(f.repo);
  const before = f.messages();
  assert.equal((await f.preview() as { canRewind: boolean }).canRewind, true);
  assert.equal(f.maker.getSession('source'), f.original);
  f.f.raw.exec("UPDATE messages SET rewind_at=123 WHERE client_id='q'");
  await assert.rejects(f.preview());
  f.f.raw.exec("UPDATE messages SET rewind_at=NULL WHERE client_id='q'");
  assert.deepEqual(f.messages(), before);
  assert.deepEqual([f.state.starts, f.transcript()], [0, undefined]);
});

for (const cut of ['live', 'hold', 'release', 'document', 'owner', 'database', 'workdir', 'executor']) {
  test('a cold restore interrupted by ' + cut + ' reads nothing, closes its own runtime and never a successor', async t => {
    for (const kind of ['get', 'preview'] as const) {
      const f = await fixture(t);
      let created: Session | undefined;
      f.state.onStart = () => { created = f.maker.getSession('source'); f.change(cut); };
      await assert.rejects(f[kind](), kind);
      assert.deepEqual([kind, f.state.starts, f.state.reads], [kind, 1, 0]);
      const live = f.maker.getSession('source');
      if (cut === 'live') assert.ok(live && live !== created && live.getStatus() === 'active');
      else assert.deepEqual([live, created?.getStatus()], [undefined, 'closed'], kind);
    }
  });
}

test('a session reopened under the same id during the tree read is neither read nor closed', async t => {
  const f = await fixture(t);
  f.state.onRead = () => f.change('live');
  await assert.rejects(f.get());
  const successor = f.maker.getSession('source');
  assert.equal(successor?.getStatus(), 'active');
  f.state.onRead = () => {};
  commitChange(f.repo);
  const live = f.maker.getSession('source');
  await f.preview();
  assert.equal(f.maker.getSession('source'), live);
});

test('a preview whose restored runtime is replaced closes nothing and leaves the successor active', async t => {
  const f = await fixture(t);
  commitChange(f.repo);
  let restored: Session | undefined;
  f.state.onCheck = () => {
    if (f.executor.boundSession('source') && !restored) { restored = f.maker.getSession('source'); f.change('live'); }
  };
  await assert.rejects(f.preview());
  const successor = f.maker.getSession('source');
  assert.ok(restored && successor && successor !== restored);
  assert.equal(successor.getStatus(), 'active');
});

for (const [name, apply] of [
  ['an SSH task', (f: Awaited<ReturnType<typeof fixture>>) => f.f.raw.exec("UPDATE sessions SET remote_host_id='host'")],
  ['an Agent computer task', (f: Awaited<ReturnType<typeof fixture>>) => f.f.raw.exec("UPDATE sessions SET agent_device_id='device'")],
  ['a task without a working directory', (f: Awaited<ReturnType<typeof fixture>>) => f.f.raw.exec('UPDATE sessions SET working_dir=NULL')],
] as const) {
  test('refuses ' + name + ' without restoring', async t => {
    const f = await fixture(t);
    apply(f);
    for (const invoke of [f.get, f.preview]) await assert.rejects(invoke(), { code: 'UNSUPPORTED_CAPABILITY' });
    assert.deepEqual([f.state.starts, f.state.reads], [0, 0]);
  });
}

test('refuses non-local callers, Device Link requests and missing documents without restoring', async t => {
  const f = await fixture(t);
  for (const context of [{ ...f.ctx, caller: 'web' }, { ...f.ctx, callerDocument: undefined }]) {
    for (const invoke of [f.get, f.preview]) await assert.rejects(invoke(context));
  }
  await assert.rejects(runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel: 'maker:get-session-tree' },
    () => f.get({ ...f.ctx, caller: 'device-link' })));
  assert.deepEqual([f.state.starts, f.state.reads], [0, 0]);
});

for (const cut of ['hold', 'release', 'owner', 'generation', 'document', 'abort']) {
  test('refuses before any restore after ' + cut, async t => {
    const f = await fixture(t);
    f.change(cut);
    for (const invoke of [f.get, f.preview]) await assert.rejects(invoke());
    assert.deepEqual([f.state.starts, f.state.reads], [0, 0]);
  });
}

test('after the read a hold alone still delivers, but a lost lease, window or account does not', async t => {
  const f = await fixture(t, 'live');
  assert.deepEqual(await f.get(), tree);
  f.change('hold');
  assert.equal(f.state.delivery(), true);
  for (const cut of ['document', 'owner', 'release']) {
    const g = await fixture(t, 'live');
    await g.get();
    g.change(cut);
    assert.equal(g.state.delivery(), false, cut);
  }
});

test('a hold during a cold tree read refuses, a hold after it still delivers the restored tree', async t => {
  const held = await fixture(t);
  held.state.onRead = () => held.change('hold');
  await assert.rejects(held.get(), /WRITER_STILL_RUNNING/);
  const f = await fixture(t);
  assert.deepEqual(await f.get(), tree);
  f.change('hold');
  assert.equal(f.state.delivery(), true);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] };
    assert.ok(slow.first.some(ms => ms > 0));
    t.diagnostic('slow fs seed=' + slow.seed + ' max observed ms=' + Math.max(...slow.first));
  }
});
