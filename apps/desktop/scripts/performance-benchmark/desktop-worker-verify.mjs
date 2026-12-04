/** Read-only verifier. Preparation/guard receipts can pass readiness, never full Desktop acceptance. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const numeric = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
export function verifyWorkerReport(r) {
  assert.equal(r.schema, 'cindy-full-desktop-worker-v1');
  assert(['--dry-run', '--guard-check', '--run'].includes(r.mode));
  assert(r.sourcesStable && JSON.stringify(r.sourceBefore) === JSON.stringify(r.sourceAfter), 'source-fingerprint-mismatch');
  assert(r.sourceBefore.length >= 10 && r.sourceBefore.every(s => /^[a-f0-9]{64}$/.test(s.sha256)), 'source-fingerprint-missing');
  assert.equal(r.modelRequestsIssued, 0);
  assert.deepEqual(r.workload, { mock: true, freshProfile: true, observeMs: 5000, postStopObserveMs: 1500, mutations: false });
  assert(Array.isArray(r.retained) && r.retainedAfter.length === r.retained.length);
  for (const [index, item] of r.retained.entries()) {
    assert.deepEqual(r.retainedAfter[index], { ...item, sameIdentity: true }, 'retained-instance-changed');
  }
  const d = r.denominators;
  for (const name of ['accountSwitch', 'workerRebuild'])
    assert.deepEqual(d[name], { attempted: 0, observed: null, rejected: 0, status: 'not-exercised' }, 'unexercised-boundary-overclaimed');
  if (['dry-run', 'guard-rejected'].includes(r.status)) {
    assert.equal(r.sampleClass, 'preparation');
    assert.equal(r.fullDesktopSamples, 0); assert.deepEqual(r.samples, []);
    assert.equal(d.launched, 0); assert.equal(d.recordingAttempted, 0); assert.equal(d.recordingCompleted, 0);
    assert.deepEqual(d.stop, { attempted: 0, completed: 0, stableArtifacts: 0 });
    assert.equal(r.newProfileExists, false); assert.equal(r.mainAbsentAfter, null);
    assert(!r.mainIdentity && !r.trace && !r.startup, 'preparation-contains-runtime-identity');
    if (r.status === 'dry-run') { assert.equal(r.mode, '--dry-run'); assert.equal(d.launchAttempted, 0); assert.equal(d.guardRejected, 0); }
    else {
      assert.equal(r.error, 'checkout-dev-already-running'); assert(r.retained.length > 0);
      assert.equal(d.guardRejected, 1);
      assert.equal(d.launchAttempted, r.mode === '--run' ? 1 : 0);
    }
    return { readinessPassed: true, fullDesktopAccepted: false, sampleClass: 'preparation', reason: r.status };
  }
  assert.equal(r.status, 'collected', 'run-rejected'); assert.equal(r.mode, '--run');
  assert.equal(r.sampleClass, 'functional-attempt'); assert.equal(d.launchAttempted, 1);
  assert.equal(r.newProfileExists, true);
  assert.equal(d.launched, 1); assert.equal(d.guardRejected, 0);
  assert.equal(d.recordingAttempted, 1); assert.equal(d.recordingCompleted, 1);
  assert.deepEqual(d.stop, { attempted: 1, completed: 1, stableArtifacts: 1 });
  assert(r.startup.eligible && ['stopped', 'already-exited'].includes(r.startup.cleanup));
  assert.equal(r.mainAbsentAfter, true, 'main-exit-not-confirmed');
  assert(Number.isSafeInteger(r.mainIdentity.pid) && r.mainIdentity.pid > 0 && Number.isFinite(Date.parse(r.mainIdentity.createdAt)));
  assert(/^[a-f0-9]{64}$/.test(r.mainIdentity.profileSha256));
  assert(r.trace && /^[a-f0-9]{64}$/.test(r.trace.sha256) && r.trace.partial === false);
  assert(numeric(r.trace.startedAt) && r.trace.durationMs >= 4500 && r.trace.durationMs <= 60000);
  assert(r.samples.length >= 3 && r.samples.length <= 65 && r.samples.length === r.fullDesktopSamples);
  if (r.trace.resourceObservation) {
    const projection = r.trace.resourceObservation;
    assert(projection.partial === false && projection.metadataIssue === null && Array.isArray(projection.gaps) && projection.gaps.length === 0, 'resource-export-is-partial');
    assert.equal(projection.sourcePointCount, r.samples.length, 'resource-export-point-count-mismatch');
    if (projection.terminalCounters) {
      const c = projection.terminalCounters;
      assert.equal(c.sampled, r.samples.length);
      assert.equal(c.attempted, c.sampled);
      for (const key of ['failed', 'skippedBusy', 'droppedProcesses', 'inFlightAtStop']) assert.equal(c[key], 0, 'resource-export-terminal-loss');
    }
  }
  assert.equal(r.workerMode, 'worker-thread-observed');
  assert.deepEqual(r.identityChanges, { distinctEpochs: 1, distinctThreads: 1 });
  let previous;
  for (const s of r.samples) {
    assert(numeric(s.at) && s.at >= r.trace.startedAt && s.at <= r.trace.startedAt + r.trace.durationMs, 'sample-outside-recording');
    if (previous) assert(s.at > previous.at, 'sample-order');
    const w = s.databaseWorker;
    assert.deepEqual(Object.keys(w).sort(), ['status', 'reason', 'threadId', 'clientEpoch', 'cpuState', 'cpuUserMicros', 'cpuSystemMicros', 'heapState', 'heapUsedBytes', 'heapTotalBytes', 'workingSetBytes', 'samplingWallMs', 'cpuAttribution'].sort(), 'private-or-missing-field');
    assert(Number.isSafeInteger(w.threadId) && w.threadId > 0 && Number.isSafeInteger(w.clientEpoch) && w.clientEpoch >= 0);
    assert.equal(w.workingSetBytes, null); assert.equal(w.cpuAttribution, 'observed-thread-including-sampling');
    assert(numeric(w.samplingWallMs)); assert(['none', 'partial', 'unsupported', 'failed', 'timeout'].includes(w.reason));
    for (const [state, fields] of [['cpuState', ['cpuUserMicros', 'cpuSystemMicros']], ['heapState', ['heapUsedBytes', 'heapTotalBytes']]]) {
      assert(['available', 'unsupported', 'failed', 'timeout'].includes(w[state]));
      for (const field of fields) assert(w[state] === 'available' ? numeric(w[field]) : w[field] === null, 'field-state-mismatch');
    }
    assert.equal(w.status, w.cpuState === 'available' || w.heapState === 'available' ? 'available' : 'unknown');
    if (w.heapState === 'available') assert(w.heapTotalBytes >= w.heapUsedBytes);
    if (previous) {
      const p = previous.databaseWorker; assert.equal(w.threadId, p.threadId); assert.equal(w.clientEpoch, p.clientEpoch);
      if (w.cpuState === 'available' && p.cpuState === 'available')
        assert(w.cpuUserMicros >= p.cpuUserMicros && w.cpuSystemMicros >= p.cpuSystemMicros, 'cpu-counter-regressed');
    }
    previous = s;
  }
  return { readinessPassed: true, fullDesktopAccepted: true, sampleClass: 'functional',
    resourceFields: { cpuAvailable: r.samples.every(s => s.databaseWorker.cpuState === 'available'), heapAvailable: r.samples.every(s => s.databaseWorker.heapState === 'available') },
    unexercised: ['account-switch', 'worker-rebuild', 'direct-pending-callback-observation'], formalBenchmark: false };
}
export async function verifyWorkerDirectory(directory) {
  const bytes = await readFile(path.join(directory, 'report.json'));
  const planBytes = await readFile(path.join(directory, 'plan.json'));
  const receiptBytes = await readFile(path.join(directory, 'worker-receipts.json'));
  const r = JSON.parse(bytes), plan = JSON.parse(planBytes), receipts = JSON.parse(receiptBytes);
  assert.equal(sha256(receiptBytes), r.receiptsSha256, 'receipt-sha-mismatch');
  assert.deepEqual(receipts, { schema: 'cindy-db-worker-receipts-v1', sampleClass: r.sampleClass,
    mainIdentity: r.mainIdentity ?? null, trace: r.trace ?? null, samples: r.samples }, 'receipt-report-mismatch');
  assert.equal(plan.schema, r.schema); assert.equal(plan.mode, r.mode);
  assert.deepEqual(plan.sourceBefore, r.sourceBefore, 'plan-source-mismatch');
  assert.deepEqual(plan.workload, r.workload);
  if (r.status === 'collected') {
    assert.equal(plan.execution.profileSha256, r.mainIdentity.profileSha256);
    const startupBytes = await readFile(path.join(directory, 'startup/report.json'));
    const s = JSON.parse(startupBytes);
    assert.equal(sha256(startupBytes), r.startup.sha256, 'startup-sha-mismatch');
    assert(s.eligible && s.conditions.mock && s.conditions.isolated && s.sourceFingerprint.stable);
    assert.equal(s.verdict.pid, r.mainIdentity.pid);
    assert.equal(s.sandbox, plan.execution.sandbox);
    assert(Math.abs(s.processCreatedAtEpochMs - Date.parse(r.mainIdentity.createdAt)) < 2000);
    assert.equal(s.cleanup, r.startup.cleanup);
    assert.equal(s.lazyObservation?.scope, 'anonymous-db-worker-resource-probe');
    assert.equal(s.lazyObservation?.samples, r.samples.length);
  }
  return { ...verifyWorkerReport(r), reportSha256: sha256(bytes), planSha256: sha256(planBytes), receiptsSha256: sha256(receiptBytes) };
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [directory, ...extra] = process.argv.slice(2); assert(directory && !extra.length, 'Expected OUTPUT_DIRECTORY');
  try { console.log(JSON.stringify(await verifyWorkerDirectory(directory))); }
  catch (error) { console.log(JSON.stringify({ readinessPassed: false, fullDesktopAccepted: false, reason: error.message })); process.exitCode = 1; }
}
