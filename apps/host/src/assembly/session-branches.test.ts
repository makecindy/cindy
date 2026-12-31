import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { eq, sql } from 'drizzle-orm';
import { CodexResumePreparationBlockedError } from '@cindy/maker-core';
import { CODEX_RESUME_NOT_READY_WIRE_MESSAGE } from '@cindy/maker-shared/agent-input-projection';
import { commitVolatileAppSession, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { createDbTransportError, DB_TRANSPORT_OUTCOME_UNKNOWN } from '../../../desktop/src/main/localDb/client/DbTransport.js';
import { messages, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { body, fixture } from '../test-support/session-mutations-fixture.js';

const fork = 'maker:fork';
const side = 'maker:side-chat:v1';
const strip = 'maker:fork-strip-encrypted';

function request(action: 'create' | 'status' = 'create', requestId = randomUUID()) {
  return { version: 1, action, requestId, sourceSessionId: 'source', messageClientId: 'source-reply' };
}

function claims(profile: string) {
  const file = path.join(profile, 'history-write-isolation.db');
  if (!existsSync(file)) return 0;
  const db = new Database(file, { readonly: true });
  try { return db.prepare('SELECT count(*) FROM history_write').pluck().get() as number; } finally { db.close(); }
}

function slowFs(t: TestContext) {
  if (process.env.CINDY_TEST_SLOW_FS !== '1') return;
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] };
  assert.ok(trace.first.some(ms => ms > 0));
  t.diagnostic('positive fs delay ms=' + Math.max(...trace.first) + ' draws=' + trace.first.length + ' seed=' + trace.seed);
}

function receipts() {
  const directory = path.join(ownerScopedUserDataPath(), 'fork-requests');
  return existsSync(directory) ? readdirSync(directory).filter(name => name.endsWith('.json')) : [];
}

test('a native window forks, opens a side chat and reads receipts through the Host history writer', async t => {
  const f = await fixture(t);
  const a = await f.window(), b = await f.window();
  const workingDir = await f.seed();
  assert.equal((await a.post(fork, { args: [request()] })).status, 403);
  assert.equal((await b.post(fork, { args: [request()], documentTicket: a.ticket })).status, 403);
  assert.equal((await a.call([{ ...request(), extra: true }], fork)).status, 400);
  assert.equal((await a.call([{ action: 'capabilities' }, 'x'], fork)).status, 400);
  assert.equal((await a.call([{ parentSessionId: 'source', childId: 'not-a-uuid' }], side)).status, 400);
  assert.equal(f.forks.calls, 0);
  assert.deepEqual((await body(await a.call([{ action: 'capabilities' }], fork))).result,
    { forkRequestVersion: 1, historyHandoff: false });
  const handoff = await body(await a.call([{ ...request(), target: { agentKind: 'codex', model: 'm', providerId: null, agentDeviceId: null } }], fork));
  assert.equal(handoff.error?.code, 'UNSUPPORTED_CAPABILITY');
  assert.equal(f.forks.calls, 0);

  const first = request();
  const done = await body(await a.call([first], fork));
  assert.equal(done.status, 200, JSON.stringify(done));
  const receipt = done.result as { state: string; outcome: string; session: { id: string; parentSessionId: string } };
  assert.equal(receipt.state, 'complete');
  assert.equal(receipt.session.parentSessionId, 'source');
  assert.equal(f.forks.calls, 1);
  assert.deepEqual(f.created, [receipt.session.id]);
  assert.equal(receipts().length, 1);
  assert.equal(claims(f.profile), 0);
  const status = await body(await a.call([{ ...first, action: 'status' }], fork));
  assert.equal((status.result as { session: { id: string } }).session.id, receipt.session.id);
  assert.equal(f.forks.calls, 1);
  assert.equal((await body(await a.call([first], fork))).status, 200);
  assert.equal(f.forks.calls, 1);

  const legacy = await body(await a.call(['source', 'source-reply'], fork));
  assert.equal(legacy.status, 200, JSON.stringify(legacy));
  assert.equal((legacy.result as { parentSessionId: string }).parentSessionId, 'source');
  assert.equal(f.forks.calls, 2);

  const chat = await body(await a.call(['source'], side));
  assert.equal(chat.status, 200, JSON.stringify(chat));
  const child = randomUUID();
  const named = await body(await a.call([{ parentSessionId: 'source', childId: child }], side));
  assert.equal((named.result as { id: string }).id, child);
  assert.equal((await body(await a.call([{ parentSessionId: 'source', childId: child }], side))).status, 200);

  const children = f.children();
  assert.equal(children.length, 4);
  assert.ok(children.every(row => row.workingDir === workingDir && row.projectDir === null));
  assert.equal(f.created.length, 6);
  assert.equal(new Set(f.created).size, 4);
  const stripped = await body(await a.call(['source'], strip));
  assert.equal(stripped.error?.code, 'INVALID_PARAMS');
  assert.equal(f.children().length, 4);
  assert.equal(claims(f.profile), 0);
});

