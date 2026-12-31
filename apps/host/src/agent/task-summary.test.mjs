import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { commitVolatileAppSession, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { messages, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createInputQueue } from './input-queue.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createHostTaskSummary } from './task-summary.ts';
import { createPinnedCardModeRelay } from '../../../desktop/src/main/hostPinnedCardModeRelay.ts';
import { sessionTaskSummaryIpcBindings } from '../ipc-bindings/session-task-summary.ts';

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(r => setImmediate(r));
  }
  throw new Error('Timed out waiting for condition');
}

function gate() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

async function openOwner(root, ownerId) {
  const profile = path.join(root, ownerId);
  mkdirSync(profile, { recursive: true });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  return { profile, database: createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() }) };
}

async function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-task-summary-'));
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  configureAppDataDir(path.join(root, 'app-data'));
  const ownerA = await openOwner(root, 'owner-a');
  const ownerB = await openOwner(root, 'owner-b');
  configureHostOwner({ userDataDir: ownerA.profile, ownerId: 'owner-a' });
  configureUserDataDir(ownerA.profile);
  commitVolatileAppSession('cloud', 'owner-a', true);
  setCurrentDbClient(ownerA.database, 'owner-a');
  t.after(async () => {
    commitVolatileAppSession('signed-out', null, true);
    clearCurrentDbClient();
    await ownerA.database.dispose();
    await ownerB.database.dispose();
    configureHostOwner({ userDataDir: ownerA.profile, ownerId: null });
    rmSync(root, { recursive: true, force: true });
  });

  const events = [];
  const dispatches = [];
  let active = 0;
  let maxActive = 0;
  let held = null;
  let holdGeneration = 0;
  let answer = async () => ({ ok: true, text: '正在核对置顶摘要' });
  let chainSource = 'custom';
  let routeDisabled = false;
  const busy = new Set();
  const agentCalls = [];
  const autoReview = {
    chain: {
      getEffectiveAuxiliaryModelChain: () => ({ source: chainSource, candidates: [] }),
      getEffectiveAuxiliaryModelChainSnapshot: () => `${chainSource}:[]`,
    },
    isOneShotRouteDisabled: async () => routeDisabled,
    oneShot: {
      agentSupportsOneShot: () => true,
      requestUtilityText: async (_maker, prompt, opts) => {
        if (!(await opts.beforeDispatch())) return { ok: false };
        dispatches.push(opts.sessionId);
        active += 1;
        maxActive = Math.max(maxActive, active);
        try { return await answer(prompt, opts); }
        finally { active -= 1; }
      },
    },
  };
  const maker = { oneShot: async (agentKind, _prompt, opts) => {
    if (!(await opts.beforeDispatch())) return '';
    agentCalls.push(agentKind);
    return '会话模型写的摘要';
  } };
  const startHost = () => createHostTaskSummary({
    getAutoReview: () => autoReview,
    getMaker: () => maker,
    profileHoldReason: () => held,
    profileHoldGeneration: () => holdGeneration,
    isSessionTurnPendingCompletion: id => busy.has(id),
    publish: event => events.push(event),
  });
  const summary = startHost();

  async function seedPinned(database, id, extra = {}) {
    await database.drizzle.insert(sessions).values({
      id, title: '置顶任务', workingDir: root, agentKind: 'cc', model: 'claude-fable-5-2',
      status: 'active', createdAt: 1000, updatedAt: Date.now(), pinnedAt: 2000, ...extra,
    });
    await database.drizzle.insert(messages).values({
      id: `${id}-u`, clientId: `${id}-u`, sessionId: id, role: 'user', content: JSON.stringify('检查置顶卡片'), createdAt: 3000,
    });
  }
  async function summaryOf(database, id) {
    const [row] = await database.drizzle.select({ summary: sessions.summary }).from(sessions).where(eq(sessions.id, id)).limit(1);
    return row?.summary ?? null;
  }
  const summaryEvents = id => events.filter(e => e.type === 'session_changed' && e.sessionId === id && typeof e.patch?.summary === 'string');

  return {
    root, ownerA, ownerB, summary, startHost, events, dispatches, summaryEvents, seedPinned, summaryOf,
    maxActive: () => maxActive, agentCalls, busy,
    setChainSource: source => { chainSource = source; },
    setRouteDisabled: value => { routeDisabled = value; },
    setAnswer: fn => { answer = fn; },
    setHeld: reason => { held = reason; holdGeneration += 1; },
    releaseHold: () => { held = null; holdGeneration += 1; },
    switchToOwnerB: () => {
      commitVolatileAppSession('cloud', 'owner-b', true);
      setCurrentDbClient(ownerB.database, 'owner-b');
    },
    switchToOwnerA: () => {
      commitVolatileAppSession('cloud', 'owner-a', true);
      setCurrentDbClient(ownerA.database, 'owner-a');
    },
  };
}

