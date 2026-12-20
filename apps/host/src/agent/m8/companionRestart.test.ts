import assert from 'node:assert/strict';
import test from 'node:test';
import { setSessionRouteLockImplementation, withSessionRouteLock } from '../../../../desktop/src/main/localDb/sessionRouteLock.js';
import { hasSendToSessionLock, withSendToSessionLock } from '../../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { restartHostCompanion, type CompanionRestartQueue } from './companionRestart.js';

function idle(rebuild: CompanionRestartQueue['rebuildCompanionContext']): CompanionRestartQueue {
  return { isTurnRunning: () => false, isTurnRecovering: () => false, hasPendingQueuedWork: () => false, rebuildCompanionContext: rebuild };
}

const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve)); };

test('a restart reaches the queue route lock without already holding the session lock and rebuilds the original session once', { timeout: 5_000 }, async t => {
  setSessionRouteLockImplementation(withSendToSessionLock);
  t.after(() => setSessionRouteLockImplementation(null));
  const rebuilt: string[] = [];
  const queue = idle(async (id, check) => {
    assert.equal(hasSendToSessionLock(id), false, 'the restart must not hold the session lock the queue takes');
    return withSessionRouteLock(id, async () => { check(); rebuilt.push(id); return 'rebuilt'; });
  });
  await restartHostCompanion(queue, 'canonical', () => {});
  assert.deepEqual(rebuilt, ['canonical']);
  assert.equal(hasSendToSessionLock('canonical'), false);
});

for (const busy of ['isTurnRunning', 'isTurnRecovering', 'hasPendingQueuedWork'] as const) {
  test('a companion whose ' + busy + ' is refused before its context or queue is touched', async () => {
    const rebuilt: string[] = [];
    const queue = { ...idle(async id => { rebuilt.push(id); return 'rebuilt'; }), [busy]: () => true };
    await assert.rejects(restartHostCompanion(queue, 'canonical', () => {}), { code: 'PRECONDITION_FAILED' });
    assert.deepEqual(rebuilt, []);
  });
}

test('a rebuild that finds the companion busy inside its lock fails the restart instead of passing for one', async () => {
  await assert.rejects(restartHostCompanion(idle(async () => 'busy'), 'canonical', () => {}), { code: 'PRECONDITION_FAILED' });
});

test('an owner change before or during the rebuild fails the restart and stops the rebuild before it commits', async () => {
  const started: string[] = [], committed: string[] = [];
  const queue = idle(async (id, check) => { started.push(id); check(); committed.push(id); return 'rebuilt'; });
  await assert.rejects(restartHostCompanion(queue, 'canonical', () => { throw new Error('OWNER_CHANGED'); }), /OWNER_CHANGED/);
  assert.deepEqual(started, []);
  let calls = 0;
  await assert.rejects(restartHostCompanion(queue, 'canonical', () => { if (++calls > 2) throw new Error('OWNER_CHANGED'); }), /OWNER_CHANGED/);
  assert.deepEqual(started, ['canonical']);
  assert.deepEqual(committed, []);
});

test('a restart that times out fails, and its late rebuild can no longer pass a check', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const entered = Promise.withResolvers<void>();
  const late = Promise.withResolvers<void>();
  let outcome: unknown = 'not reached';
  const queue = idle(async (_id, check) => {
    entered.resolve();
    await late.promise;
    try { check(); outcome = 'committed'; } catch (error) { outcome = error; }
    return 'rebuilt';
  });
  const restarting = assert.rejects(restartHostCompanion(queue, 'canonical', () => {}), /timed out/);
  await entered.promise;
  t.mock.timers.tick(30_000);
  await restarting;
  late.resolve();
  await settle();
  assert.ok(outcome instanceof Error && /timed out/.test(outcome.message), String(outcome));
});