for (const [where, placement] of [['another device', { agentDeviceId: 'peer-device' }], ['an SSH host', { remoteHostId: 'ssh-peer' }]] as const) {
  test('a task running on ' + where + ' is refused before any receipt, claim or native fork', async t => {
    const f = await fixture(t);
    const a = await f.window();
    await f.seed();
    f.client.drizzle.update(sessions).set(placement).where(eq(sessions.id, 'source')).run();
    for (const [channel, args] of [[fork, [request()]], [fork, ['source', 'source-reply']], [side, ['source']], [strip, ['source']]] as const) {
      const refused = await body(await a.call([...args], channel));
      assert.equal(refused.error?.code, 'UNSUPPORTED_CAPABILITY', channel);
    }
    assert.deepEqual([f.forks.calls, f.children().length, receipts().length, claims(f.profile), f.created.length], [0, 0, 0, 0, 0]);
  });

  test('a fork completed here still reads back and replays by request after its source moves to ' + where, async t => {
    const f = await fixture(t);
    const a = await f.window();
    await f.seed();
    const first = request();
    const done = await body(await a.call([first], fork));
    assert.equal(state(done), 'complete', JSON.stringify(done));
    const child = (done.result as { session: { id: string } }).session.id;
    f.client.drizzle.update(sessions).set(placement).where(eq(sessions.id, 'source')).run();
    const status = await body(await a.call([{ ...first, action: 'status' }], fork));
    const replay = await body(await a.call([first], fork));
    for (const reply of [status, replay]) {
      assert.equal(reply.status, 200, JSON.stringify(reply));
      assert.deepEqual([state(reply), (reply.result as { session?: { id: string } }).session?.id], ['complete', child]);
    }
    assert.equal(state(await body(await a.call([request('status')], fork))), 'not-sent');
    const fresh = await body(await a.call([request()], fork));
    assert.equal(fresh.error?.code, 'UNSUPPORTED_CAPABILITY', JSON.stringify(fresh));
    assert.deepEqual([f.forks.calls, f.children().map(row => row.id), receipts().length, claims(f.profile)], [1, [child], 1, 0]);
  });
}

for (const reason of ['held', 'hold', 'window', 'lease', 'account'] as const) {
  test('a fork is not committed or announced when the ' + reason + ' authority changes before its write', async t => {
    const f = await fixture(t);
    const a = await f.window();
    await f.seed();
    const first = request();
    f.forks.before = async () => {
      if (reason === 'hold') f.queue.holdForDesktop('held');
      if (reason === 'window') assert.equal((await a.retire()).status, 200);
      if (reason === 'lease') f.state.leaseCurrent = false;
      if (reason === 'account') commitVolatileAppSession('cloud', 'successor', true);
    };
    if (reason === 'held') f.queue.holdForDesktop('held');
    const refused = await body(await a.call([first], fork));
    assert.notEqual(refused.status, 200, JSON.stringify(refused));
    assert.ok(refused.error?.code, JSON.stringify(refused));
    assert.equal(f.forks.calls, reason === 'held' ? 0 : 1);
    assert.deepEqual([f.children().length, f.created.length], [0, 0]);
    const chat = await body(await a.call(['source'], side));
    assert.notEqual(chat.status, 200);
    if (reason === 'account') commitVolatileAppSession('cloud', 'fixture', true);
    f.forks.before = undefined;
    if (reason === 'lease') f.state.leaseCurrent = true;
    const again = await body(await a.call([first], fork));
    assert.notEqual(again.status, 200);
    assert.deepEqual([f.children().length, f.created.length], [0, 0]);
  });
}