test('concurrent triggers for one pinned task run one model request at a time and coalesce the rest', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.seedPinned(f.ownerA.database, 'p1');
  const first = gate();
  f.setAnswer(async () => { await first.promise; return { ok: true, text: '第一次摘要' }; });
  f.summary.setPinnedSectionCardMode(true);
  const triggers = [
    f.summary.maybeGenerate('p1', { force: true }),
    f.summary.maybeGenerate('p1', { force: true }),
    f.summary.maybeGenerate('p1', { force: true }),
    f.summary.maybeGenerate('p1'),
    f.summary.maybeGenerate('p1'),
  ];
  await waitFor(() => f.dispatches.length === 1);
  f.setAnswer(async () => ({ ok: true, text: '最新摘要' }));
  first.release();
  await Promise.all(triggers);
  assert.equal(f.maxActive(), 1);
  assert.deepEqual(f.dispatches, ['p1', 'p1']);
  assert.equal(await f.summaryOf(f.ownerA.database, 'p1'), '最新摘要');
  assert.deepEqual(f.summaryEvents('p1').map(e => e.patch.summary), ['第一次摘要', '最新摘要']);
});

test('switching account while a summary is in flight drops the result instead of writing either account', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.seedPinned(f.ownerA.database, 'p2');
  await f.seedPinned(f.ownerB.database, 'p2');
  const pending = gate();
  f.setAnswer(async () => { await pending.promise; return { ok: true, text: '旧账号的摘要' }; });
  f.summary.setPinnedSectionCardMode(true);
  const run = f.summary.maybeGenerate('p2', { force: true });
  await waitFor(() => f.dispatches.length === 1);
  f.switchToOwnerB();
  pending.release();
  await run;
  assert.equal(await f.summaryOf(f.ownerA.database, 'p2'), null);
  assert.equal(await f.summaryOf(f.ownerB.database, 'p2'), null);
  assert.deepEqual(f.summaryEvents('p2'), []);
});

test('a profile hold raised while a summary is in flight drops the result', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.seedPinned(f.ownerA.database, 'p3');
  const pending = gate();
  f.setAnswer(async () => { await pending.promise; return { ok: true, text: '暂停期间的摘要' }; });
  f.summary.setPinnedSectionCardMode(true);
  const run = f.summary.maybeGenerate('p3', { force: true });
  await waitFor(() => f.dispatches.length === 1);
  f.setHeld('profile-switch');
  pending.release();
  await run;
  assert.equal(await f.summaryOf(f.ownerA.database, 'p3'), null);
  assert.deepEqual(f.summaryEvents('p3'), []);
});

for (const [chain, disabled, expected] of [['custom', false, null], ['auto', true, null], ['auto', false, '会话模型写的摘要']]) {
  test(`when the utility model fails, a ${chain} chain${disabled ? ' with the task route disabled' : ''} ${expected ? 'falls back to' : 'never reaches'} the task's own agent`, { timeout: 30_000 }, async t => {
    const f = await fixture(t);
    await f.seedPinned(f.ownerA.database, 'p5');
    f.setChainSource(chain);
    f.setRouteDisabled(disabled);
    f.setAnswer(async () => ({ ok: false }));
    f.summary.setPinnedSectionCardMode(true);
    await f.summary.maybeGenerate('p5', { force: true });
    assert.deepEqual(f.agentCalls, expected ? ['claude-code'] : []);
    assert.equal(await f.summaryOf(f.ownerA.database, 'p5'), expected);
  });
}

