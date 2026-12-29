import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Maker, Session, type Logger } from '@cindy/maker-core';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { getDeviceLinkInvokeContext, runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { botProfiles, botSessionLinks, ghostCards, sessionPrRefs } from '../../../../desktop/src/main/localDb/schema.js';
import { createShadowSavepoint } from '../../../../desktop/src/main/git-snapshot/gitSnapshotService.js';
import { withSendToSessionLock } from '../../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { openForkDatabase } from '../../test-support/fork-receipt-fixture.js';
import { createHostSessionReader } from '../companion-assembly.js';
import { admitHostProfile } from '../handover-admission.js';
import { createRequestDocumentRegistry } from '../../assembly/request-document.js';
import { createTurnExecutor } from '../turn-executor.mjs';
import { createRestoreWorkspace } from './restoreWorkspace.js';
import { createSessionHistoryReads } from './sessionHistoryReadCore.js';
import { createSessionHistoryWrites, type SessionHistoryWriteEngine } from './sessionHistoryWriteCore.js';

const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
const tree = { roots: [], leafId: 'leaf', activePathIds: ['leaf'] };
type Event = Record<string, unknown> & { type: string };

async function fixture(t: TestContext, mode: 'live' | 'cold' = 'cold') {
  const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-history-write-')));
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
    held: false, epoch: 1, document: 'original', busy: false, canWrite: true, starts: 0, closes: 0, navigations: 0, rewinds: 0, drains: 0, stops: [] as string[],
    onStart() {}, afterRestore() {}, beforeDispatch() {}, afterDispatch() {}, failNative: '' as '' | 'before' | 'after', delivery: () => true,
  };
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
  const rewound = () => f.raw.prepare('SELECT client_id FROM messages WHERE rewind_at IS NOT NULL ORDER BY client_id').pluck().all();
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
  })({ agents: {}, logger, storage: { get: async () => null } } as unknown as ConstructorParameters<typeof Maker>[0]);
  const makeSession = () => {
    let ended = (_: IteratorResult<never>) => {};
    const session: Session = new Session({
      id: 'source', agentKind: 'pi', workDir: repo, logger, turnStallMs: 0,
      capabilities: { sessionTree: { supported: true }, rewind: { supported: true } } as Session['capabilities'],
      handle: {
        id: 'source-native',
        finalDispatchGuard: true,
        navigationDispatchGuard: true,
        setInteractionResolver() {},
        events: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(resolve => { ended = resolve; }) }) }),
        async getSessionTree() { return tree; },
        async navigateSessionTree(entry: string, options: { summarize?: boolean }, guard?: () => void) {
          assert.deepEqual([entry, options.summarize], ['entry', true]);
          await Promise.resolve();
          state.beforeDispatch();
          assert.ok(guard, 'navigation must be guarded');
          guard();
          state.navigations++;
          state.afterDispatch();
          return { tree, messages: [], contextTokens: 3, contextWindow: 100, draftText: 'draft' };
        },
        async commitRewindFiles(_user: string, _prior: string, options: { tailTurnsToDrop?: number }, guard?: () => void) {
          assert.equal(options.tailTurnsToDrop, 1);
          await Promise.resolve();
          state.beforeDispatch();
          assert.ok(guard, 'rewind must be guarded');
          if (state.failNative === 'before') throw new Error('native rewind failed');
          guard();
          if (state.failNative === 'after') throw new Error('native rewind failed');
          state.rewinds++;
          state.afterDispatch();
          return { sdkSessionId: 'source-native' };
        },
        async close() {
          state.closes++;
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
  const historyExecutor = {
    async restoreSession(...args: Parameters<typeof executor.restoreSession>) {
      const restored = await executor.restoreSession(...args);
      state.afterRestore();
      return restored;
    },
    autoResumeHistory: executor.autoResumeHistory, readSession,
    closeRuntime: (id: string, expected: Session, opts?: { retryFailedClose?: boolean }) => executor.closeRuntime(id, expected, opts),
    noteRewound: executor.noteRewound,
    async withInputStopped<T>(id: string, check: () => void, action: () => Promise<T>) {
      check();
      state.stops.push(id);
      return action();
    },
  };
  let currentExecutor: typeof historyExecutor | null = historyExecutor;
  const events: Event[] = [];
  const workspace = createRestoreWorkspace(() => { throw new Error('compensation failed'); });
  const engine: SessionHistoryWriteEngine = {
    getMaker: () => maker,
    assertWritable(session, id) {
      lease.assertCurrent();
      const live = maker.getSession(id);
      if (state.busy || live !== session && (live || session?.getStatus() !== 'closed')) throw new Error('writer busy');
    },
    async drain() { state.drains++; await executor.drainHistories(); },
    async publish(session, ids, deliver) {
      deliver();
      events.push({ type: 'message_deleted', sessionId: session.id, clientIds: ids });
    },
    restoreWorkspace: workspace,
  };
  let currentEngine: SessionHistoryWriteEngine | null = engine;
  let controller = new AbortController();
  const owner = { dataOwnerId: f.owner, ownerGeneration: 1 };
  const active = { ...owner };
  const writes = createSessionHistoryWrites({
    profile, admission: () => lease, readOwner: () => active, holdGeneration: () => state.epoch,
    engine: () => currentEngine, executor: () => currentExecutor, getMaker: () => maker,
    contextRecovery: () => ({ async resolveHandoffWindow() { return 200_000; } }),
    publish: event => events.push(event as Event),
  });
  const reads = createSessionHistoryReads({
    profile, admission: () => lease, readOwner: () => active, holdGeneration: () => state.epoch,
    getMaker: () => maker, executor: () => currentExecutor,
    contextRecovery: () => ({ async resolveHandoffWindow() { return 200_000; } }),
  });
  const ctx = {
    caller: 'local' as const, owner, callerDocument: 'original', signal: controller.signal,
    registerReplyCheck(check: () => boolean) {
      const previous = state.delivery;
      state.delivery = () => previous() && check();
    },
  };
  const call = (request: object = ctx) => ({
    request: request as typeof ctx, document: 'original', signal: controller.signal,
    assertCurrent() { if (state.document !== 'original') throw Object.assign(new Error('window replaced'), { code: 'PERMISSION_DENIED' }); },
  });
  const device = { controllerDeviceId: 'original', channel: 'maker:rewind:commit' };
  const fromDevice = (source = device, options: object = { allowFileRestore: false }) => runDeviceLinkInvokeContext(source, () => {
    const origin = getDeviceLinkInvokeContext();
    return writes('maker:rewind:commit', ['source', 'q', options], { ...call(), assertWritable() {
      if (!state.canWrite || getDeviceLinkInvokeContext() !== origin)
        throw Object.assign(new Error('device write retired'), { code: 'PERMISSION_DENIED' });
    } });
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
      case 'executor': currentExecutor = { ...historyExecutor }; break;
      case 'engine': currentEngine = { ...engine }; break;
      case 'busy': state.busy = true; break;
      case 'turn': {
        const session = maker.getSession('source');
        if (session) Object.defineProperty(session, 'isTurnRunning', { value: () => true });
        break;
      }
      case 'live': maker.install(makeSession()); break;
      default: assert.fail(cut);
    }
  };
  return {
    f, state, maker, executor, original, repo, events, change, rewound, ctx, writes, reads, lease, fromDevice,
    reconnect() { controller = new AbortController(); },
    navigate: (request?: object) => writes('maker:navigate-session-tree', ['source', 'entry', { summarize: true }], call(request)),
    tree: () => reads('maker:get-session-tree', ['source'], call()),
    rewind: (options: object = { allowFileRestore: false }, request?: object, clientId = 'q') =>
      writes('maker:rewind:commit', ['source', clientId, options], call(request)),
  };
}

