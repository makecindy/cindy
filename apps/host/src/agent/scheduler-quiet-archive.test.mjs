import assert from 'node:assert/strict';
import test from 'node:test';

import { pendingTurnEndSnapshot, trackTurnEndSnapshot } from '../../../desktop/src/main/git-snapshot/turnEndSnapshot.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { setSessionRuntimeCleanup } from '../../../desktop/src/main/localDb/sessionRuntimeCleanup.ts';
import { withQuietRunArchive } from '../../../desktop/src/main/scheduler-host/quietRunArchive.ts';
import { shouldKeepSilentDispatchOpen } from '../../../desktop/src/main/scheduler-host/quietRunArchiveCore.ts';
import { createHostQuietRunArchive } from './scheduler-quiet-archive.ts';

function makeFakeDb({ row, used = false, onTx }) {
  return {
    async queryOne(sql) {
      if (sql.includes('active_turn_started_at IS NOT NULL')) return used ? { hit: 1 } : null;
      if (sql.includes('FROM sessions s')) return row;
      return null;
    },
    async tx(name, args) {
      return onTx(name, args);
    },
  };
}

test('createHostQuietRunArchive deletes an unused per-round session, publishes deleted and runs afterDeleteUnused', async () => {
  const events = [];
  const row = { status: 'active', pinnedAt: null, queued: 1, snoozedAt: null };
  const db = makeFakeDb({
    row,
    onTx: (name, args) => {
      events.push(['tx', name, args]);
      return { archivedAt: null };
    },
  });
  setCurrentDbClient(db, 'test-owner');
  try {
    const archive = createHostQuietRunArchive({
      assertOwner: () => {},
      getLiveSession: () => undefined,
      lastUserActionAt: () => 0,
      isBusy: () => false,
      hasPendingInput: () => false,
      hasInflightScheduledRun: () => false,
      flushQueueSnapshots: async (id) => {
        events.push(['flush', id]);
        row.queued = 0;
      },
      publish: () => events.push(['publish-archived']),
      publishDeleted: (id) => events.push(['publish-deleted', id]),
      afterDeleteUnused: async (id) => { events.push(['after-delete', id]); },
    });

    await archive.deleteUnusedIfUntouched('orphan-host', 1000);
    assert.deepEqual(events, [
      ['flush', 'orphan-host'],
      ['tx', 'sessions.setTerminalStatus', { sessionId: 'orphan-host', status: 'deleted', unusedOnly: true }],
      ['publish-deleted', 'orphan-host'],
      ['after-delete', 'orphan-host'],
    ]);
  } finally {
    clearCurrentDbClient(db);
  }
});

test('createHostQuietRunArchive skips DB writes while profileHold is active and treats unusedOnly PRECONDITION_FAILED as no-op', async () => {
  let txCalls = 0;
  let afterDeleteCalls = 0;
  let profileHeld = true;
  let txError = null;
  const db = makeFakeDb({
    row: { status: 'active', pinnedAt: null, queued: 0, snoozedAt: null },
    onTx: () => {
      txCalls += 1;
      if (txError) throw txError;
      return { archivedAt: null };
    },
  });
  setCurrentDbClient(db, 'test-owner');
  try {
    const archive = createHostQuietRunArchive({
      assertOwner: () => {},
      getLiveSession: () => undefined,
      isProfileHeld: () => profileHeld,
      lastUserActionAt: () => 0,
      isBusy: () => false,
      hasPendingInput: () => false,
      hasInflightScheduledRun: () => false,
      publish: () => {},
      publishDeleted: () => {},
      afterDeleteUnused: () => { afterDeleteCalls += 1; },
    });

    await archive.deleteUnusedIfUntouched('held-orphan', 1000);
    assert.equal(txCalls, 0);
    assert.equal(afterDeleteCalls, 0);

    profileHeld = false;
    txError = Object.assign(new Error('Task is no longer unused'), { code: 'PRECONDITION_FAILED' });
    await archive.deleteUnusedIfUntouched('raced-orphan', 1000);
    assert.equal(txCalls, 1);
    assert.equal(afterDeleteCalls, 0);
  } finally {
    clearCurrentDbClient(db);
  }
});