test('ACP task summaries use the utility chain without falling back to a built-in agent', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  f.setChainSource('auto');
  f.summary.setPinnedSectionCardMode(true);
  await f.summary.sessionsListed();
  await f.seedPinned(f.ownerA.database, 'plugin-task', { agentKind: 'acp' });
  f.setAnswer(async () => ({ ok: false }));
  await f.summary.maybeGenerate('plugin-task', { force: true });
  assert.deepEqual(f.dispatches, ['plugin-task']);
  assert.deepEqual(f.agentCalls, []);
  assert.equal(await f.summaryOf(f.ownerA.database, 'plugin-task'), null);

  f.setAnswer(async () => ({ ok: true, text: '插件任务摘要' }));
  await f.summary.maybeGenerate('plugin-task', { force: true });
  assert.deepEqual(f.dispatches, ['plugin-task', 'plugin-task']);
  assert.deepEqual(f.agentCalls, []);
  assert.equal(await f.summaryOf(f.ownerA.database, 'plugin-task'), '插件任务摘要');
});

for (const failure of ['rejecting utility', 'throwing trigger', 'rejecting trigger']) {
  test(`a ${failure} after a done event does not hold up the turn or the next input`, { timeout: 30_000 }, async t => {
    const f = await fixture(t);
    await f.seedPinned(f.ownerA.database, 'p4');
    f.setAnswer(async () => { throw new Error('utility down'); });
    f.summary.setPinnedSectionCardMode(true);
    await waitFor(() => f.dispatches.length === 1);
    const triggered = [];
    const maker = createFakeMaker();
    maker.onSent(id => queueMicrotask(() => maker.getSession(id).emit({ type: 'done', data: {} })));
    const sentTexts = () => maker.getSession('p4')?.sent ?? [];
    const queue = createInputQueue({
      getMaker: () => maker,
      statDirectory: async () => ({ isDirectory: () => true }),
      readSession: async id => {
        const [row] = await f.ownerA.database.drizzle.select().from(sessions).where(eq(sessions.id, id)).limit(1);
        return row;
      },
      persistMessage: async () => {},
      sent: () => {},
      admitLocalRoute: async () => {},
      hub: { publish: event => f.events.push(event) },
      onTurnDone: id => {
        triggered.push(id);
        if (failure === 'throwing trigger') throw new Error('trigger threw');
        if (failure === 'rejecting trigger') return Promise.reject(new Error('trigger rejected'));
        return f.summary.turnDone(id);
      },
    });
    t.after(async () => { await queue.dispose(); });
    await queue.enqueue('p4', { clientId: 'c1', text: '第一条' });
    await waitFor(() => triggered.length === 1 && !queue.isTurnRunning('p4'));
    await queue.enqueue('p4', { clientId: 'c2', text: '第二条' });
    await waitFor(() => triggered.length === 2 && !queue.isTurnRunning('p4'));
    assert.deepEqual(sentTexts(), ['第一条', '第二条']);
    assert.equal(f.dispatches.length, failure === 'rejecting utility' ? 3 : 1);
    assert.equal(await f.summaryOf(f.ownerA.database, 'p4'), null);
  });
}

test('listing tasks backfills each opened account database once, again after reopening it, and never on later lists', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.seedPinned(f.ownerA.database, 'b1');
  await f.seedPinned(f.ownerA.database, 'b2');
  await f.seedPinned(f.ownerB.database, 'b3');
  f.setAnswer(async (_prompt, opts) => (opts.sessionId === 'b2' ? { ok: false } : { ok: true, text: `摘要 ${opts.sessionId}` }));
  f.summary.setPinnedSectionCardMode(true);
  await waitFor(async () => f.dispatches.length === 2 && (await f.summaryOf(f.ownerA.database, 'b1')) === '摘要 b1');
  await f.summary.sessionsListed();
  await f.summary.sessionsListed();
  assert.deepEqual([...f.dispatches].sort(), ['b1', 'b2']);

  f.switchToOwnerB();
  await f.summary.sessionsListed();
  await f.summary.sessionsListed();
  assert.deepEqual(f.dispatches.slice(2), ['b3']);
  assert.equal(await f.summaryOf(f.ownerB.database, 'b3'), '摘要 b3');

  f.switchToOwnerA();
  await f.summary.sessionsListed();
  assert.deepEqual(f.dispatches.slice(3), ['b2']);
  assert.equal(await f.summaryOf(f.ownerA.database, 'b2'), null);
});

