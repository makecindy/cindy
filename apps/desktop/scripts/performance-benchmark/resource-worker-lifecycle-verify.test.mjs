/** Unit receipt counterexamples; synthetic reports are not a new Electron/Desktop sample. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyLifecycleReceipts } from './resource-worker-lifecycle-verify.mjs';
function fixture() {
  const good = (threadId, clientEpoch) => ({ current: true, sample: { status: 'available', cpuState: 'available', heapState: 'available',
    threadId, clientEpoch, cpuUserMicros: 1, cpuSystemMicros: 2, heapUsedBytes: 100, heapTotalBytes: 200, workingSetBytes: null } });
  const stale = () => ({ current: false, sample: { reason: 'stale', clientEpoch: null, threadId: null, cpuUserMicros: null,
    cpuSystemMicros: null, heapUsedBytes: null, heapTotalBytes: null } });
  return { schema: 'cindy-worker-lifecycle-functional-v1', sampleClass: 'module-functional',
    attempts: { syntheticOwnerSwitch: 1, workerRestart: 1, stopPending: 1 }, receipts: {
      queries: { attempted: 3, completed: 3 }, allWorkerExitsObserved: true,
      workerEvents: [1, 2, 3].flatMap(threadId => [{ type: 'worker-observed', threadId }, { type: 'worker-exit', threadId, code: 1 }]),
      ownerSwitch: { attempted: 1, realAccountAuthSwitch: false, staleRejected: true, staleClearPreservedCurrent: true,
        before: good(1, 1), after: good(2, 2), stale: stale() },
      restart: { attempted: 1, staleRejected: true, sameClientEpoch: true, oldThread: 2, newThread: 3, old: stale(), fresh: good(3, 2) },
      stopPending: { attempted: 1, stoppingPhase: 'saving', savedReports: 1, noLateWrite: true, clientStillCurrent: true,
        saved: { partial: true, resourceCapture: { attempted: 2, sampled: 1, failed: 0, skippedBusy: 0, inFlightAtStop: 1 },
          samples: [{ databaseWorker: good(3, 2).sample }], coverage: { resources: { status: 'partial', reason: 'in-flight-at-stop' } } } },
    } };
}
test('accepts module lifecycle receipts without granting full Desktop account coverage', () => {
  const result = verifyLifecycleReceipts(fixture()); assert(result.passed); assert.equal(result.completeDesktopAccountSwitchAccepted, false);
});
for (const [name, mutate] of [
  ['stale owner samples carrying CPU', r => { r.receipts.ownerSwitch.stale.sample.cpuUserMicros = 1; }],
  ['old epoch accepted after owner switch', r => { r.receipts.ownerSwitch.after.sample.clientEpoch = 1; }],
  ['stale disposer clears current client', r => { r.receipts.ownerSwitch.staleClearPreservedCurrent = false; }],
  ['same thread mislabeled restart', r => { r.receipts.restart.newThread = 2; }],
  ['epoch changed during same-client restart', r => { r.receipts.restart.fresh.sample.clientEpoch = 3; }],
  ['pending stop reported complete', r => { r.receipts.stopPending.saved.coverage.resources.status = 'complete'; }],
  ['controller saving order bypassed', r => { r.receipts.stopPending.stoppingPhase = 'recording'; }],
  ['late report append', r => { r.receipts.stopPending.noLateWrite = false; }],
  ['missing pending denominator', r => { r.receipts.stopPending.saved.resourceCapture.inFlightAtStop = 0; }],
  ['unobserved worker exit', r => { r.receipts.workerEvents.pop(); }],
  ['module fixture upgraded to real auth', r => { r.receipts.ownerSwitch.realAccountAuthSwitch = true; }],
  ['restart references an unobserved old thread', r => { r.receipts.restart.oldThread = 99; }],
  ['fresh receipt thread differs from restart metadata', r => { r.receipts.restart.fresh.sample.threadId = 99; }],
  ['owner receipt thread differs from old generation', r => { r.receipts.ownerSwitch.after.sample.threadId = 99; }],
  ['initial owner receipt references an unobserved thread', r => { r.receipts.ownerSwitch.before.sample.threadId = 99; }],
  ['thread exit precedes its observation', r => { r.receipts.workerEvents.reverse(); }],
]) test(`rejects ${name}`, () => { const r = fixture(); mutate(r); assert.throws(() => verifyLifecycleReceipts(r)); });
