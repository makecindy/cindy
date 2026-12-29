import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import type { GoalState, GoalUpdatePatch, GoalTurnEventObserver, GoalTurnReservation, SessionLike } from '../../../desktop/src/main/goal-host/types.ts';
import { type GoalEditTransaction, commitGoalEdit, createGoalEditBoundary } from '../../../desktop/src/main/goal-host/goalEditCore.ts';
import { GoalController } from '../../../desktop/src/main/goal-host/controller.ts';
import { GoalStorage } from '../../../desktop/src/main/goal-host/storage.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { messages, sessionGoals, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';

async function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'cindy-goal-edit-'));
  configureUserDataDir(root);
  configureAppDataDir(path.join(root, 'app'));
  const layout = hostRuntimeLayout();
  const { db, drizzle } = await openOwnerDatabase({
    userDataDir: root, ownerId: 'owner', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  t.after(() => { db.close(); rmSync(root, { force: true, recursive: true }); });
  const id = 'task';
  drizzle.insert(sessions).values({
    id, status: 'active', title: id, workingDir: root, agentKind: 'cc', model: 'fixture',
    workspaceKind: 'project', createdAt: 1, updatedAt: 1,
  }).run();
  const storage = new GoalStorage(() => drizzle);
  const maker = createFakeMaker();
  const fakeSession = await maker.createSession({ id, agentKind: 'claude-code', workingDir: root });
  const session = fakeSession as typeof fakeSession & SessionLike;
  let reservation: GoalTurnReservation | undefined;
  let original: GoalTurnReservation;
  let goal: object;
  let observe: GoalTurnEventObserver | undefined;
  let finishing: Promise<void>;
  let retired = 0;
  let held = false;
  const boundary = createGoalEditBoundary(
    () => controller['turns'].get(id) === goal,
    () => controller['turns'].get(id)?.reservation === original,
    () => { retired++; observe = undefined; },
  );
  const defaults = { maxTurns: 10, budgetTokens: null, noProgressLimit: null };
  const controller = new GoalController({
    storage, getSession: () => session, ensureSession: async () => session,
    isSessionInTurn: () => session.running, getDefaults: () => defaults,
    emitStatus() {}, stopActiveGoalTurn() {}, logger: { info() {}, warn() {}, error() {} },
    continuationDebounceMs: 0,
    withGoalTurn: (_id, signal, dispatch) => dispatch(session, signal, () => {}, () => {},
      (generation, listener) => {
        reservation = { session, generation, settled: Promise.resolve() };
        observe = listener;
        return reservation;
      }),
    afterTurnPersistence(turn, finish) {
      assert.equal(turn, original);
      finishing = boundary.done(finish);
    },
  });
  t.after(() => controller.dispose());
  await controller.startGoal({ sessionId: id, objective: 'old objective', agentKind: 'claude-code' },
    new AbortController().signal);
  assert.ok(reservation);
  original = reservation;
  const current = controller['turns'].get(id);
  assert.ok(current);
  goal = current;
  assert.equal(current.reservation, original);
  await storage.update(id, { turnsUsed: 3, tokensUsed: 11 });
  const read = (): GoalState => {
    const row = drizzle.select().from(sessionGoals).where(eq(sessionGoals.sessionId, id)).get();
    assert.ok(row);
    return row;
  };
  const tx: GoalEditTransaction = {
    read,
    write(state) { drizzle.update(sessionGoals).set(state).where(eq(sessionGoals.sessionId, id)).run(); },
    insertUpdatedObjective(sessionId, clientId, content, createdAt) {
      drizzle.insert(messages).values({
        id: clientId, sessionId, clientId, content, role: 'user', createdAt,
        agentMeta: JSON.stringify({ goalObjective: { updated: true } }),
      }).run();
    },
    assertWritable() { if (held) throw new Error('held'); },
  };
  const edit = (patch: GoalUpdatePatch, expected = read()) => commitGoalEdit({
    expected, normalized: patch, clientId: 'edit-message', at: 30,
  }, work => db.transaction(() => work(tx))());
  const firstObserver = observe!;
  function done() {
    session.running = false;
    firstObserver({
      type: 'done', data: { usage: { promptTokens: 5, completionTokens: 2 } },
      sessionInstanceId: session.instanceId, sessionTurnGeneration: original.generation,
      turnOrigin: { kind: 'goal', goalSessionId: id }, turnScope: 'turn',
    });
    return finishing;
  }
  return {
    db, edit, read, storage, boundary, done, maker, session, controller,
    history: () => drizzle.select().from(messages).all(),
    retirementCount: () => retired,
    hold: (value: boolean) => { held = value; },
  };
}

const lower = { objective: 'new objective', maxTurns: 2 };

for (const during of [false, true]) {
  test('failed goal edit preserves the original done ' + (during ? 'during commit' : 'after rollback'),
    { timeout: 10_000 }, async t => {
      const f = await fixture(t);
      f.db.exec("CREATE TRIGGER deny_history BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'history refused'); END");
      const entered = Promise.withResolvers<void>();
      const proceed = Promise.withResolvers<void>();
      const edit = f.boundary.edit(async () => {
        entered.resolve();
        await proceed.promise;
        return f.edit(lower);
      });
      await entered.promise;
      const sent = Promise.withResolvers<void>();
      f.maker.onSent(() => sent.resolve());
      if (during) f.done();
      proceed.resolve();
      await assert.rejects(edit, /history refused/);
      assert.equal(f.retirementCount(), 0);
      assert.equal(f.controller.managesGoal('task'), true);
      assert.equal(f.read().objective, 'old objective');
      assert.equal(f.read().maxTurns, 10);
      assert.equal(f.read().status, 'active');
      assert.equal(f.history().length, 0);
      await f.done();
      assert.equal(f.read().turnsUsed, 4);
      // real-wait: Keep the process alive for the controller’s unref’ed continuation timer; only a vendor send resolves the gate.
      const timeout = setTimeout(() => sent.reject(new Error('original goal did not continue')), 2000);
      try { await sent.promise; } finally { clearTimeout(timeout); }
      await f.done();
      assert.equal(f.session.sent.length, 2);
      assert.match(f.session.sent[1], /old objective/);
      assert.equal(f.read().turnsUsed, 4);
      assert.equal(f.read().tokensUsed, 18);
    });
}

test('committed lower limit retires the old turn and records the changed objective once', async t => {
  const f = await fixture(t);
  const result = await f.boundary.edit(async () => f.edit(lower));
  assert.equal(result.state.status, 'budgetLimited');
  assert.equal(f.read().objective, lower.objective);
  assert.equal(f.read().maxTurns, 2);
  assert.equal(f.history()[0].clientId, 'edit-message');
  assert.equal(f.history().length, 1);
  assert.equal(f.retirementCount(), 1);
  await f.done();
  assert.equal(f.read().turnsUsed, 3);
  assert.equal(f.session.sent.length, 1);
});

test('final admission rolls back both writes and a retried budget edit keeps its resume action', async t => {
  const f = await fixture(t);
  f.db.function('begin_hold', () => { f.hold(true); return 1; });
  f.db.exec('CREATE TRIGGER change_owner AFTER INSERT ON messages BEGIN SELECT begin_hold(); END');
  const before = f.read();
  assert.throws(() => f.edit(lower), /held/);
  assert.deepEqual(f.read(), before);
  assert.equal(f.history().length, 0);
  f.db.exec('DROP TRIGGER change_owner');
  f.hold(false);
  f.edit(lower);
  assert.throws(() => f.edit({ maxTurns: 11 }, before), /changed/);
  assert.equal(f.edit({ maxTurns: 11 }).resume, 'budget');
  assert.equal(f.read().status, 'budgetLimited');
  assert.equal(f.history().length, 1);
  await f.storage.update('task', { status: 'paused' });
  assert.equal(f.edit({ objective: lower.objective }).resume, null);
});

test('reentrant lowering with unchanged text leaves the turn live on a refused status write', async t => {
  const f = await fixture(t);
  await f.storage.update('task', { maxTurns: 2 });
  f.db.exec("CREATE TRIGGER deny_limit BEFORE UPDATE ON session_goals WHEN NEW.status='budgetLimited' BEGIN SELECT RAISE(ABORT, 'limit refused'); END");
  await assert.rejects(f.boundary.edit(async () => f.edit({ maxTurns: 2 })), /limit refused/);
  assert.equal(f.read().status, 'active');
  assert.equal(f.retirementCount(), 0);
  assert.equal(f.history().length, 0);
  f.db.exec('DROP TRIGGER deny_limit');
  await f.done();
  assert.equal(f.read().turnsUsed, 4);
  assert.equal(f.read().status, 'budgetLimited');
});

test('an earlier terminal write settles once before a lower limit is evaluated', async t => {
  const f = await fixture(t);
  const started = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  let settlements = 0;
  const finish = async () => {
    started.resolve();
    await proceed.promise;
    settlements++;
    await f.storage.update('task', { turnsUsed: f.read().turnsUsed + 1 });
  };
  const first = f.boundary.done(finish);
  await started.promise;
  const duplicate = f.boundary.done(finish);
  const edit = f.boundary.edit(async () => f.edit({ maxTurns: 4 }));
  proceed.resolve();
  await Promise.all([first, duplicate, edit]);
  assert.equal(settlements, 1);
  assert.equal(f.read().turnsUsed, 4);
  assert.equal(f.read().status, 'budgetLimited');
  assert.equal(f.history().length, 0);
});

test('a real done releases its reservation before an edit of the same goal commits', async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = f.done();
  const edit = f.boundary.edit(async () => f.edit({ objective: 'after done', maxTurns: 4 }));
  await Promise.all([first, edit]);
  assert.equal(f.controller['turns'].get('task')?.reservation, undefined);
  assert.equal(f.retirementCount(), 0);
  assert.deepEqual([f.read().objective, f.read().turnsUsed, f.read().tokensUsed, f.read().status],
    ['after done', 4, 18, 'budgetLimited']);
  assert.equal(f.history().length, 1);
  t.mock.timers.tick(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.session.sent.length, 1);
  await f.controller.clearGoal('task');
  await assert.rejects(f.boundary.edit(async () => assert.fail('retired goal edited')), /superseded/);
});

