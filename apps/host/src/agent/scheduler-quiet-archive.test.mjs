import assert from 'node:assert/strict';
import test from 'node:test';

import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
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
