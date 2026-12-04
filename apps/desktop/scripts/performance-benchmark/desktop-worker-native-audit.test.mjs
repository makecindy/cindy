/** Unit archive-audit counterexamples. No Desktop launch, old profile write or new resource sample. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { auditCapturedNativeTrace, sha } from './desktop-worker-native-audit.mjs';
function fixture() {
  const worker = { threadId: 2, clientEpoch: 1, cpuUserMicros: 10, cpuSystemMicros: 20, heapUsedBytes: 30, heapTotalBytes: 40, workingSetBytes: null };
  const native = { mode: 'performance', scope: 'local-desktop', reportId: 'GLOBAL-TEST', startedAt: 1000, durationMs: 5000, partial: false,
    samples: [2000, 3000, 4000].map(at => ({ at, databaseWorker: { ...worker }, processes: [{ pid: 10, type: 'Browser' }] })) };
  const bytes = () => Buffer.from(JSON.stringify(native));
  const collected = { mainIdentity: { pid: 10 }, trace: { reportId: native.reportId, startedAt: 1000, durationMs: 5000, partial: false, sha256: sha(bytes()) },
    samples: native.samples.map(s => ({ at: s.at, databaseWorker: { ...worker } })) };
  return { native, bytes, collected };
}
test('audits real point identity while leaving missing historical terminal denominator unknown', () => {
  const f = fixture(), result = auditCapturedNativeTrace(f.collected, f.bytes());
  assert.equal(result.exportedPointsVerified, 3); assert(result.mainPidInEveryNativePoint);
  assert.equal(result.terminalDenominator.status, 'unavailable'); assert.equal(result.terminalDenominator.counts, null);
});
test('field order alone is not a mismatch', () => {
  const f = fixture(); f.collected.samples = f.collected.samples.map(s => ({ at: s.at, databaseWorker: Object.fromEntries(Object.entries(s.databaseWorker).reverse()) }));
  assert.equal(auditCapturedNativeTrace(f.collected, f.bytes()).exportedPointsVerified, 3);
});
test('rejects source hash substitution and a changed exported numeric point', () => {
  const f = fixture(); f.collected.trace.sha256 = '0'.repeat(64); assert.throws(() => auditCapturedNativeTrace(f.collected, f.bytes()), /native-trace-sha-mismatch/);
  f.collected.trace.sha256 = sha(f.bytes()); f.collected.samples[0].databaseWorker.cpuUserMicros = 99;
  assert.throws(() => auditCapturedNativeTrace(f.collected, f.bytes()), /exported-worker-points-mismatch/);
});
test('rejects missing native Main even when exported Worker values agree', () => {
  const f = fixture(); f.native.samples[1].processes[0].pid = 99; f.collected.trace.sha256 = sha(f.bytes());
  assert.throws(() => auditCapturedNativeTrace(f.collected, f.bytes()), /native-main-pid-missing/);
});
test('binds recording identity and explicit terminal counts', () => {
  const f = fixture(); f.native.resourceCapture = { attempted: 3, sampled: 3, failed: 0, skippedBusy: 0, droppedProcesses: 0, inFlightAtStop: 0 };
  f.collected.trace.sha256 = sha(f.bytes()); assert.equal(auditCapturedNativeTrace(f.collected, f.bytes()).terminalDenominator.status, 'available');
  f.native.resourceCapture.attempted = 4; f.collected.trace.sha256 = sha(f.bytes());
  assert.throws(() => auditCapturedNativeTrace(f.collected, f.bytes()), /native-resource-counter-denominator-mismatch/);
});
test('rejects native pending loss disguised by partial=false', () => {
  const f = fixture(); f.native.resourceCapture = { attempted: 4, sampled: 3, failed: 0, skippedBusy: 0, droppedProcesses: 0, inFlightAtStop: 1 };
  f.collected.trace.sha256 = sha(f.bytes());
  assert.throws(() => auditCapturedNativeTrace(f.collected, f.bytes()), /native-loss-without-partial/);
});