test('a refused real done fences edits and duplicate events until its accounting is reconciled', async t => {
  const f = await fixture(t);
  f.db.exec("CREATE TRIGGER refuse_done BEFORE UPDATE OF turns_used ON session_goals WHEN new.turns_used=4 BEGIN SELECT RAISE(ABORT, 'accounting refused'); END");
  const startedAt = f.read().startedAt;
  const done = f.done();
  const edit = () => f.boundary.edit(async () => f.edit({ objective: 'after repair', maxTurns: 4 }));
  const results = await Promise.allSettled([done, edit()]);
  for (const result of results) {
    assert.equal(result.status, 'rejected');
    assert.match(result.reason.message, /accounting refused/);
  }
  const confirm = () => {
    const row = f.read();
    assert.equal(row.startedAt, startedAt);
    if (row.turnsUsed === 4 && row.tokensUsed === 18) return;
    assert.equal(row.turnsUsed, 3);
    const receipt = f.db.prepare('UPDATE session_goals SET turns_used=4,tokens_used=18 WHERE session_id=? AND started_at=? AND turns_used=3 AND tokens_used=11')
      .run('task', startedAt);
    assert.equal(receipt.changes, 1);
  };
  await assert.rejects(f.boundary.reconcileDone(async () => confirm()), /accounting refused/);
  await assert.rejects(f.boundary.done(async () => assert.fail('duplicate done replayed')), /accounting refused/);
  await assert.rejects(edit(), /accounting refused/);
  assert.deepEqual([f.read().objective, f.read().status, f.read().turnsUsed, f.history().length],
    ['old objective', 'active', 3, 0]);
  f.db.exec('DROP TRIGGER refuse_done');
  let repairs = 0;
  const repair = async () => { repairs++; confirm(); };
  await Promise.all([f.boundary.reconcileDone(repair), f.boundary.reconcileDone(repair), edit()]);
  assert.equal(repairs, 1);
  assert.deepEqual([f.read().objective, f.read().status, f.read().turnsUsed, f.read().tokensUsed, f.history().length],
    ['after repair', 'budgetLimited', 4, 18, 1]);
});