test('a backfill stops before the next task once the account changes', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  f.summary.setPinnedSectionCardMode(true);
  await f.summary.sessionsListed();
  await f.seedPinned(f.ownerB.database, 'r1');
  await f.seedPinned(f.ownerB.database, 'r2');
  await f.seedPinned(f.ownerA.database, 'r2');
  const pending = gate();
  f.setAnswer(async () => { await pending.promise; return { ok: true, text: '切换前的摘要' }; });
  f.switchToOwnerB();
  const run = f.summary.sessionsListed();
  await waitFor(() => f.dispatches.length === 1);
  f.switchToOwnerA();
  pending.release();
  await run;
  assert.deepEqual(f.dispatches, ['r1']);
  assert.equal(await f.summaryOf(f.ownerB.database, 'r1'), null);
  assert.equal(await f.summaryOf(f.ownerA.database, 'r2'), null);
});

test('a hold raised and released while a summary is in flight still drops the result', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  f.summary.setPinnedSectionCardMode(true);
  await f.summary.sessionsListed();
  await f.seedPinned(f.ownerA.database, 'h1');
  const pending = gate();
  f.setAnswer(async () => { await pending.promise; return { ok: true, text: '暂停前的摘要' }; });
  const run = f.summary.turnDone('h1');
  await waitFor(() => f.dispatches.length === 1);
  f.setHeld('profile-switch');
  f.releaseHold();
  pending.release();
  await run;
  assert.equal(await f.summaryOf(f.ownerA.database, 'h1'), null);
  assert.deepEqual(f.summaryEvents('h1'), []);
});

test('every turn end asks for a fresh summary, even right after the previous one', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  f.summary.setPinnedSectionCardMode(true);
  await f.summary.sessionsListed();
  await f.seedPinned(f.ownerA.database, 'd1');
  let round = 0;
  f.setAnswer(async () => ({ ok: true, text: `第 ${++round} 次摘要` }));
  await f.summary.turnDone('d1');
  await f.summary.turnDone('d1');
  assert.deepEqual(f.dispatches, ['d1', 'd1']);
  assert.equal(await f.summaryOf(f.ownerA.database, 'd1'), '第 2 次摘要');
});

test('after the Host restarts, the card mode the window chose is sent again and a turn end keeps the existing summary', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.seedPinned(f.ownerA.database, 'k1', { summary: '已有摘要' });
  f.setAnswer(async () => ({ ok: false }));
  let host = f.summary;
  const sent = [];
  const relay = createPinnedCardModeRelay({
    send: async enabled => {
      sent.push(enabled);
      const bindings = sessionTaskSummaryIpcBindings({ setPinnedSectionCardMode: value => host.setPinnedSectionCardMode(value) });
      bindings['local-db:sessions:set-pinned-card-summaries']([enabled]);
    },
  });
  await relay.replay();
  assert.deepEqual(sent, []);
  relay.remember(true);
  await relay.replay();
  await host.sessionsListed();

  host = f.startHost();
  await relay.replay();
  await host.sessionsListed();
  await host.turnDone('k1');

  assert.deepEqual(sent, [true, true]);
  assert.equal(await f.summaryOf(f.ownerA.database, 'k1'), '已有摘要');
});

const MINUTE = 60_000;

async function seedRecapTask(database, id, { minutesAgo = 30, rows, ...session } = {}) {
  const at = Date.now() - minutesAgo * MINUTE;
  await database.drizzle.insert(sessions).values({
    id, title: '整理示例手册', workingDir: '/tmp/example', agentKind: 'cc', model: 'claude-fable-5-2',
    status: 'active', createdAt: at - MINUTE, updatedAt: at, ...session,
  });
  await addRows(database, id, at, rows ?? [
    ['user', '把示例手册拆成三章'],
    ['tool_use', { name: 'Write', input: {} }],
    ['assistant', '三章已拆好，第三章的配图还没定，需要你选一种风格。'],
  ]);
}

async function addRows(database, id, at, rows) {
  await database.drizzle.insert(messages).values(rows.map(([role, content, extra], index) => ({
    id: `${id}-${at}-${index}`, clientId: `${id}-${at}-${index}`, sessionId: id, role,
    content: JSON.stringify(content), createdAt: at + index, ...extra,
  })));
}

