/** Read-only module-lifecycle receipt verifier. Never claims complete Desktop account-switch coverage. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const number = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
function available(o) {
  assert(o.current); assert.equal(o.sample.status, 'available'); assert.equal(o.sample.cpuState, 'available');
  assert.equal(o.sample.heapState, 'available'); assert(Number.isSafeInteger(o.sample.threadId) && o.sample.threadId > 0 && Number.isSafeInteger(o.sample.clientEpoch));
  assert(number(o.sample.cpuUserMicros) && number(o.sample.cpuSystemMicros));
  assert(number(o.sample.heapUsedBytes) && o.sample.heapTotalBytes >= o.sample.heapUsedBytes);
  assert.equal(o.sample.workingSetBytes, null);
}
function stale(o) {
  assert.equal(o.current, false); assert.equal(o.sample.reason, 'stale');
  for (const key of ['clientEpoch', 'threadId', 'cpuUserMicros', 'cpuSystemMicros', 'heapUsedBytes', 'heapTotalBytes']) assert.equal(o.sample[key], null);
}
export function verifyLifecycleReceipts(r) {
  assert.equal(r.schema, 'cindy-worker-lifecycle-functional-v1'); assert.equal(r.sampleClass, 'module-functional');
  assert.deepEqual(r.attempts, { syntheticOwnerSwitch: 1, workerRestart: 1, stopPending: 1 });
  const x = r.receipts; assert(x && x.queries.attempted === 3 && x.queries.completed === 3);
  const owner = x.ownerSwitch; assert.equal(owner.attempted, 1); assert.equal(owner.realAccountAuthSwitch, false);
  assert(owner.staleRejected && owner.staleClearPreservedCurrent); available(owner.before); available(owner.after); stale(owner.stale);
  assert(owner.after.sample.clientEpoch > owner.before.sample.clientEpoch);
  const restart = x.restart; assert.equal(restart.attempted, 1); assert(restart.staleRejected && restart.sameClientEpoch);
  assert.equal(restart.oldThread, owner.after.sample.threadId, 'restart-old-thread-not-current-owner');
  stale(restart.old); available(restart.fresh); assert(restart.newThread > 0 && restart.newThread !== restart.oldThread);
  assert.equal(restart.newThread, restart.fresh.sample.threadId, 'restart-fresh-thread-mismatch');
  assert.equal(restart.fresh.sample.clientEpoch, owner.after.sample.clientEpoch);
  const stop = x.stopPending; assert.equal(stop.attempted, 1); assert.equal(stop.stoppingPhase, 'saving');
  assert.equal(stop.savedReports, 1); assert(stop.noLateWrite && stop.clientStillCurrent);
  assert(stop.saved.partial); assert(stop.saved.samples.length >= 1);
  assert.equal(stop.saved.resourceCapture.inFlightAtStop, 1);
  const c = stop.saved.resourceCapture; assert.equal(c.attempted, c.sampled + c.failed + c.skippedBusy + c.inFlightAtStop);
  assert.equal(c.failed, 0); assert.equal(c.skippedBusy, 0);
  assert.equal(c.sampled, stop.saved.samples.length);
  assert.equal(stop.saved.coverage.resources.status, 'partial'); assert.equal(stop.saved.coverage.resources.reason, 'in-flight-at-stop');
  for (const sample of stop.saved.samples) { assert.equal(sample.databaseWorker.threadId, restart.newThread); assert.equal(sample.databaseWorker.clientEpoch, restart.fresh.sample.clientEpoch); }
  assert(x.allWorkerExitsObserved);
  const started = x.workerEvents.filter(e => e.type === 'worker-observed').map(e => e.threadId);
  const exited = x.workerEvents.filter(e => e.type === 'worker-exit').map(e => e.threadId);
  assert.equal(started.length, 3); assert.equal(new Set(started).size, 3); assert.deepEqual([...started].sort(), [...exited].sort());
  assert.deepEqual([...started].sort((a, b) => a - b), [owner.before.sample.threadId, restart.oldThread, restart.newThread].sort((a, b) => a - b), 'unobserved-thread-in-receipts');
  for (const threadId of started) {
    assert(x.workerEvents.findIndex(e => e.type === 'worker-observed' && e.threadId === threadId)
      < x.workerEvents.findIndex(e => e.type === 'worker-exit' && e.threadId === threadId), 'worker-exit-before-observation');
  }
  assert(x.workerEvents.findIndex(e => e.type === 'worker-exit' && e.threadId === restart.oldThread)
    < x.workerEvents.findIndex(e => e.type === 'worker-observed' && e.threadId === restart.newThread), 'restart-before-old-thread-exit');
  assert(!JSON.stringify(x).includes('synthetic-owner'), 'owner-string-leaked');
  return { passed: true, sampleClass: 'module-functional', completeDesktopAccountSwitchAccepted: false,
    syntheticOwnerSwitch: 1, realWorkerRestart: 1, stopPending: 1, queryCompleted: 3, workerExits: 3 };
}
export async function verifyLifecycleDirectory(directory) {
  const bytes = await readFile(path.join(directory, 'report.json')), r = JSON.parse(bytes);
  assert(r.passed && r.closed && r.mainExited && r.sourcesStable); assert.deepEqual(r.sourceBefore, r.sourceAfter);
  assert.equal(await realpath(r.mainIdentity.userData), await realpath(path.join(directory, 'runtime/profile')));
  assert(Number.isInteger(r.mainIdentity.pid) && r.mainIdentity.pid > 0);
  for (const [name, field] of [['lifecycle.cjs', 'adapterSha256'], ['dbWorker.cjs', 'workerSha256']])
    assert.equal(sha256(await readFile(path.join(directory, 'runtime', name))), r.build[field]);
  for (const phase of ['ownerSwitch', 'restart', 'stopPending'])
    assert.deepEqual(JSON.parse(await readFile(path.join(directory, phase + '.json'), 'utf8')), r.receipts[phase]);
  return { ...verifyLifecycleReceipts(r), reportSha256: sha256(bytes) };
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [directory, ...extra] = process.argv.slice(2); assert(directory && !extra.length);
  try { console.log(JSON.stringify(await verifyLifecycleDirectory(directory))); }
  catch { console.log(JSON.stringify({ passed: false, reason: 'lifecycle-receipt-invalid' })); process.exitCode = 1; }
}