function commitChange(repo: string) {
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  const info = path.join(git('rev-parse', '--absolute-git-dir'), 'info');
  fs.mkdirSync(info, { recursive: true });
  fs.writeFileSync(path.join(info, 'attributes'), 'sample.txt text eol=lf\n');
  const file = path.join(repo, 'sample.txt');
  fs.writeFileSync(file, 'initial\n');
  git('add', 'sample.txt');
  git('commit', '-qm', 'initial');
  return { git, file };
}

const visible = (events: Event[]) => events.map(event => event.type);

test('navigation restores a stopped Pi task once, commits the branch once and keeps the runtime like the desktop', async t => {
  const f = await fixture(t);
  f.f.raw.exec('UPDATE sessions SET cleared_at=1');
  assert.deepEqual(await f.navigate(), { tree, draftText: 'draft', cancelled: false });
  assert.deepEqual([f.state.starts, f.state.navigations, f.state.closes], [1, 1, 0]);
  const live = f.maker.getSession('source');
  assert.ok(live && live.getStatus() === 'active');
  assert.equal(f.executor.boundSession('source'), live);
  assert.deepEqual(visible(f.events), ['message_deleted', 'session_changed']);
  assert.equal(f.state.delivery(), true);
  assert.deepEqual(await f.navigate(), { tree, draftText: 'draft', cancelled: false });
  assert.deepEqual([f.state.starts, f.state.navigations], [1, 2]);
});