for (const timeout of [false, true]) {
  test('goal edit waits for the observed terminal ' + (timeout ? 'up to the reply deadline' : 'through persistence'), async t => {
    const f = await fixture(t);
    const committed = Promise.withResolvers<void>();
    const releaseEdit = Promise.withResolvers<void>();
    const durable = Promise.withResolvers<void>();
    let settled: Promise<void> | undefined;
    const deps = f.controller['deps'];
    deps.commitEdit = async (input, _assertCurrent, noteCommitted) => {
      const result = f.edit(input.normalized, input.expected);
      noteCommitted();
      committed.resolve();
      await releaseEdit.promise;
      return result;
    };
    deps.afterTurnPersistence = (reservation, finish) => {
      settled = reservation.settled.then(() => durable.promise).then(finish);
    };
    if (timeout) t.mock.timers.enable({ apis: ['setTimeout'] });
    const reply = f.controller.updateGoal('task', { objective: 'edited' });
    await committed.promise;
    f.done();
    releaseEdit.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
    try {
      if (timeout) {
        t.mock.timers.tick(10_000);
        await assert.rejects(reply, /edit committed.*refresh/i);
      }
    } finally {
      durable.resolve();
      await settled;
    }
    if (!timeout) assert.equal((await reply)?.turnsUsed, 4);
    assert.equal(f.read().turnsUsed, 4);
    assert.equal(f.history().length, 1);
  });
}
