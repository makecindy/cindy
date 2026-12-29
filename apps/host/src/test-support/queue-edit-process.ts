import assert from 'node:assert/strict';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import {
  listResumableQueuedSessionIds, loadAgentInputQueueSnapshotState, saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { StartupQueuedInputResumeRunner } from '../../../desktop/src/main/maker-ipc/startupQueuedInputResume.js';
import type { QueueEditHandle, QueueEditHolder } from '../../../desktop/src/main/maker-ipc/queueEditConfirmation.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createFakeMaker } from './input-queue-maker.mjs';

const [dir, phase] = process.argv.slice(2);
const db = new Database(path.join(dir, 'queue.sqlite'));
const owner = 'queue-edit-test';
configureHostOwner({ userDataDir: dir, ownerId: owner });
setCurrentDbClient(createDbClientForHandle({ db, drizzle: drizzle(db) }), owner);
const maker = createFakeMaker();
let fault: 'before' | 'after' | undefined;
let faultTarget: string | undefined;
const injected: string[] = [];
const queue = createInputQueue({
  getMaker: () => maker,
  hub: { publish() {} },
  sent() {},
  statDirectory: async () => ({ isDirectory: () => true }),
  readSession: async (id: string) => ({ id, status: 'active', agentKind: 'codex', model: 'test', workingDir: dir,
    providerId: 'xd', permissionMode: 'ask', planModeEnabled: false }),
  persistMessage: async () => {},
  readAuthorizationHistory: async () => [],
  admitLocalRoute: async () => {},
  loadQueueSnapshot: async (id: string) => {
    if (process.env.F03_SLOW_FS === '1') await delay(8);
    return loadAgentInputQueueSnapshotState(id);
  },
  persistQueueSnapshot: async (...args: Parameters<typeof saveAgentInputQueueSnapshot>) => {
    if (process.env.F03_SLOW_FS === '1') await delay(8);
    const fail = args[0] === faultTarget ? fault : undefined;
    if (fail) {
      injected.push(fail);
      fault = undefined;
    }
    if (fail === 'before') throw new Error('injected before commit');
    await saveAgentInputQueueSnapshot(...args);
    if (fail === 'after') throw new Error('injected lost receipt');
  },
});
const ids = ['save', 'cancel', 'plain', 'fault', 'multi-restart'];
const sent = (id: string) => maker.getSession(id)?.sent ?? [];
function row(id: string) {
  const independent = new Database(path.join(dir, 'queue.sqlite'), { readonly: true });
  try {
    const value = independent.prepare('SELECT payload FROM agent_input_queue_snapshots WHERE session_id = ?').pluck().get(id);
    return typeof value === 'string' ? JSON.parse(value) as { type?: string; text?: string }[] : [];
  } finally { independent.close(); }
}
async function settled(predicate: () => boolean) {
  const end = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= end) throw new Error('Timed out waiting for queue dispatch: ' + JSON.stringify(ids.map(id => ({ id, sent: sent(id), projection: queue.projection(id) }))));
    await delay(5);
  }
}
interface Command { holder: QueueEditHolder; handles?: Record<string, QueueEditHandle>; draft: string }
process.on('message', (command: Command) => {
  void run(command).then(value => process.send!(value), error => process.send!({ error: String(error.stack ?? error) }));
});
async function run({ holder, handles, draft }: Command) {
  const second = { ...holder, document: 'second-document', acquisition: 'second-acquisition' };
  if (phase === 'acquire') {
    const acquired: Record<string, QueueEditHandle> = {};
    for (const id of ['save', 'cancel', 'fault']) {
      await queue.ensureQueueRestored(id);
      if (id === 'fault') {
        faultTarget = id;
        fault = 'before';
        await assert.rejects(queue.acquirePendingEdit(id, 'head', holder), /injected before commit/);
        assert.equal(row(id).some(r => r.type === 'queue-edit-pending'), false);
        assert.ok(queue.projection(id).queueEditLocks.includes('head'));
        fault = 'after';
      }
      acquired[id] = await queue.acquirePendingEdit(id, 'head', holder);
      assert.ok(row(id).some(r => r.type === 'queue-edit-pending'));
    }
    assert.deepEqual(injected, ['before', 'after']);
    for (const id of ['multi-live', 'multi-restart']) {
      await queue.ensureQueueRestored(id);
      const writer = await queue.acquirePendingEdit(id, 'head', holder);
      const other = await queue.acquirePendingEdit(id, 'head', second);
      await queue.confirmPendingEdit(id, 'head', writer, draft);
      assert.equal(sent(id).length, 0);
      await assert.rejects(queue.confirmPendingEdit(id, 'head', other, 'stale draft'), /stale/);
      if (id === 'multi-live') {
        await queue.resumeRestoredQueueForStartup(id);
        await queue.confirmPendingEdit(id, 'head', other, undefined);
        await settled(() => sent(id).length === 1);
        await queue.flushQueueSnapshots(id);
        assert.deepEqual(sent(id), [draft]);
      } else {
        acquired[id] = other;
      }
    }
    return { handles: acquired };
  }
  const dispatched = new Set<string>();
  const runner = new StartupQueuedInputResumeRunner({
    isCurrent: () => true, listCandidateSessionIds: listResumableQueuedSessionIds,
    ensureQueueRestored: id => queue.ensureQueueRestored(id),
    isEligible: async () => true,
    resumeSessionQueue: id => { dispatched.add(id); return queue.resumeRestoredQueueForStartup(id); },
    setTimer: fn => setImmediate(fn), clearTimer: timer => clearImmediate(timer as NodeJS.Immediate),
    log: () => {},
  });
  assert.equal((await runner.run()).scheduledCount, ids.length);
  await settled(() => dispatched.size === ids.length && sent('plain').length === 1);
  for (const id of ['save', 'cancel', 'fault']) {
    await settled(() => queue.projection(id).queueEditLocks.includes('head') || sent(id).length > 0);
    assert.equal(sent(id).length, 0, 'edited A dispatched before document reconnected');
    const old = handles![id];
    await assert.rejects(queue.confirmPendingEdit(id, 'head', old, draft), /stale/);
    const fresh = await queue.acquirePendingEdit(id, 'head', holder, { itemInstance: old.itemInstance, revision: holder.revision });
    if (id === 'fault') {
      faultTarget = id;
      fault = 'before';
      await assert.rejects(queue.confirmPendingEdit(id, 'head', fresh, draft), /injected before commit/);
      assert.ok(row(id).some(r => r.type === 'queue-edit-pending'));
      assert.equal(sent(id).length, 0);
      await queue.flushQueueSnapshots(id);
      await queue.resume(id);
      assert.equal(sent(id).length, 0);
      fault = 'after';
    }
    await queue.confirmPendingEdit(id, 'head', fresh, id === 'cancel' ? undefined : draft);
    await settled(() => sent(id).length === 1);
    await queue.resume(id);
    assert.deepEqual(sent(id), [id === 'cancel' ? 'A' : draft]);
    assert.ok(!row(id).some(r => r.type === 'queue-edit-pending'));
  }
  assert.deepEqual(injected, ['before', 'after']);
  const id = 'multi-restart';
  assert.ok(queue.projection(id).queueEditLocks.includes('head'));
  assert.equal(sent(id).length, 0);
  const old = handles![id];
  await assert.rejects(queue.confirmPendingEdit(id, 'head', old, undefined), /stale/);
  const fresh = await queue.acquirePendingEdit(id, 'head', second, { itemInstance: old.itemInstance, revision: second.revision });
  await assert.rejects(queue.confirmPendingEdit(id, 'head', fresh, 'stale draft'), /stale/);
  await queue.confirmPendingEdit(id, 'head', fresh, undefined);
  await settled(() => sent(id).length === 1);
  await queue.resume(id);
  assert.deepEqual(sent(id), [draft]);
  runner.cancel();
  return { sent: ids.map(sent) };
}