test('createHostQuietRunArchive skips archiving while a scheduled run is in-flight and threads excludeRunId', async () => {
  let txCalls = 0;
  let publishCalls = 0;
  const inflight = new Set(['run-other']);
  let startDuringPrepare = false;
  const baseDb = makeFakeDb({
    row: { status: 'active', pinnedAt: null, queued: 0, snoozedAt: null },
    onTx: () => {
      txCalls += 1;
      return { archivedAt: null };
    },
  });
  const db = {
    async queryOne(sql) {
      const result = await baseDb.queryOne(sql);
      if (startDuringPrepare && sql.includes('FROM sessions s')) {
        inflight.add('run-raced');
      }
      return result;
    },
    tx: baseDb.tx,
  };
  setCurrentDbClient(db, 'test-owner');
  try {
    const archive = createHostQuietRunArchive({
      assertOwner: () => {},
      getLiveSession: () => undefined,
      lastUserActionAt: () => 0,
      isBusy: () => false,
      hasPendingInput: () => false,
      hasInflightScheduledRun: (_id, excludeRunId) =>
        [...inflight].some((runId) => runId !== excludeRunId),
      publish: () => { publishCalls += 1; },
    });

    await archive.archiveIfUntouched('host-task', 1000, null);
    assert.equal(txCalls, 0);
    assert.equal(publishCalls, 0);

    await archive.archiveIfUntouched('host-task', 1000, null, 'run-other');
    assert.equal(txCalls, 1);
    assert.equal(publishCalls, 1);

    inflight.clear();
    startDuringPrepare = true;
    await archive.archiveIfUntouched('host-task', 1000, null);
    assert.equal(txCalls, 1);
    assert.equal(publishCalls, 1);
  } finally {
    clearCurrentDbClient(db);
  }
});

test('Host archive rechecks manual activity just before the queued database write', async () => {
  const writeQueued = Promise.withResolvers();
  const sendWrite = Promise.withResolvers();
  const base = makeFakeDb({
    row: { status: 'active', pinnedAt: null, queued: 0, snoozedAt: null },
    onTx: () => assert.fail('An intervening manual operation must fence the archive write'),
  });
  const db = {
    ...base,
    async tx(name, args, _transfer, beforeSend) {
      writeQueued.resolve();
      await sendWrite.promise;
      beforeSend?.();
      return base.tx(name, args);
    },
  };
  setCurrentDbClient(db, 'test-owner');
  let sequence = 0;
  const owner = getCurrentDbClientSnapshot();
  const archive = createHostQuietRunArchive({
    assertOwner: () => assert.ok(getCurrentDbClientSnapshot() === owner, 'database ownership changed'),
    getLiveSession: () => undefined,
    lastUserActionAt: () => 1000,
    isBusy: () => false,
    hasPendingInput: () => false,
    hasInflightScheduledRun: () => false,
    publish: () => assert.fail('No archive should be published'),
  });
  let archived = false;
  const running = archive.archiveIfUntouched('host-task', 1000, null, undefined, {
    afterCollaboration: true,
    isCurrent: () => true,
    userActionsUnchanged: () => sequence === 0,
    finish: result => { archived = result === 'archived'; },
  });
  try {
    const stage = await Promise.race([writeQueued.promise.then(() => 'queued'), running.then(() => 'settled')]);
    assert.equal(stage, 'queued');
    sequence += 1;
    sendWrite.resolve();
    await running;
    assert.equal(archived, false);
  } finally {
    sendWrite.resolve();
    clearCurrentDbClient(db);
  }
});