const cached = (host, sessionId) => host.requestRecap({ sessionId, mode: 'cached' });
const generate = (host, sessionId) => host.requestRecap({ sessionId, mode: 'generate' });
const messageRows = database => database.drizzle.select().from(messages);

test('a quiet task with real progress gets one recap that survives a restart and never enters the conversation', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const db = f.ownerA.database;
  await seedRecapTask(db, 'r1');
  const before = await messageRows(db);
  let prompt = '';
  let options;
  f.setAnswer(async (text, opts) => { prompt = text; options = opts; return { ok: true, text: '手册已拆成三章，等你选配图风格。' }; });

  assert.deepEqual(await cached(f.summary, 'r1'), { recap: null });
  assert.deepEqual(f.dispatches, []);
  const [first, second] = await Promise.all([generate(f.summary, 'r1'), generate(f.summary, 'r1')]);
  assert.equal(first.recap.text, '手册已拆成三章，等你选配图风格。');
  assert.deepEqual(second, first);
  assert.match(prompt, /把示例手册拆成三章/);
  assert.match(prompt, /第三章的配图还没定/);
  assert.equal(options.source, 'task-summary');
  assert.equal(options.disableReasoning, true);

  const restarted = f.startHost();
  assert.deepEqual(await cached(restarted, 'r1'), first);
  assert.deepEqual(await generate(restarted, 'r1'), first);
  assert.deepEqual(f.dispatches, ['r1']);
  assert.deepEqual(await messageRows(db), before);
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.agentCalls, []);
});

test('no recap is requested for recent, running, trivial or non-ordinary tasks', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const db = f.ownerA.database;
  await seedRecapTask(db, 'recent', { minutesAgo: 4 });
  await seedRecapTask(db, 'just-ended', { lastTurnEndedAt: Date.now() - MINUTE });
  await seedRecapTask(db, 'running');
  f.busy.add('running');
  await seedRecapTask(db, 'one-question', { rows: [['user', '一加一等于几'], ['assistant', '等于二。']] });
  await seedRecapTask(db, 'archived', { status: 'archived' });
  await seedRecapTask(db, 'worker', { orcaRole: 'worker' });
  await seedRecapTask(db, 'remote', { agentDeviceId: 'device-example' });
  await seedRecapTask(db, 'side', { source: 'side-chat' });
  await seedRecapTask(db, 'empty', { rows: [['tool_use', { name: 'Read', input: {} }]] });
  for (const id of ['recent', 'just-ended', 'running', 'one-question', 'archived', 'worker', 'remote', 'side', 'empty', 'missing']) {
    assert.deepEqual(await generate(f.summary, id), { recap: null }, id);
  }
  assert.deepEqual(f.dispatches, []);
});

test('a pending question is recapped even while its turn is still open, and a second turn counts as progress', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const db = f.ownerA.database;
  let prompt = '';
  f.setAnswer(async text => { prompt = text; return { ok: true, text: '等你确认发布日期。' }; });
  await seedRecapTask(db, 'ask', { rows: [
    ['user', '安排示例发布'],
    ['assistant', '开始检查。'],
    ['tool_use', { name: 'AskUserQuestion', input: {} }],
    ['ask_user', { requestId: 'q', status: 'pending', questions: [{ question: '周三还是周五发布？' }] }],
  ] });
  f.busy.add('ask');
  assert.equal((await generate(f.summary, 'ask')).recap.text, '等你确认发布日期。');
  assert.match(prompt, /<waiting_for_user>周三还是周五发布？/);

  await seedRecapTask(db, 'talk', { rows: [
    ['user', '先列提纲'], ['assistant', '提纲如下。'], ['user', '再压缩一点'], ['assistant', '已压缩。'],
  ] });
  assert.ok((await generate(f.summary, 'talk')).recap);
});

