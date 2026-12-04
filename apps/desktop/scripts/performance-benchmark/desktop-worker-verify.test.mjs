/** Unit receipt counterexamples only: synthetic reports do not count as full Desktop samples. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { verifyWorkerReport, verifyWorkerDirectory, sha256 } from './desktop-worker-verify.mjs';
function fixture() {
  const source = Array.from({ length: 11 }, (_, i) => ({ path: `source-${i}`, sha256: 'a'.repeat(64) }));
  const worker = { status: 'available', reason: 'none', threadId: 1, clientEpoch: 2,
    cpuState: 'available', cpuUserMicros: 10, cpuSystemMicros: 2, heapState: 'available',
    heapUsedBytes: 100, heapTotalBytes: 200, workingSetBytes: null, samplingWallMs: 0.2,
    cpuAttribution: 'observed-thread-including-sampling' };
  return { schema: 'cindy-full-desktop-worker-v1', mode: '--run', status: 'collected', sourcesStable: true,
    sourceBefore: source, sourceAfter: structuredClone(source), modelRequestsIssued: 0,
    workload: { mock: true, freshProfile: true, observeMs: 5000, postStopObserveMs: 1500, mutations: false },
    retained: [], retainedAfter: [], sampleClass: 'functional-attempt', fullDesktopSamples: 3,
    denominators: { launchAttempted: 1, launched: 1, guardRejected: 0, recordingAttempted: 1, recordingCompleted: 1,
      accountSwitch: { attempted: 0, observed: null, rejected: 0, status: 'not-exercised' },
      workerRebuild: { attempted: 0, observed: null, rejected: 0, status: 'not-exercised' },
      stop: { attempted: 1, completed: 1, stableArtifacts: 1 } },
    startup: { eligible: true, cleanup: 'stopped' }, mainAbsentAfter: true, newProfileExists: true,
    mainIdentity: { pid: 10, createdAt: '2026-11-23T00:00:00Z', profileSha256: 'b'.repeat(64) },
    trace: { sha256: 'c'.repeat(64), startedAt: 1000, durationMs: 5000, partial: false },
    workerMode: 'worker-thread-observed', identityChanges: { distinctEpochs: 1, distinctThreads: 1 },
    samples: [2000, 3000, 4000].map(at => ({ at, databaseWorker: { ...worker } })) };
}
test('synthetic functional receipt accepts identity but leaves unexercised boundaries explicit', () => {
  const result = verifyWorkerReport(fixture()); assert.equal(result.fullDesktopAccepted, true);
  assert.equal(result.formalBenchmark, false); assert(result.unexercised.includes('account-switch'));
});
test('new export metadata cannot hide a failed point under collected status', () => {
  const r = fixture();
  r.trace.resourceObservation = { partial: false, sourcePointCount: 4, gaps: [{ at: 4500, kind: 'failed', droppedProcesses: 0 }], metadataIssue: null, terminalCounters: null };
  assert.throws(() => verifyWorkerReport(r));
});
test('new complete export metadata must agree with its terminal denominator', () => {
  const r = fixture();
  r.trace.resourceObservation = { partial: false, sourcePointCount: 3, gaps: [], metadataIssue: null,
    terminalCounters: { attempted: 3, sampled: 3, failed: 0, skippedBusy: 0, droppedProcesses: 0, inFlightAtStop: 0 } };
  assert(verifyWorkerReport(r).fullDesktopAccepted);
  r.trace.resourceObservation.terminalCounters.inFlightAtStop = 1;
  assert.throws(() => verifyWorkerReport(r));
});
test('preparation and guard never become full Desktop samples', () => {
  for (const status of ['dry-run', 'guard-rejected']) {
    const r = fixture(); Object.assign(r, { mode: status === 'dry-run' ? '--dry-run' : '--guard-check',
      status, sampleClass: 'preparation', samples: [], fullDesktopSamples: 0, newProfileExists: false, mainAbsentAfter: null });
    Object.assign(r.denominators, { launchAttempted: 0, launched: 0, recordingAttempted: 0, recordingCompleted: 0,
      guardRejected: status === 'dry-run' ? 0 : 1, stop: { attempted: 0, completed: 0, stableArtifacts: 0 } });
    delete r.mainIdentity; delete r.trace; delete r.startup;
    if (status === 'guard-rejected') { r.error = 'checkout-dev-already-running'; r.retained = [{ pid: 20, createdAt: 'x' }]; r.retainedAfter = [{ ...r.retained[0], sameIdentity: true }]; }
    assert.equal(verifyWorkerReport(r).fullDesktopAccepted, false);
    r.fullDesktopSamples = 1; assert.throws(() => verifyWorkerReport(r));
  }
});
for (const [name, mutate] of [
  ['stale client epoch', r => { r.samples[1].databaseWorker.clientEpoch++; }],
  ['rebuilt thread', r => { r.samples[1].databaseWorker.threadId++; }],
  ['regressed CPU', r => { r.samples[1].databaseWorker.cpuUserMicros = 1; }],
  ['Main RSS substituted', r => { r.samples[0].databaseWorker.workingSetBytes = 1000; }],
  ['private field', r => { r.samples[0].databaseWorker.userId = 'PRIVATE'; }],
  ['late write', r => { r.denominators.stop.stableArtifacts = 0; }],
  ['exit unconfirmed', r => { r.mainAbsentAfter = false; }],
  ['unexercised switch overstated', r => { r.denominators.accountSwitch.status = 'passed'; }],
  ['source drift', r => { r.sourceAfter[0].sha256 = 'd'.repeat(64); }],
  ['missing metric masked', r => { r.samples[0].databaseWorker.cpuUserMicros = null; }],
  ['outside recording', r => { r.samples[2].at = 7000; }],
]) test(`rejects ${name}`, () => { const r = fixture(); mutate(r); assert.throws(() => verifyWorkerReport(r)); });
test('unsupported getters remain null and do not claim CPU/heap availability', () => {
  const r = fixture(); for (const { databaseWorker: w } of r.samples) Object.assign(w, { status: 'unknown', reason: 'unsupported',
    cpuState: 'unsupported', cpuUserMicros: null, cpuSystemMicros: null,
    heapState: 'unsupported', heapUsedBytes: null, heapTotalBytes: null });
  assert.deepEqual(verifyWorkerReport(r).resourceFields, { cpuAvailable: false, heapAvailable: false });
});
test('directory verification binds plan and receipt SHA; remains read-only', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cindy-worker-verifier-'));
  const save = (name, value) => writeFile(path.join(directory, name), JSON.stringify(value));
  try {
    const r = fixture(); Object.assign(r, { mode: '--dry-run', status: 'dry-run', sampleClass: 'preparation',
      samples: [], fullDesktopSamples: 0, newProfileExists: false, mainAbsentAfter: null });
    Object.assign(r.denominators, { launchAttempted: 0, launched: 0, recordingAttempted: 0, recordingCompleted: 0,
      stop: { attempted: 0, completed: 0, stableArtifacts: 0 } });
    delete r.mainIdentity; delete r.trace; delete r.startup;
    const receipts = { schema: 'cindy-db-worker-receipts-v1', sampleClass: r.sampleClass, mainIdentity: null,
      trace: null, samples: r.samples };
    await save('worker-receipts.json', receipts); r.receiptsSha256 = sha256(await readFile(path.join(directory, 'worker-receipts.json')));
    const plan = { schema: r.schema, mode: r.mode, sourceBefore: r.sourceBefore, workload: r.workload };
    await save('report.json', r); await save('plan.json', plan);
    const before = await readFile(path.join(directory, 'report.json'));
    assert.equal((await verifyWorkerDirectory(directory)).fullDesktopAccepted, false);
    assert.deepEqual(await readFile(path.join(directory, 'report.json')), before);
    receipts.samples.push({ at: 1 }); await save('worker-receipts.json', receipts);
    await assert.rejects(verifyWorkerDirectory(directory), /receipt-sha-mismatch/);
    receipts.samples.pop(); await save('worker-receipts.json', receipts);
    plan.sourceBefore = []; await save('plan.json', plan);
    await assert.rejects(verifyWorkerDirectory(directory), /plan-source-mismatch/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test('synthetic startup artifact cannot substitute a different Main or sandbox', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cindy-worker-startup-verifier-'));
  const save = (name, value) => writeFile(path.join(directory, name), JSON.stringify(value));
  try {
    await mkdir(path.join(directory, 'startup'));
    const r = fixture(), startup = { eligible: true, conditions: { mock: true, isolated: true },
      sourceFingerprint: { stable: true }, verdict: { pid: r.mainIdentity.pid }, sandbox: 'synthetic',
      processCreatedAtEpochMs: Date.parse(r.mainIdentity.createdAt), cleanup: 'stopped',
      lazyObservation: { scope: 'anonymous-db-worker-resource-probe', samples: 3 } };
    const receipts = { schema: 'cindy-db-worker-receipts-v1', sampleClass: r.sampleClass,
      mainIdentity: r.mainIdentity, trace: r.trace, samples: r.samples };
    await save('worker-receipts.json', receipts); r.receiptsSha256 = sha256(await readFile(path.join(directory, 'worker-receipts.json')));
    await save('startup/report.json', startup); r.startup.sha256 = sha256(await readFile(path.join(directory, 'startup/report.json')));
    await save('plan.json', { schema: r.schema, mode: r.mode, sourceBefore: r.sourceBefore, workload: r.workload,
      execution: { profileSha256: r.mainIdentity.profileSha256, sandbox: 'synthetic' } });
    await save('report.json', r); assert.equal((await verifyWorkerDirectory(directory)).fullDesktopAccepted, true);
    startup.verdict.pid++; await save('startup/report.json', startup);
    await assert.rejects(verifyWorkerDirectory(directory), /startup-sha-mismatch/);
    r.startup.sha256 = sha256(await readFile(path.join(directory, 'startup/report.json'))); await save('report.json', r);
    await assert.rejects(verifyWorkerDirectory(directory));
  } finally { await rm(directory, { recursive: true, force: true }); }
});
