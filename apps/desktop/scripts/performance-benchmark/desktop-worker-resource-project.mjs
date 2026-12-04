/** Anonymous Worker export projection, extracted from the existing Desktop collector. */
import assert from 'node:assert/strict';
const number = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const fields = ['status', 'reason', 'threadId', 'clientEpoch', 'cpuState', 'cpuUserMicros', 'cpuSystemMicros',
  'heapState', 'heapUsedBytes', 'heapTotalBytes', 'workingSetBytes', 'samplingWallMs', 'cpuAttribution'];
function project(value) {
  assert(value && Object.keys(value).every(k => fields.includes(k)), 'unexpected-worker-field');
  for (const key of ['threadId', 'clientEpoch', 'cpuUserMicros', 'cpuSystemMicros', 'heapUsedBytes', 'heapTotalBytes'])
    assert(value[key] === null || number(value[key]), 'invalid-worker-number');
  assert(value.workingSetBytes === null && number(value.samplingWallMs), 'invalid-worker-resource');
  for (const key of ['threadId', 'clientEpoch']) assert(value[key] === null || Number.isSafeInteger(value[key]), 'invalid-worker-identity');
  assert(['available', 'unknown'].includes(value.status) && ['none', 'partial', 'no-worker', 'unsupported', 'failed', 'timeout', 'stale'].includes(value.reason));
  assert(['available', 'unsupported', 'failed', 'timeout'].includes(value.cpuState) && ['available', 'unsupported', 'failed', 'timeout'].includes(value.heapState));
  assert.equal(value.cpuAttribution, 'observed-thread-including-sampling');
  return Object.fromEntries(fields.map(key => [key, value[key]]));
}
export function projectNativeWorkerResources(trace) {
  const samples = [], gaps = [], points = Array.isArray(trace.samples) ? trace.samples : [];
  let metadataIssue = Array.isArray(trace.samples) ? null : 'invalid-native-samples';
  for (const point of points) {
    const at = number(point?.at) ? point.at : null;
    if (at === null) { gaps.push({ at: null, kind: 'invalid-point-time', droppedProcesses: 0 }); continue; }
    const q = point.resourceQuality;
    if (q && (!['sampled', 'failed', 'skipped-busy'].includes(q.status) || !Number.isSafeInteger(q.droppedProcesses) || q.droppedProcesses < 0)) {
      gaps.push({ at, kind: 'invalid-resource-quality', droppedProcesses: 0 }); continue;
    }
    if (q && q.status !== 'sampled') { gaps.push({ at, kind: q.status, droppedProcesses: q.droppedProcesses }); continue; }
    if (q?.droppedProcesses) gaps.push({ at, kind: 'process-limit', droppedProcesses: q.droppedProcesses });
    try { samples.push({ at, databaseWorker: project(point.databaseWorker) }); }
    catch { gaps.push({ at, kind: 'invalid-worker-observation', droppedProcesses: 0 }); }
  }
  let terminalCounters = null;
  if (trace.resourceCapture) {
    const c = trace.resourceCapture, keys = ['attempted', 'sampled', 'failed', 'skippedBusy', 'droppedProcesses', 'inFlightAtStop'];
    if (keys.every(k => Number.isSafeInteger(c[k]) && c[k] >= 0) && c.attempted === c.sampled + c.failed + c.skippedBusy + c.inFlightAtStop)
      terminalCounters = Object.fromEntries(keys.map(k => [k, c[k]]));
    else metadataIssue = 'invalid-terminal-resource-counters';
  }
  return { samples, sourcePointCount: points.length, gaps, terminalCounters, metadataIssue,
    partial: !!trace.partial || gaps.length > 0 || metadataIssue !== null || !!(terminalCounters &&
      terminalCounters.failed + terminalCounters.skippedBusy + terminalCounters.droppedProcesses + terminalCounters.inFlightAtStop > 0) };
}