test('a recap is replaced only after further real progress and stays closed once dismissed', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const db = f.ownerA.database;
  await seedRecapTask(db, 'p1', { minutesAgo: 60 });
  let round = 0;
  f.setAnswer(async () => ({ ok: true, text: `第 ${++round} 版回顾。` }));
  const first = await generate(f.summary, 'p1');
  await f.summary.requestRecap({ sessionId: 'p1', mode: 'dismiss', revision: 'other' });
  assert.deepEqual(await cached(f.summary, 'p1'), first);
  await f.summary.requestRecap({ sessionId: 'p1', mode: 'dismiss', revision: first.recap.revision });
  assert.deepEqual(await generate(f.startHost(), 'p1'), { recap: null });
  assert.equal(f.dispatches.length, 1);

  await addRows(db, 'p1', Date.now() - 40 * MINUTE, [['user', '谢谢'], ['assistant', '不客气。']]);
  assert.deepEqual(await generate(f.summary, 'p1'), { recap: null });
  assert.equal(f.dispatches.length, 1);
  await addRows(db, 'p1', Date.now() - 20 * MINUTE, [['user', '补上配图'], ['tool_use', { name: 'Write', input: {} }], ['assistant', '已补。']]);
  assert.equal((await generate(f.summary, 'p1')).recap.text, '第 2 版回顾。');
});

test('failed output backs off, and an empty verdict is remembered without showing anything', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await seedRecapTask(f.ownerA.database, 'fail');
  f.setAnswer(async () => ({ ok: false }));
  await generate(f.summary, 'fail');
  await generate(f.summary, 'fail');
  assert.equal(f.dispatches.length, 1);
  t.mock.timers.tick(10 * MINUTE);
  f.setAnswer(async () => ({ ok: true, text: 'NONE' }));
  assert.deepEqual(await generate(f.summary, 'fail'), { recap: null });
  assert.deepEqual(await generate(f.startHost(), 'fail'), { recap: null });
  assert.equal(f.dispatches.length, 2);
});

test('a recap is discarded when the account or the conversation changes while it is being written', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await seedRecapTask(f.ownerA.database, 'c1');
  await seedRecapTask(f.ownerA.database, 'c2');
  await seedRecapTask(f.ownerB.database, 'c1');
  f.setAnswer(async () => {
    await addRows(f.ownerA.database, 'c2', Date.now(), [['user', '再加一章']]);
    return { ok: true, text: '过期回顾。' };
  });
  assert.deepEqual(await generate(f.summary, 'c2'), { recap: null });
  f.setAnswer(async () => { f.switchToOwnerB(); return { ok: true, text: '另一个账号的回顾。' }; });
  assert.deepEqual(await generate(f.summary, 'c1'), { recap: null });
  assert.deepEqual(await cached(f.summary, 'c1'), { recap: null });
  f.switchToOwnerA();
  assert.deepEqual(await cached(f.summary, 'c1'), { recap: null });
});

test('recap text of deleted or cleared tasks is removed from disk on the next opened task', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const db = f.ownerA.database;
  for (const id of ['gone', 'cleared', 'kept']) await seedRecapTask(db, id);
  f.setAnswer(async (_prompt, opts) => ({ ok: true, text: `回顾 ${opts.sessionId}。` }));
  for (const id of ['gone', 'cleared', 'kept']) await generate(f.summary, id);
  await db.drizzle.delete(messages).where(eq(messages.sessionId, 'gone'));
  await db.drizzle.delete(sessions).where(eq(sessions.id, 'gone'));
  await db.drizzle.update(sessions).set({ clearedAt: Date.now() }).where(eq(sessions.id, 'cleared'));
  await generate(f.summary, 'kept');
  const saved = JSON.parse(readFileSync(ownerScopedUserDataPath('session-recaps.json'), 'utf8'));
  assert.deepEqual(Object.keys(saved.recaps), ['kept']);
});

function buildLongTurns(openingRow, extraTurns = 5) {
  const completed = { agentMeta: JSON.stringify({ turnCompleted: true }) };
  const rows = [openingRow, ['assistant', '已收到最初要求。', completed]];
  for (let turn = 1; turn <= extraTurns; turn += 1) {
    rows.push(['user', `第 ${turn} 轮跟进`]);
    rows.push(['assistant', `第 ${turn} 轮已完成。`, completed]);
  }
  return rows;
}