test('navigation of a running task never restores it and publishes the visible rows of the original account', async t => {
  const f = await fixture(t, 'live');
  assert.deepEqual(await f.navigate(), { tree, draftText: 'draft', cancelled: false });
  assert.deepEqual([f.state.starts, f.state.navigations], [0, 1]);
  assert.equal(f.maker.getSession('source'), f.original);
  assert.deepEqual(visible(f.events), ['message_deleted', 'session_changed']);
  assert.ok(f.events.every(event => event.sessionId === 'source'));
  assert.deepEqual(f.rewound(), ['q', 'reply']);
});

test('a switched branch whose history rewrite fails is reported unknown and is not switched again until the tree is reloaded', async t => {
  const f = await fixture(t, 'live');
  f.state.afterDispatch = () => {
    f.f.raw.exec("CREATE TRIGGER fail_rehydrate BEFORE UPDATE OF rewind_at ON messages WHEN NEW.rewind_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'rehydrate failed'); END");
  };
  await assert.rejects(f.navigate(), { code: 'RESULT_UNKNOWN' });
  assert.equal(f.state.navigations, 1);
  f.state.afterDispatch = () => {};
  f.f.raw.exec('DROP TRIGGER fail_rehydrate');
  await assert.rejects(f.navigate(), { code: 'RESULT_UNKNOWN' });
  assert.equal(f.state.navigations, 1);
  assert.deepEqual(await f.tree(), tree);
  assert.deepEqual(await f.navigate(), { tree, draftText: 'draft', cancelled: false });
  assert.equal(f.state.navigations, 2);
});

test('a native failure after the branch switch is sent is unknown, while one before sending stays retryable', async t => {
  const f = await fixture(t, 'live');
  f.state.beforeDispatch = () => { throw new Error('pi get_tree failed'); };
  await assert.rejects(f.navigate(), (error: { code?: string }) => error.code !== 'RESULT_UNKNOWN');
  assert.equal(f.state.navigations, 0);
  f.state.beforeDispatch = () => {};
  f.state.afterDispatch = () => { throw new Error('pi get_tree after navigation failed'); };
  await assert.rejects(f.navigate(), { code: 'RESULT_UNKNOWN' });
  assert.equal(f.state.navigations, 1);
  f.state.afterDispatch = () => {};
  await assert.rejects(f.navigate(), { code: 'RESULT_UNKNOWN' });
  assert.equal(f.state.navigations, 1);
});

function requests(f: Awaited<ReturnType<typeof fixture>>) {
  const registry = createRequestDocumentRegistry();
  const connection = Symbol('connection');
  const window = new AbortController();
  return (document: string) => {
    const finished: Array<() => void> = [];
    const checks: Array<() => boolean> = [];
    let authorized = true;
    const request = {
      ...f.ctx, callerDocument: document, signal: new AbortController().signal,
      assertCallerAuthorized() { if (!authorized) throw Object.assign(new Error('caller retired'), { code: 'PERMISSION_DENIED' }); },
      registerReplyCheck(check: () => boolean) { checks.push(check); },
      onReplyFinished(done: () => void) { finished.push(done); },
    };
    registry.bindAuthenticatedRequest(request, { document, owner: f.ctx.owner, connection, signal: window.signal });
    const grant = registry.capture(request, () => f.ctx.owner, f.lease);
    assert.ok(grant);
    const call = { request, document, signal: grant.signal, assertCurrent: grant.assertCurrent };
    return {
      call, delivered: () => checks.every(check => check()),
      finish() { for (const done of finished) done(); },
      deauthorize() { authorized = false; },
      write: (channel: 'rewind' | 'navigate', id = 'source') => channel === 'rewind'
        ? f.writes('maker:rewind:commit', [id, 'q', { allowFileRestore: false }], call)
        : f.writes('maker:navigate-session-tree', [id, 'entry', { summarize: true }], call),
      readTree: (id = 'source') => f.reads('maker:get-session-tree', [id], call),
    };
  };
}