async function settleTurnEndWork() {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

for (const [interrupt, trusted] of [
  ['none', false], ['action', false], ['profile-held', false], ['owner', false],
  ['none', true], ['action', true],
]) {
  const scenario = trusted ? `trusted continuation, ${interrupt}` : interrupt;
  test(`createHostQuietRunArchive drains the quiet round turn-end savepoint before archiving closes the runtime (${scenario})`, async () => {
    const events = [];
    const session = { id: 'host-task' };
    const snapshot = new AbortController();
    const release = trackTurnEndSnapshot(session, 1, snapshot.signal);
    let lastUserActionAt = trusted ? 1001 : 0;
    let userActionSequence = 0;
    let profileHeld = false;
    let ownerCurrent = true;
    const db = makeFakeDb({
      row: { status: 'active', pinnedAt: null, queued: 0, snoozedAt: null },
      onTx: (_name, args) => {
        events.push(['tx', args.status]);
        return { archivedAt: null };
      },
    });
    setCurrentDbClient(db, 'test-owner');
    setSessionRuntimeCleanup((id) => events.push(['close', id]));
    try {
      const archive = createHostQuietRunArchive({
        assertOwner: () => {
          if (!ownerCurrent) throw new Error('The Host account is not ready');
        },
        isProfileHeld: () => profileHeld,
        getLiveSession: (id) => (id === 'host-task' ? session : undefined),
        lastUserActionAt: () => lastUserActionAt,
        isBusy: () => false,
        hasPendingInput: () => false,
        hasInflightScheduledRun: () => false,
        publish: (id) => events.push(['publish', id]),
      });
      const attempt = trusted ? {
        afterCollaboration: true,
        isCurrent: () => true,
        userActionsUnchanged: () => userActionSequence === 0,
        finish: result => events.push(['finish', result]),
      } : undefined;
      const archiving = archive.archiveIfUntouched('host-task', 1000, null, 'run-quiet', attempt);
      await settleTurnEndWork();
      assert.deepEqual(events, []);

      if (interrupt === 'action') {
        lastUserActionAt = 1002;
        userActionSequence += 1;
      }
      if (interrupt === 'profile-held') profileHeld = true;
      if (interrupt === 'owner') ownerCurrent = false;
      events.push(['savepoint']);
      release();
      if (interrupt === 'owner') await assert.rejects(archiving, /not ready/);
      else await archiving;

      const expected = [['savepoint']];
      if (interrupt === 'none') {
        expected.push(['tx', 'archived'], ['close', 'host-task'], ['publish', 'host-task']);
        if (trusted) expected.push(['finish', 'archived']);
      }
      assert.deepEqual(events, expected);
      assert.equal(pendingTurnEndSnapshot(session), undefined);
    } finally {
      release();
      setSessionRuntimeCleanup(null);
      clearCurrentDbClient(db);
    }
  });
}

test('Host quiet scheduled archive keeps per-round tasks with active bound schedules open while re-archiving restored bound targets', async () => {
  const archived = [];
  const rows = new Map([
    ['per-round-pr', { id: 'per-round-pr', status: 'active', pinnedAt: null, queued: 0, snoozedAt: null, worktreePath: null, automation: 1 }],
    ['bound-restored', { id: 'bound-restored', status: 'active', pinnedAt: null, queued: 0, snoozedAt: null, worktreePath: null, automation: 1 }],
  ]);
  const db = {
    async queryOne(sql, params) {
      if (sql.includes('FROM sessions s')) return rows.get(params?.[0]) ?? null;
      return null;
    },
    async tx(_name, args) {
      archived.push({ sessionId: args.sessionId, status: args.status, archivedAt: args.archivedAt });
      return { archivedAt: args.archivedAt ?? null };
    },
  };
  setCurrentDbClient(db, 'test-owner');
  try {
    const basePorts = {
      assertOwner: () => {},
      getLiveSession: () => undefined,
      lastUserActionAt: () => 0,
      isBusy: () => false,
      hasPendingInput: () => false,
      hasInflightScheduledRun: () => false,
      publish: () => {},
    };
    const targetArchive = createHostQuietRunArchive(basePorts);
    const perRoundArchive = createHostQuietRunArchive({ ...basePorts, shouldKeepOpen: shouldKeepSilentDispatchOpen });
    const wrapped = withQuietRunArchive({
      fire: async (schedule, ctx) => {
        if (schedule.targetSessionId) {
          ctx.onTargetRestoredFromArchive?.(schedule.targetSessionId, 500);
          return { sessionId: schedule.targetSessionId };
        }
        return { sessionId: 'per-round-pr' };
      },
    }, {
      isRunSilenced: () => true,
      archiveIfUntouched: (...args) => targetArchive.archiveIfUntouched(...args),
      archivePerRoundIfUntouched: (...args) => perRoundArchive.archiveIfUntouched(...args),
      deleteUnusedIfUntouched: (...args) => targetArchive.deleteUnusedIfUntouched(...args),
      warn: () => {},
    });

    await wrapped.fire({ id: 'sched-per-round' }, { runId: 'r1', firedAt: 1000, signal: new AbortController().signal });
    assert.deepEqual(archived, []);

    rows.get('per-round-pr').automation = 0;
    await wrapped.fire({ id: 'sched-per-round' }, { runId: 'r2', firedAt: 1000, signal: new AbortController().signal });
    assert.deepEqual(archived, [{ sessionId: 'per-round-pr', status: 'archived', archivedAt: null }]);

    await wrapped.fire({ id: 'sched-bound', targetSessionId: 'bound-restored' }, { runId: 'r3', firedAt: 1000, signal: new AbortController().signal });
    assert.deepEqual(archived, [
      { sessionId: 'per-round-pr', status: 'archived', archivedAt: null },
      { sessionId: 'bound-restored', status: 'archived', archivedAt: 500 },
    ]);
  } finally {
    clearCurrentDbClient(db);
  }
});
