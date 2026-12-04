import assert from "node:assert/strict";
import test from "node:test";
import { validateResourceTrial } from "./process-resource-observation.mjs";

function fixture() {
  const report = {
    sessionsPlanned: 1, gatewayMaxActive: 1,
    sessions: [{ id: "session-0", terminal: "completed", closed: true, processExited: true, sdkSessionId: "native-0", processes: [{ pid: 20, role: "task-host" }] }],
    requests: [{ sessionId: "session-0", startedAtMs: 0, finishedAtMs: 2 }],
    denominator: { attempted: 1, completed: 1, failed: 0, timeout: 0, cancelled: 0 },
    resourceSamples: [{ phase: "all-model-requests-held", startedAtMs: 1, endedAtMs: 1.5, processes: [
      { role: "driver-node-host", sessionId: null, pid: 10, createdAt: "host-start", receipt: "sampled",
        cpuSeconds: 1, workingSetBytes: 100, heap: { status: "exposed", usedBytes: 10, totalBytes: 20 } },
      { role: "native-engine-child", sessionId: "session-0", pid: 20, createdAt: "child-start", receipt: "sampled",
        cpuSeconds: 0, workingSetBytes: 200, heap: { status: "not-exposed", usedBytes: null, totalBytes: null } },
    ] }],
  };
  const active = report.resourceSamples[0];
  const before = structuredClone(active);
  before.phase = "before-send"; before.startedAtMs = -1; before.endedAtMs = 0;
  const stream = structuredClone(active);
  stream.phase = "streams-open-at-loopback"; stream.startedAtMs = 1.6; stream.endedAtMs = 1.7;
  stream.sessionEventCounts = [{ id: "session-0", eventTypes: { text: 1 } }];
  const after = structuredClone(active);
  after.phase = "after-terminals"; after.startedAtMs = 2; after.endedAtMs = 2.5;
  report.resourceSamples.push(before, stream, after);
  return report;
}
test("real process resources and an unexposed native heap remain distinct", () => {
  assert.equal(validateResourceTrial(fixture()).receiptsComplete, true);
});
test("missing native PID receipt is rejected", () => {
  const report = fixture();
  report.resourceSamples[0].processes.pop();
  assert(validateResourceTrial(report).issues.includes("native-pid-receipt-missing"));
});
test("unexposed native heap cannot be reported as zero", () => {
  const report = fixture();
  report.resourceSamples[0].processes[1].heap.usedBytes = 0;
  assert(validateResourceTrial(report).issues.includes("native-heap-boundary-invalid"));
});
test("terminal and gateway concurrency receipts are required", () => {
  const report = fixture();
  report.sessions[0].terminal = null;
  delete report.gatewayMaxActive;
  const issues = validateResourceTrial(report).issues;
  assert(issues.includes("terminal-receipt-missing"));
  assert(issues.includes("concurrency-receipt-missing"));
});
test("a completed request needs its finish receipt", () => {
  const report = fixture();
  delete report.requests[0].finishedAtMs;
  assert(validateResourceTrial(report).issues.includes("model-request-receipt-missing"));
});
test("PID identity and CPU counters cannot change between phases", () => {
  const report = fixture();
  const after = structuredClone(report.resourceSamples[0]);
  after.phase = "after-terminals";
  after.startedAtMs = 2;
  after.processes[1].createdAt = "replacement-start";
  report.resourceSamples.push(after);
  assert(validateResourceTrial(report).issues.includes("pid-or-cpu-continuity-invalid"));
});
test("an observed absent process has explicit null resource values", () => {
  const report = fixture();
  const after = structuredClone(report.resourceSamples[0]);
  after.phase = "after-terminals";
  after.startedAtMs = 2;
  after.processes[1].receipt = "not-running";
  after.processes[1].cpuSeconds = 0;
  report.resourceSamples.push(after);
  assert(validateResourceTrial(report).issues.includes("absent-process-value-invalid"));
});
test("explicit failure receipts retain the failed denominator", () => {
  const report = fixture();
  report.sessions[0].terminal = "failed";
  report.denominator.completed = 0;
  report.denominator.failed = 1;
  assert.equal(validateResourceTrial(report).receiptsComplete, true);
});
test("missing exit proof or a zero-filled missing resource fails verification", () => {
  const report = fixture();
  report.sessions[0].processExited = false;
  report.resourceSamples[0].processes[1].receipt = "not-running";
  assert(validateResourceTrial(report).issues.includes("exit-receipt-missing"));
  assert(validateResourceTrial(report).issues.includes("native-pid-receipt-missing"));
});


test("multiple finished HTTP attempts preserve one failed logical session", () => {
  const report = fixture();
  report.sessions[0].terminal = "failed";
  report.denominator.completed = 0;
  report.denominator.failed = 1;
  report.requests.push({ sessionId: "session-0", startedAtMs: 3, finishedAtMs: 4 });
  assert.equal(validateResourceTrial(report).receiptsComplete, true);
});
test("wire overlap must include each declared session during the active sample", () => {
  const report = fixture();
  report.requests[0].startedAtMs = 2;
  assert(validateResourceTrial(report).issues.includes("session-overlap-receipt-missing"));
});

test("native PID must match the production registration receipt", () => {
  const report = fixture();
  report.resourceSamples[0].processes[1].pid = 99;
  assert(validateResourceTrial(report).issues.includes("registered-pid-mismatch"));
});


test("each lifecycle phase requires its resource receipt", () => {
  const report = fixture();
  report.resourceSamples = report.resourceSamples.filter(sample => sample.phase !== "streams-open-at-loopback");
  assert(validateResourceTrial(report).issues.includes("phase-resource-receipt-missing"));
});
test('one denied native RSS field preserves successful CPU, raw samples and logical terminal denominator', () => {
  const report = fixture();
  const proc = report.resourceSamples[0].processes[1];
  proc.cpuSeconds = 0.5; proc.workingSetBytes = null;
  proc.fieldStatus = { cpuSeconds: { available: true, reason: null }, workingSetBytes: { available: false, reason: 'permission-denied' } };
  const verification = validateResourceTrial(report);
  expectPartial(verification);
  function expectPartial(v) {
    assert.equal(v.receiptsComplete, false); // existing strict Windows gate remains strict
    assert.equal(v.resourceCoverage.status, 'partial');
    assert(v.resourceCoverage.missingFields.some(f => f.pid === proc.pid && f.field === 'workingSetBytes' && f.reason === 'permission-denied'));
    assert.equal(v.denominator.completed, 1); assert.equal(v.rawResourceSamplesRetained, 4);
    assert.equal(report.resourceSamples[0].processes[1].cpuSeconds, 0.5);
    assert.equal(JSON.parse(JSON.stringify(report)).resourceSamples.length, 4);
  }
});
test("an open gateway alone cannot prove native streaming", () => {
  const report = fixture();
  report.resourceSamples.find(sample => sample.phase === "streams-open-at-loopback").sessionEventCounts = [];
  assert(validateResourceTrial(report).issues.includes("native-stream-receipt-missing"));
});