for (const action of ['rewind', 'navigate'] as const) for (const window of ['same', 'other']) {
  test(action + ' keeps its own authority when a later request from the ' + window + ' window finishes first', async t => {
    const f = await fixture(t, 'live');
    const open = requests(f);
    const a = open('original');
    f.state.afterDispatch = async () => {
      const b = open(window === 'same' ? 'original' : 'other');
      await assert.rejects(b.write('navigate', 'missing'), { code: 'NOT_FOUND' });
      b.finish();
      assert.equal(b.call.signal.aborted, true);
    };
    await a.write(action);
    assert.deepEqual([f.state.rewinds + f.state.navigations, f.rewound()], [1, ['q', 'reply']]);
    assert.deepEqual(visible(f.events), action === 'rewind' ? ['message_deleted'] : ['message_deleted', 'session_changed']);
    assert.equal(a.delivered(), true);
    a.finish();
    assert.equal(a.delivered(), false);
  });
}

test('real document cleanup after validated navigate and recovery tree read allows subsequent navigation, while short-circuited tree cleanup keeps RESULT_UNKNOWN', async t => {
  const f = await fixture(t, 'live');
  const open = requests(f);
  const first = open('original');
  assert.deepEqual(await first.write('navigate'), { tree, draftText: 'draft', cancelled: false });
  assert.equal(first.delivered(), true);
  first.finish();
  assert.equal(first.call.signal.aborted, true);

  const second = open('original');
  assert.deepEqual(await second.write('navigate'), { tree, draftText: 'draft', cancelled: false });
  assert.equal(second.delivered(), true);
  second.finish();
  assert.equal(f.state.navigations, 2);

  f.state.afterDispatch = () => f.change('hold');
  const failed = open('original');
  await assert.rejects(failed.write('navigate'), { code: 'RESULT_UNKNOWN' });
  failed.finish();
  f.state.held = false;
  f.state.afterDispatch = () => {};

  const shortCircuitedTree = open('original');
  assert.deepEqual(await shortCircuitedTree.readTree(), tree);
  shortCircuitedTree.deauthorize();
  assert.equal(shortCircuitedTree.delivered(), false);
  shortCircuitedTree.finish();
  const stillBlocked = open('original');
  await assert.rejects(stillBlocked.write('navigate'), { code: 'RESULT_UNKNOWN' });
  stillBlocked.finish();
  assert.equal(f.state.navigations, 3);

  const deliveredTree = open('original');
  assert.deepEqual(await deliveredTree.readTree(), tree);
  assert.equal(deliveredTree.delivered(), true);
  deliveredTree.finish();
  assert.equal(deliveredTree.call.signal.aborted, true);
  const recovered = open('original');
  assert.deepEqual(await recovered.write('navigate'), { tree, draftText: 'draft', cancelled: false });
  assert.equal(recovered.delivered(), true);
  recovered.finish();
  assert.equal(f.state.navigations, 4);

  const navDeauthBeforeFinal = open('original');
  assert.deepEqual(await navDeauthBeforeFinal.write('navigate'), { tree, draftText: 'draft', cancelled: false });
  assert.equal(navDeauthBeforeFinal.delivered(), true);
  navDeauthBeforeFinal.deauthorize();
  assert.equal(navDeauthBeforeFinal.delivered(), false);
  navDeauthBeforeFinal.finish();
  const blockedAfterNavDeauth = open('original');
  await assert.rejects(blockedAfterNavDeauth.write('navigate'), { code: 'RESULT_UNKNOWN' });
  blockedAfterNavDeauth.finish();
  assert.equal(f.state.navigations, 5);

  const treeDeauthBeforeFinal = open('original');
  assert.deepEqual(await treeDeauthBeforeFinal.readTree(), tree);
  assert.equal(treeDeauthBeforeFinal.delivered(), true);
  treeDeauthBeforeFinal.deauthorize();
  assert.equal(treeDeauthBeforeFinal.delivered(), false);
  treeDeauthBeforeFinal.finish();
  const stillBlockedAfterTreeDeauth = open('original');
  await assert.rejects(stillBlockedAfterTreeDeauth.write('navigate'), { code: 'RESULT_UNKNOWN' });
  stillBlockedAfterTreeDeauth.finish();
  assert.equal(f.state.navigations, 5);

  const finalTree = open('original');
  assert.deepEqual(await finalTree.readTree(), tree);
  assert.equal(finalTree.delivered(), true);
  finalTree.finish();
  const finalNav = open('original');
  assert.deepEqual(await finalNav.write('navigate'), { tree, draftText: 'draft', cancelled: false });
  assert.equal(finalNav.delivered(), true);
  finalNav.finish();
  assert.equal(f.state.navigations, 6);
});

