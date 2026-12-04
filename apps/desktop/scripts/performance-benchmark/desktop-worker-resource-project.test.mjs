/** Unit collector regression: failed diagnostic ticks must not erase already valid Worker points. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { projectNativeWorkerResources } from './desktop-worker-resource-project.mjs';
const worker = () => ({ status: 'available', reason: 'none', threadId: 2, clientEpoch: 1, cpuState: 'available', cpuUserMicros: 10,
  cpuSystemMicros: 2, heapState: 'available', heapUsedBytes: 100, heapTotalBytes: 200, workingSetBytes: null,
  samplingWallMs: 0.2, cpuAttribution: 'observed-thread-including-sampling' });
const good = at => ({ at, databaseWorker: worker() });
test('legacy nominal points retain their values and missing terminal counters stay null', () => {
  const result = projectNativeWorkerResources({ partial: false, samples: [good(1000)] });
  assert.deepEqual(result.samples, [good(1000)]); assert.equal(result.partial, false); assert.equal(result.terminalCounters, null);
});
for (const status of ['failed', 'skipped-busy']) test(`one successful point survives one ${status} receipt`, () => {
  const result = projectNativeWorkerResources({ partial: true, samples: [good(1000), { at: 2000, processes: [], resourceQuality: { status, droppedProcesses: 0 } }] });
  assert.deepEqual(result.samples, [good(1000)]); assert.equal(result.sourcePointCount, 2); assert.equal(result.gaps.length, 1);
  assert.equal(result.gaps[0].kind, status); assert.equal(result.partial, true);
});
test('one malformed/private Worker receipt does not erase a valid point or echo arbitrary strings', () => {
  const bad = good(2000); bad.databaseWorker.userId = 'PRIVATE';
  const result = projectNativeWorkerResources({ partial: false, samples: [good(1000), bad] });
  assert.equal(result.samples.length, 1); assert.equal(result.partial, true); assert.equal(result.gaps[0].kind, 'invalid-worker-observation');
  assert(!JSON.stringify(result).includes('PRIVATE'));
});
test('process-list truncation retains Worker values and records its separate count', () => {
  const point = { ...good(2000), resourceQuality: { status: 'sampled', droppedProcesses: 3 } };
  const result = projectNativeWorkerResources({ partial: false, samples: [good(1000), point] });
  assert.equal(result.samples.length, 2); assert.equal(result.gaps[0].kind, 'process-limit');
  assert.equal(result.gaps[0].droppedProcesses, 3); assert.equal(result.partial, true);
});
test('pending-stop terminal loss makes the export partial without inventing a point', () => {
  const c = { attempted: 2, sampled: 1, failed: 0, skippedBusy: 0, droppedProcesses: 0, inFlightAtStop: 1 };
  const result = projectNativeWorkerResources({ partial: true, samples: [good(1000)], resourceCapture: c });
  assert.equal(result.samples.length, 1); assert.deepEqual(result.terminalCounters, c); assert.equal(result.partial, true);
});
test('invalid terminal metadata is anonymous and cannot upgrade to complete', () => {
  const result = projectNativeWorkerResources({ partial: false, samples: [good(1000)], resourceCapture: { attempted: 'PRIVATE' } });
  assert.equal(result.samples.length, 1); assert.equal(result.partial, true); assert.equal(result.metadataIssue, 'invalid-terminal-resource-counters');
  assert(!JSON.stringify(result).includes('PRIVATE'));
});
test('timeout fields remain explicit null observations', () => {
  const w = { ...worker(), status: 'unknown', reason: 'timeout', threadId: null, cpuState: 'timeout', heapState: 'timeout',
    cpuUserMicros: null, cpuSystemMicros: null, heapUsedBytes: null, heapTotalBytes: null };
  const result = projectNativeWorkerResources({ partial: false, samples: [{ at: 1000, databaseWorker: w }] });
  assert.equal(result.samples[0].databaseWorker.reason, 'timeout'); assert.equal(result.samples[0].databaseWorker.cpuUserMicros, null);
});