for (const change of ['account', 'hold'] as const) {
  test('a committed fork ' + (change === 'account' ? 'is withheld after an account change' : 'is still delivered after a later hold'), async t => {
    const f = await fixture(t);
    const a = await f.window();
    await f.seed();
    const announce = f.created.push.bind(f.created);
    f.created.push = (...ids: string[]) => {
      if (change === 'account') commitVolatileAppSession('cloud', 'successor', true);
      else f.queue.holdForDesktop('held');
      return announce(...ids);
    };
    const reply = await body(await a.call([request()], fork));
    f.created.push = announce;
    if (change === 'account') commitVolatileAppSession('cloud', 'fixture', true);
    const [child] = f.children();
    assert.equal(f.children().length, 1);
    const [file] = receipts();
    const record = JSON.parse(readFileSync(path.join(ownerScopedUserDataPath(), 'fork-requests', file!), 'utf8')) as { phase: string; childId: string };
    assert.deepEqual([record.phase, record.childId], ['complete', child!.id]);
    assert.equal(f.forks.calls, 1);
    if (change === 'account') {
      assert.notEqual(reply.status, 200, JSON.stringify(reply));
      assert.equal(reply.error?.code, 'owner_scope_changed');
    } else {
      assert.equal(reply.status, 200, JSON.stringify(reply));
      assert.equal((reply.result as { session: { id: string } }).session.id, child!.id);
    }
    slowFs(t);
  });
}