for (const action of ['rewind', 'navigate'] as const) for (const revoke of ['finish', 'deauthorize'] as const) {
  test(action + ' is refused after its own request ends by ' + revoke + ' even while a newer request from that window is live', async t => {
    const f = await fixture(t, 'live');
    const open = requests(f);
    const a = open('original');
    let b: ReturnType<ReturnType<typeof requests>> | undefined;
    f.state.afterDispatch = () => {
      b = open('original');
      a[revoke]();
    };
    await assert.rejects(a.write(action));
    assert.deepEqual([f.state.rewinds + f.state.navigations, f.rewound(), f.events.length],
      action === 'rewind' ? [1, ['q', 'reply'], 1] : [1, [], 0]);
    assert.equal(a.delivered(), false);
    b!.call.assertCurrent();
    assert.equal(b!.delivered(), true);
  });
}

for (const cut of ['hold', 'release', 'document', 'owner', 'database', 'abort', 'turn']) {
  test('the final in-lock check refuses the branch switch after ' + cut + ' and leaves history untouched', async t => {
    const f = await fixture(t, 'live');
    f.state.beforeDispatch = () => f.change(cut);
    await assert.rejects(f.navigate());
    assert.deepEqual([f.state.navigations, f.events.length, f.rewound()], [0, 0, []]);
  });
}

for (const cut of ['hold', 'release', 'document', 'owner', 'database', 'executor', 'live']) {
  test('a cold navigation restore interrupted by ' + cut + ' sends nothing and never closes a successor', async t => {
    const f = await fixture(t);
    let created: Session | undefined;
    f.state.onStart = () => { created = f.maker.getSession('source'); f.change(cut); };
    await assert.rejects(f.navigate());
    assert.deepEqual([f.state.starts, f.state.navigations, f.events.length], [1, 0, 0]);
    const live = f.maker.getSession('source');
    if (cut === 'live') assert.ok(live && live !== created && live.getStatus() === 'active');
    else assert.deepEqual([live, created?.getStatus()], [undefined, 'closed']);
  });
}

test('a committed navigation is not delivered to a replaced window or account, but a later hold still delivers', async t => {
  for (const cut of ['document', 'owner', 'release']) {
    const f = await fixture(t, 'live');
    f.state.afterDispatch = () => f.change(cut);
    await assert.rejects(f.navigate());
    assert.equal(f.state.navigations, 1);
    const g = await fixture(t, 'live');
    await g.navigate();
    assert.equal(g.state.delivery(), true, cut);
    g.change(cut);
    assert.equal(g.state.delivery(), false, cut);
  }
  const f = await fixture(t, 'live');
  await f.navigate();
  f.change('hold');
  assert.equal(f.state.delivery(), true);
});

test('a rewind restores a stopped task for the commit only, rewinds once and closes its own runtime', async t => {
  const f = await fixture(t);
  const result = await f.rewind() as { id: string };
  assert.equal(result.id, 'source');
  assert.deepEqual([f.state.starts, f.state.rewinds, f.state.closes, f.state.drains], [1, 1, 1, 2]);
  assert.deepEqual(f.rewound(), ['q', 'reply']);
  assert.equal(f.maker.getSession('source'), undefined);
  assert.equal(f.executor.sessionBinding('source'), undefined);
  assert.deepEqual(f.events, [{ type: 'message_deleted', sessionId: 'source', clientIds: ['q', 'reply'] }]);
  assert.equal(f.state.delivery(), true);
});

test('a committed cold rewind is withheld from a replaced window, account or lease, but a later hold still delivers', async t => {
  for (const cut of ['document', 'owner', 'release', 'database']) {
    const f = await fixture(t);
    await f.rewind();
    assert.equal(f.state.delivery(), true, cut);
    f.change(cut);
    assert.equal(f.state.delivery(), false, cut);
  }
  const f = await fixture(t);
  await f.rewind();
  f.change('hold');
  assert.equal(f.state.delivery(), true);
});

test('a retry after a lost reply returns the committed rewind without a second native rewind', async t => {
  for (const mode of ['live', 'cold'] as const) {
    const f = await fixture(t, mode);
    const first = await f.rewind();
    const again = await f.rewind();
    assert.deepEqual(again, first, mode);
    assert.equal(f.state.rewinds, 1, mode);
    assert.deepEqual(f.rewound(), ['q', 'reply']);
    assert.equal(f.events.length, 1, mode);
    if (mode === 'live') assert.equal(f.maker.getSession('source'), f.original);
    else assert.equal(f.maker.getSession('source'), undefined);
  }
});