test('recap includes the initial user request for long tasks without repeating it on short tasks', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const db = f.ownerA.database;
  const prompts = new Map();
  f.setAnswer(async (text, opts) => {
    prompts.set(opts.sessionId, text);
    return { ok: true, text: '搭建导出流水线，已完成第 5 轮验证。' };
  });

  await seedRecapTask(db, 'short');
  await seedRecapTask(db, 'long', {
    rows: buildLongTurns(['user', { text: '搭建自动化导出流水线' }]),
  });

  assert.ok((await generate(f.summary, 'short')).recap);
  assert.ok((await generate(f.summary, 'long')).recap);
  assert.ok((await generate(f.summary, 'long')).recap);

  assert.doesNotMatch(prompts.get('short'), /<initial_request>/);
  assert.match(prompts.get('long'), /<initial_request>搭建自动化导出流水线<\/initial_request>/);
  assert.doesNotMatch(prompts.get('long'), /<user>搭建自动化导出流水线<\/user>/);
  assert.match(prompts.get('long'), /<user>第 5 轮跟进<\/user>/);
  assert.deepEqual(f.dispatches, ['short', 'long']);
});

test('recap uses the first user message after clearedAt for cleared long tasks', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const db = f.ownerA.database;
  const clearTime = Date.now() - 40 * MINUTE;
  let prompt = '';
  f.setAnswer(async text => {
    prompt = text;
    return { ok: true, text: '整理清空后的新目标，已完成第五轮。' };
  });

  await seedRecapTask(db, 'cleared-long', {
    minutesAgo: 30,
    clearedAt: clearTime,
    rows: buildLongTurns(['user', { text: '清空后的新目标' }]),
  });
  await addRows(db, 'cleared-long', clearTime - 10 * MINUTE, [
    ['user', { text: '清空前的旧目标' }],
    ['assistant', '旧目标的回复。'],
  ]);

  assert.ok((await generate(f.summary, 'cleared-long')).recap);
  assert.match(prompt, /<initial_request>清空后的新目标<\/initial_request>/);
  assert.doesNotMatch(prompt, /清空前的旧目标/);
  assert.deepEqual(f.dispatches, ['cleared-long']);
});

test('recap skips rewound, system-triggered and attachment-only openings and uses hook userText', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const db = f.ownerA.database;
  const prompts = new Map();
  f.setAnswer(async (text, opts) => {
    prompts.set(opts.sessionId, text);
    return { ok: true, text: '重写导出并发控制，已完成第五轮。' };
  });

  await seedRecapTask(db, 'filtered', {
    rows: [
      ['user', { text: '已回退的最初需求' }, { rewindAt: Date.now() - 25 * MINUTE }],
      ['user', { text: '继续' }, { agentMeta: JSON.stringify({ autoResume: true }) }],
      ['user', { text: '[UI_ACTION_TRIGGER] 自动巡检' }],
      ['user', { text: '', images: ['screenshot.png'] }],
      ...buildLongTurns([
        'user',
        { text: '<group_chat_context>很长的群聊历史背景</group_chat_context>重写导出工具的并发控制' },
        { agentMeta: JSON.stringify({ hookSource: { im: 'telegram', userText: '重写导出工具的并发控制' } }) },
      ]),
    ],
  });

  await seedRecapTask(db, 'no-opening', {
    rows: [
      ['user', { text: '继续' }, { agentMeta: JSON.stringify({ autoResume: true }) }],
      ['user', { text: '[UI_ACTION_TRIGGER] 自动检查' }],
      ['user', { text: '', images: ['only-attachment.png'] }],
      ['tool_use', { name: 'Read', input: {} }],
      ['assistant', '已检查图片里的配置，下一步确认是否覆盖旧文件。'],
    ],
  });

  assert.ok((await generate(f.summary, 'filtered')).recap);
  assert.ok((await generate(f.summary, 'no-opening')).recap);

  const filteredPrompt = prompts.get('filtered');
  assert.match(filteredPrompt, /<initial_request>重写导出工具的并发控制<\/initial_request>/);
  assert.doesNotMatch(filteredPrompt, /已回退的最初需求/);
  assert.doesNotMatch(filteredPrompt, /UI_ACTION_TRIGGER/);
  assert.doesNotMatch(filteredPrompt, /group_chat_context/);
  assert.doesNotMatch(prompts.get('no-opening'), /<initial_request>/);
  assert.deepEqual(f.dispatches, ['filtered', 'no-opening']);
});