test('a fork whose reply was lost is recovered from a reloaded window without a second native fork', async t => {
  const f = await fixture(t);
  const a = await f.window();
  await f.seed();
  const first = request();
  const pending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.forks.before = async () => { pending.resolve(); await release.promise; };
  const original = a.call([first], fork);
  await pending.promise;
  const reloaded = await f.window();
  const inFlight = reloaded.call([{ ...first, action: 'status' }], fork);
  const concurrent = reloaded.call([first], fork);
  release.resolve();
  const committed = await body(await original);
  assert.equal(committed.status, 200, JSON.stringify(committed));
  const child = (committed.result as { session: { id: string } }).session.id;
  for (const reply of [await body(await inFlight), await body(await concurrent)]) {
    assert.equal(reply.status, 200, JSON.stringify(reply));
    const receipt = reply.result as { state: string; session?: { id: string } };
    assert.ok(receipt.state === 'pending' || receipt.session?.id === child, JSON.stringify(reply));
  }
  assert.equal((await a.retire()).status, 200);
  assert.notEqual((await a.call([{ ...first, action: 'status' }], fork)).status, 200);

  const next = await f.window();
  const status = await body(await next.call([{ ...first, action: 'status' }], fork));
  assert.equal(status.status, 200, JSON.stringify(status));
  assert.equal((status.result as { state: string; session: { id: string } }).state, 'complete');
  assert.equal((status.result as { session: { id: string } }).session.id, child);
  const retried = await body(await next.call([first], fork));
  assert.equal((retried.result as { session: { id: string } }).session.id, child);
  const changed = await body(await next.call([{ ...first, messageClientId: 'source-q' }], fork));
  assert.equal(changed.error?.code, 'INVALID_PARAMS', JSON.stringify(changed));
  const changedStatus = await body(await next.call([{ ...first, action: 'status', messageClientId: 'source-q' }], fork));
  assert.equal(changedStatus.error?.code, 'INVALID_PARAMS', JSON.stringify(changedStatus));
  assert.deepEqual([f.forks.calls, f.children().length, receipts().length], [1, 1, 1]);

  commitVolatileAppSession('cloud', 'successor', true);
  try {
    const other = await f.window();
    const foreign = await body(await other.call([{ ...first, action: 'status' }], fork));
    assert.notEqual((foreign.result as { state?: string } | undefined)?.state, 'complete', JSON.stringify(foreign));
    assert.equal(JSON.stringify(foreign).includes(child), false);
  } finally {
    commitVolatileAppSession('cloud', 'fixture', true);
  }
  assert.equal(f.forks.calls, 1);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;

function hold(f: Fixture) {
  f.queue.holdForDesktop('held');
  f.holds.notify();
}

function state(reply: Awaited<ReturnType<typeof body>>) {
  return (reply.result as { state?: string } | undefined)?.state;
}

for (const next of ['source', 'sibling'] as const) {
  test('a native fork that loses its task row to a hold leaves the ' + next + ' task forkable after release', async t => {
    const f = await fixture(t);
    const a = await f.window();
    await f.seed();
    if (next === 'sibling') await f.seed('sibling', 'pi', 'source');
    const idle = f.holdListeners();
    f.forks.before = () => hold(f);
    const lost = request();
    const refused = await body(await a.call([lost], fork));
    f.forks.before = undefined;
    assert.notEqual(refused.status, 200, JSON.stringify(refused));
    assert.deepEqual([f.forks.calls, f.children().length, claims(f.profile), f.holdListeners()], [1, 0, 1, idle]);
    assert.equal(await f.queue.releaseDesktopHold(), true);
    const retry = next === 'source' ? request() : { ...request(), sourceSessionId: 'sibling', messageClientId: 'sibling-reply' };
    const done = await body(await a.call([retry], fork));
    assert.equal(done.status, 200, JSON.stringify(done));
    assert.equal(state(done), 'complete');
    const [child] = f.children();
    assert.deepEqual([child?.parent, f.forks.calls, f.children().length, claims(f.profile), f.holdListeners()], [next, 2, 1, 0, idle + 1]);
    assert.equal(state(await body(await a.call([{ ...lost, action: 'status' }], fork))), 'unknown');
    assert.equal(f.forks.calls, 2);
    slowFs(t);
  });
}

test('a fork committed just before a hold releases its directory claim after release', async t => {
  const f = await fixture(t);
  const a = await f.window();
  await f.seed();
  const tx = f.client.tx.bind(f.client);
  t.mock.method(f.client, 'tx', async (...args: Parameters<typeof tx>) => {
    const result = await tx(...args);
    if (args[0] === 'fork.session') hold(f);
    return result;
  });
  await a.call([request()], fork);
  t.mock.restoreAll();
  assert.deepEqual([f.forks.calls, f.children().length, claims(f.profile)], [1, 1, 1]);
  assert.equal(await f.queue.releaseDesktopHold(), true);
  const done = await body(await a.call([request()], fork));
  assert.equal(done.status, 200, JSON.stringify(done));
  assert.deepEqual([f.forks.calls, f.children().length, claims(f.profile)], [2, 2, 0]);
  slowFs(t);
});

function loseForkCommit(t: TestContext, f: Fixture) {
  const tx = f.client.tx.bind(f.client);
  const lost: Parameters<typeof tx>[] = [];
  t.mock.method(f.client, 'tx', async (...args: Parameters<typeof tx>) => {
    if (args[0] !== 'fork.session' || lost.length) return tx(...args);
    lost.push(args);
    throw createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'fork commit reply lost');
  });
  return { land: () => tx(lost[0][0], lost[0][1]) };
}

test('a fork whose task row commit is unconfirmed keeps its directory claim and refuses the next fork into it', async t => {
  const f = await fixture(t);
  const a = await f.window();
  await f.seed();
  await f.seed('sibling', 'pi', 'source');
  loseForkCommit(t, f);
  const first = request();
  const unknown = await body(await a.call([first], fork));
  assert.equal(unknown.error?.code, 'RESULT_UNKNOWN', JSON.stringify(unknown));
  assert.deepEqual([f.forks.calls, f.children().length, claims(f.profile)], [1, 0, 1]);
  for (const next of [request(), { ...request(), sourceSessionId: 'sibling', messageClientId: 'sibling-reply' }]) {
    const refused = await body(await a.call([next], fork));
    assert.notEqual(refused.status, 200, JSON.stringify(refused));
    assert.deepEqual([f.children().length, claims(f.profile)], [0, 1]);
  }
  assert.equal(state(await body(await a.call([{ ...first, action: 'status' }], fork))), 'unknown');
  slowFs(t);
});

test('an unconfirmed fork commit that later lands releases its directory claim on the next fork', async t => {
  const f = await fixture(t);
  const a = await f.window();
  await f.seed();
  const commit = loseForkCommit(t, f);
  const unknown = await body(await a.call([request()], fork));
  assert.equal(unknown.error?.code, 'RESULT_UNKNOWN', JSON.stringify(unknown));
  assert.deepEqual([f.forks.calls, f.children().length, claims(f.profile)], [1, 0, 1]);
  await commit.land();
  t.mock.restoreAll();
  assert.equal(f.children().length, 1);
  const done = await body(await a.call([request()], fork));
  assert.equal(done.status, 200, JSON.stringify(done));
  assert.deepEqual([f.forks.calls, f.children().length, claims(f.profile)], [2, 2, 0]);
  slowFs(t);
});

test('a fork still in its native write across a hold and release neither fails nor outlives the next writer', async t => {
  const f = await fixture(t);
  const a = await f.window();
  await f.seed();
  const native = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  f.forks.before = async () => { native.resolve(); await finish.promise; };
  const first = request();
  const old = a.call([first], fork).then(body);
  await native.promise;
  hold(f);
  assert.equal(await f.queue.releaseDesktopHold(), true);
  f.forks.before = undefined;
  const opening = Promise.withResolvers<void>();
  const current = f.control.current.bind(f.control);
  f.control.current = () => { opening.resolve(); return current(); };
  const next = a.call([request()], fork).then(body);
  await opening.promise;
  f.control.current = current;
  finish.resolve();
  const [late, done] = await Promise.all([old, next]);
  assert.notEqual(late.status, 200, JSON.stringify(late));
  assert.equal(done.status, 200, JSON.stringify(done));
  const session = (done.result as { session: { id: string } }).session;
  assert.deepEqual(f.children().map(row => row.id), [session.id]);
  assert.deepEqual([f.forks.calls, claims(f.profile)], [2, 0]);
  assert.equal(state(await body(await a.call([{ ...first, action: 'status' }], fork))), 'unknown');
  assert.deepEqual(f.children().map(row => row.id), [session.id]);
  slowFs(t);
});

test('Host opens an ACP side chat after deleting a reply', async t => {
  const f = await fixture(t);
  const a = await f.window();
  const parent = 'acp-deleted';
  await f.seed(parent, 'acp');
  await f.client.drizzle.update(sessions).set({ providerId: 'acp-plugin:dsh-acp:dsh' }).where(eq(sessions.id, parent));
  await f.client.drizzle.insert(messages).values([
    { id: 'u2', clientId: 'u2', sessionId: parent, role: 'user', content: '"next question"', createdAt: 3 },
    { id: 'a2', clientId: 'a2', sessionId: parent, role: 'assistant', content: '"deleted reply"', createdAt: 4 },
  ]);
  await f.client.tx('message.delete', {
    sessionId: parent, clientIds: ['a2'], updatedAt: 5, contextMarker: {
      id: 'deletion', clientId: 'context-rebuild:deletion', createdAt: 5,
      content: JSON.stringify({ handoff: 'parent history', consumed: false, reason: 'message-deletion' }),
    },
  });

  const opened = await body(await a.call([parent], side));
  assert.equal(opened.status, 200, JSON.stringify(opened));
  const child = opened.result as { id: string; parentSessionId: string; sdkSessionId: string | null };
  assert.equal(child.parentSessionId, parent);
  assert.equal(child.sdkSessionId, null);
  const rows = await f.client.drizzle.select().from(messages).where(eq(messages.sessionId, child.id))
    .orderBy(messages.createdAt, sql`rowid`);
  assert.deepEqual(rows.map(row => row.role), ['user', 'assistant', 'context_rebuild', 'assistant']);
  assert.deepEqual(rows.slice(0, 2).map(row => JSON.parse(row.content)), ['question', 'answer']);
  assert.equal(JSON.parse(rows[2].content).reason, 'native-session-recovery');
  assert.equal(JSON.parse(rows[3].agentMeta!).contextRebuild.reason, 'native-session-recovery');
  assert.equal(f.forks.calls, 0);
});

test('Host side-chat preserves actionable history errors and opens ACP side chats after message-rewind', async t => {
  const f = await fixture(t);
  const a = await f.window();
  await f.seed('acp-rewound', 'acp', 'acp-rewound');
  await f.client.drizzle.update(sessions).set({
    providerId: 'acp-plugin:dsh-acp:dsh',
    sdkSessionId: null,
    lastTurnEndedAt: 4,
    activeTurnStartedAt: 5,
  }).where(eq(sessions.id, 'acp-rewound')).run();
  await f.client.drizzle.insert(messages).values([
    { id: 'acp-rewound-u2', clientId: 'acp-rewound-u2', sessionId: 'acp-rewound', role: 'user', content: '"rewound"', createdAt: 3, rewindAt: 4 },
    {
      id: 'acp-rewound-mk',
      clientId: 'acp-rewound-mk',
      sessionId: 'acp-rewound',
      role: 'context_rebuild',
      content: JSON.stringify({ handoff: 'kept', consumed: false, reason: 'message-rewind', sourceAgentKind: 'acp' }),
      createdAt: 4,
      rewindAt: 4,
    },
    { id: 'acp-rewound-u2-edit', clientId: 'acp-rewound-u2-edit', sessionId: 'acp-rewound', role: 'user', content: '"edited"', createdAt: 5 },
  ]).run();

  const opened = await body(await a.call(['acp-rewound'], side));
  assert.equal(opened.status, 200, JSON.stringify(opened));
  const createdChild = opened.result as { id: string; agentKind: string; sdkSessionId: string | null };
  assert.equal(createdChild.agentKind, 'acp');
  assert.equal(createdChild.sdkSessionId, null);

  await f.seed('legacy-broken', 'pi', 'legacy-broken');
  await f.client.drizzle.insert(messages).values({
    id: 'legacy-broken-mk',
    clientId: 'legacy-broken-mk',
    sessionId: 'legacy-broken',
    role: 'context_rebuild',
    content: '{}',
    createdAt: 10,
    rewindAt: 10,
  }).run();
  const unsupported = await body(await a.call(['legacy-broken'], side));
  assert.equal(unsupported.error?.code, 'FORK_UNSUPPORTED_HISTORY', JSON.stringify(unsupported));

  await f.seed('codex-src', 'codex', 'codex-src');
  f.forks.before = () => { throw new Error('rollout missing at /private/secret/rollout.jsonl'); };
  const unavailable = await body(await a.call(['codex-src'], side));
  assert.equal(unavailable.error?.code, 'CODEX_FORK_STATE_UNAVAILABLE', JSON.stringify(unavailable));
  assert.equal(JSON.stringify(unavailable).includes('/private/secret'), false, JSON.stringify(unavailable));

  f.forks.before = () => { throw new CodexResumePreparationBlockedError('not ready'); };
  const notReady = await body(await a.call(['codex-src'], side));
  assert.equal(notReady.error?.code, 'CODEX_FORK_STATE_UNAVAILABLE', JSON.stringify(notReady));
  assert.equal(JSON.stringify(notReady).includes(CODEX_RESUME_NOT_READY_WIRE_MESSAGE), true, JSON.stringify(notReady));
});