test('a rewind with workspace restore reverts the file and history together through the original Git checkout', async t => {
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
  const head = git('rev-parse', 'HEAD');
  const history = git('log', '--format=%H %s');
  assert.equal((await f.rewind({}) as { id: string }).id, 'source');
  assert.deepEqual(fs.readFileSync(file), Buffer.from('initial\n'));
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('log', '--format=%H %s'), history);
  assert.deepEqual([f.state.rewinds, f.rewound()], [1, ['q', 'reply']]);
  assert.deepEqual(f.events, [{ type: 'message_deleted', sessionId: 'source', clientIds: ['q', 'reply'] }]);
  assert.equal(f.maker.getSession('source'), undefined);
});

for (const mode of ['live', 'cold'] as const) {
  test('a ' + mode + ' rewind across an engine switch restarts the task and moves its files and history together', async t => {
    const f = await fixture(t, mode);
    const { file } = commitChange(f.repo);
    for (const [anchor, before, after] of [['first', 'base\n', 'initial\n'], ['q', 'initial\n', 'changed\n']]) {
      fs.writeFileSync(file, before!);
      const start = await createShadowSavepoint(f.repo, {
        sessionId: 'source', label: 'before', meta: { kind: 'turn-start', anchor }, recordUnchanged: true,
      });
      fs.writeFileSync(file, after!);
      await createShadowSavepoint(f.repo, {
        sessionId: 'source', label: 'after', meta: { kind: 'after-edit', anchor, baselineCommit: start.commit! },
      });
    }
    const profile = path.dirname(f.f.raw.name);
    const receipt = () => path.join(profile, fs.readdirSync(profile).find(name => name.startsWith('.rewind-'))!);
    const onDisk: Array<[string, Buffer]> = [];
    f.f.raw.function('cut_power', () => {
      for (const name of [file, receipt()]) onDisk.push([name, fs.readFileSync(name)]);
      return 0;
    });
    f.f.raw.exec(`INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES
        ('first','first','source','user','"first"',0), ('s','s','source','agent_switch','{}',3);
      CREATE TRIGGER refuse BEFORE UPDATE OF rewind_at ON messages BEGIN SELECT cut_power(); SELECT RAISE(ABORT, 'disk full'); END`);
    const sdk = () => f.f.raw.prepare('SELECT sdk_session_id FROM sessions').pluck().get();
    await assert.rejects(f.rewind({}), /disk full/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'changed\n');
    assert.deepEqual([f.rewound(), sdk(), f.events, f.maker.getSession('source')], [[], 'source-native', [], undefined]);
    f.f.raw.exec('DROP TRIGGER refuse');
    assert.equal(onDisk[0]![1].toString(), 'initial\n');
    for (const [name, bytes] of onDisk) fs.writeFileSync(name, bytes);
    const committed = () => !f.f.raw.inTransaction && f.rewound().length > 0;
    Object.defineProperty(f.state, 'busy', { configurable: true, get: committed });
    assert.equal((await f.rewind({}) as { id: string }).id, 'source');
    Object.defineProperty(f.state, 'busy', { value: false });
    assert.equal(fs.readFileSync(file, 'utf8'), 'initial\n');
    const [marker, ...rewound] = f.rewound();
    assert.match(String(marker), /^context-rebuild:/);
    assert.deepEqual([f.state.rewinds, rewound, sdk(), f.maker.getSession('source')], [0, ['q', 'reply', 's'], null, undefined]);
    assert.equal(f.events.length, 1);
    const starts = f.state.starts;
    await f.rewind({}, f.ctx, 'first');
    assert.deepEqual([f.state.starts, f.rewound().includes('first'), sdk()], [starts, true, null]);
    assert.equal(fs.readFileSync(file, 'utf8'), 'base\n');
  });
}

for (const cut of ['busy', 'turn']) {
  test('a task with ' + (cut === 'turn' ? 'a running turn' : 'queued input') + ' is refused without restoring or changing history',
    async t => {
      const f = await fixture(t, 'live');
      f.change(cut);
      await assert.rejects(f.rewind());
      assert.deepEqual([f.state.starts, f.state.rewinds, f.rewound()], [0, 0, []]);
      assert.equal(f.maker.getSession('source'), f.original);
    });
}

test('a rewind asked to stop the running task first waits for it and rewinds once', async t => {
  const f = await fixture(t, 'live');
  let settling = 2;
  Object.defineProperty(f.original, 'isTurnRunning', { value: () => !f.state.stops.length || settling-- > 0 });
  await assert.rejects(f.rewind(), { code: 'SESSION_RUNNING' });
  Object.defineProperty(f.original, 'supportsGuardedRewind', { configurable: true, value: false });
  await assert.rejects(f.rewind({ stopIfRunning: true }), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.deepEqual(f.state.stops, []);
  Object.defineProperty(f.original, 'supportsGuardedRewind', { value: true });
  const file = path.join(f.repo, 'sample.txt');
  fs.writeFileSync(file, 'changed\n');
  await f.rewind({ stopIfRunning: true });
  assert.deepEqual([f.state.stops, f.state.rewinds, f.rewound()], [['source'], 1, ['q', 'reply']]);
  assert.equal(fs.readFileSync(file, 'utf8'), 'changed\n');
});

test('a device of the same account rewinds a live or stopped task once, and a retry returns the first result', async t => {
  for (const mode of ['live', 'cold'] as const) for (const options of [undefined, { stopIfRunning: true }, { requireLatestUser: true, allowFileRestore: false }]) {
    const f = await fixture(t, mode);
    f.state.onStart = () => assert.equal(getDeviceLinkInvokeContext(), null);
    f.state.canWrite = false;
    await assert.rejects(f.fromDevice(undefined, options), { code: 'PERMISSION_DENIED' });
    assert.deepEqual([f.state.rewinds, f.rewound()], [0, []]);
    f.state.canWrite = true;
    const first = await f.fromDevice(undefined, options) as { id: string };
    assert.equal(first.id, 'source');
    assert.deepEqual(await f.fromDevice(undefined, options), first);
    assert.deepEqual([f.state.rewinds, f.rewound(), f.events.length], [1, ['q', 'reply'], 1]);
  }
});

test('a device that loses write access before the native rewind changes nothing', async t => {
  const f = await fixture(t, 'live');
  f.state.beforeDispatch = () => { f.state.canWrite = false; };
  await assert.rejects(f.fromDevice());
  assert.deepEqual([f.state.rewinds, f.rewound(), f.events], [0, [], []]);
});

for (const [caller, mode] of [['device', 'live'], ['device', 'cold'], ['window', 'live'], ['window', 'cold']] as const) {
  test('a ' + mode + ' rewind whose ' + caller + ' goes away after the native rewind still finishes and stays repeatable', async t => {
    const f = await fixture(t, mode);
    const run = () => caller === 'device' ? f.fromDevice() : f.rewind();
    f.state.afterDispatch = () => { f.state.canWrite = false; f.change('document'); f.change('abort'); };
    await run().catch(() => {});
    assert.deepEqual([f.state.rewinds, f.rewound(), f.events.map(event => event.type)], [1, ['q', 'reply'], ['message_deleted']]);
    f.state.canWrite = true;
    f.state.document = 'original';
    f.reconnect();
    assert.equal((await run() as { id: string }).id, 'source');
    assert.deepEqual([f.state.rewinds, f.events.length], [1, 1]);
  });
}

test('a stale preview target is refused and the restored runtime is closed', async t => {
  const f = await fixture(t);
  f.f.raw.exec("UPDATE messages SET rewind_at=5 WHERE client_id='q'");
  await assert.rejects(f.rewind());
  assert.deepEqual([f.state.starts, f.state.rewinds, f.state.closes], [1, 0, 1]);
  assert.equal(f.maker.getSession('source'), undefined);
  f.f.raw.exec("DELETE FROM messages WHERE client_id='q'");
  await assert.rejects(f.rewind(), { code: 'MESSAGE_NOT_FOUND' });
  assert.equal(f.maker.getSession('source'), undefined);
});

for (const when of ['before', 'after'] as const) {
  test('a native rewind failure ' + when + ' dispatch commits no history and closes the restored runtime', async t => {
    const f = await fixture(t);
    f.state.failNative = when;
    await assert.rejects(f.rewind(), when === 'before' ? /native rewind failed/ : { code: 'RESULT_UNKNOWN' });
    assert.deepEqual([f.state.rewinds, f.rewound(), f.events.length], [0, [], 0]);
    assert.equal(f.maker.getSession('source'), undefined);
    f.state.failNative = '';
    if (when === 'after') {
      await assert.rejects(f.rewind(), { code: 'RESULT_UNKNOWN' });
      assert.deepEqual([f.state.rewinds, f.rewound()], [0, []]);
      return;
    }
    await f.rewind();
    assert.deepEqual([f.state.rewinds, f.rewound()], [1, ['q', 'reply']]);
  });
}

for (const cut of ['hold', 'release', 'document', 'owner', 'database', 'abort', 'engine']) {
  test('the final in-lock check refuses the native rewind after ' + cut + ' and leaves history untouched', async t => {
    const f = await fixture(t);
    f.state.beforeDispatch = () => f.change(cut);
    await assert.rejects(f.rewind());
    assert.deepEqual([f.state.rewinds, f.rewound(), f.events.length], [0, [], 0]);
    const live = f.maker.getSession('source');
    assert.ok(!live || live.getStatus() !== 'active' || cut === 'hold' || cut === 'release',
      'only a held or released writer may keep the restored runtime for its own close');
  });
}

for (const cut of ['hold', 'release', 'document', 'owner', 'generation', 'database', 'executor', 'live']) {
  test('a cold rewind restore interrupted by ' + cut + ' rewinds nothing and never closes a successor', async t => {
    const f = await fixture(t);
    let created: Session | undefined;
    f.state.onStart = () => { created = f.maker.getSession('source'); f.change(cut); };
    await assert.rejects(f.rewind());
    assert.deepEqual([f.state.starts, f.state.rewinds, f.rewound()], [1, 0, []]);
    const live = f.maker.getSession('source');
    if (cut === 'live') assert.ok(live && live !== created && live.getStatus() === 'active');
    else assert.notEqual(live?.getStatus(), 'active');
  });
}

test('a task replaced between its cold restore and the commit is neither rewound nor closed', async t => {
  const f = await fixture(t);
  let successor: Session | undefined;
  f.state.afterRestore = () => { f.change('live'); successor = f.maker.getSession('source'); };
  await assert.rejects(f.rewind(), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual([f.state.starts, f.state.rewinds, f.rewound()], [1, 0, []]);
  assert.equal(f.maker.getSession('source'), successor);
  assert.equal(successor?.getStatus(), 'active');
});

for (const cut of ['hold', 'release', 'document', 'owner', 'generation', 'abort']) {
  test('refuses both writes before any restore after ' + cut, async t => {
    const f = await fixture(t);
    f.change(cut);
    await assert.rejects(f.navigate());
    await assert.rejects(f.rewind());
    assert.deepEqual([f.state.starts, f.state.navigations, f.state.rewinds, f.rewound()], [0, 0, 0, []]);
  });
}

for (const [name, sql] of [
  ['an SSH task', "UPDATE sessions SET remote_host_id='host'"],
  ['an Agent computer task', "UPDATE sessions SET agent_device_id='device'"],
  ['a task without a working directory', 'UPDATE sessions SET working_dir=NULL'],
] as const) {
  test('refuses ' + name + ' without restoring', async t => {
    const f = await fixture(t);
    f.f.raw.exec(sql);
    await assert.rejects(f.navigate());
    await assert.rejects(f.rewind());
    assert.deepEqual([f.state.starts, f.state.navigations, f.state.rewinds], [0, 0, 0]);
  });
}

test('refuses other callers, Device Link requests and missing documents without restoring', async t => {
  const f = await fixture(t);
  for (const request of [{ ...f.ctx, caller: 'web' }, { ...f.ctx, callerDocument: 'other' }]) {
    await assert.rejects(f.navigate(request), { code: 'PERMISSION_DENIED' });
    await assert.rejects(f.rewind(undefined, request), { code: 'PERMISSION_DENIED' });
  }
  const device = { controllerDeviceId: 'original', channel: 'maker:rewind:commit' };
  await assert.rejects(runDeviceLinkInvokeContext(device, () => f.rewind()), { code: 'PERMISSION_DENIED' });
  const sharedTask = { taskId: 'task', memberId: 'member' };
  for (const source of [{ ...device, controllerDeviceId: 'peer' }, { ...device, channel: 'maker:rewind:preview' }, { ...device, sharedTask }])
    await assert.rejects(f.fromDevice(source as unknown as typeof device), { code: 'PERMISSION_DENIED' }, JSON.stringify(source));
  assert.deepEqual([f.state.starts, f.state.navigations, f.state.rewinds], [0, 0, 0]);
});

test('both writes wait for the task send lock held by another writer and then run once', async t => {
  const f = await fixture(t);
  for (const [name, run] of [['rewind', () => f.rewind()], ['navigate', () => f.navigate()]] as const) {
    let release!: () => void;
    const held = withSendToSessionLock('source', () => new Promise<void>(resolve => { release = resolve; }));
    const pending = run();
    for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([f.state.rewinds, f.state.navigations], name === 'rewind' ? [0, 0] : [1, 0], name);
    release();
    await held;
    await pending;
  }
  assert.deepEqual([f.state.rewinds, f.state.navigations, f.rewound()], [1, 1, ['q', 'reply']]);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] };
    assert.ok(slow.first.some(ms => ms > 0));
    t.diagnostic('slow fs seed=' + slow.seed + ' max observed ms=' + Math.max(...slow.first));
  }
});
