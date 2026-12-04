import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { parseJournal, verifyReceipts } from "./resource-soak-verify.mjs";
import { sampleRecovery } from './resource-soak-sampling.mjs';

// Regression: a timer wakes at 29999 ms; taking that sample crosses 30000 ms.
// Verify the driver records an actual post-deadline sample, without rounding up.
// Unit tier, injected monotonic clock; no real waits or Electron process.
test('recovery sampling includes the deadline even when sampling crosses it', async () => {
  let now = 0; const samples = [];
  const elapsed = await sampleRecovery({durationMs:30000,sampleMs:60000,now:()=>now,
    stopped:()=>false,wait:async ms=>{now+=Math.max(0,ms-1);},
    sample:async(phase,plannedMs)=>{samples.push({phase,plannedMs});now+=6;}});
  assert.equal(samples.at(-1).phase,'idle-end');
  assert.ok(samples.at(-1).plannedMs>=30000);
  assert.ok(elapsed>=30000);
  assert.ok(samples.some(s=>s.phase==='idle' && s.plannedMs<30000));
});
test('stopped recovery never produces a completed end boundary', async () => {
  let now=0,stopped=false;const samples=[];
  await sampleRecovery({durationMs:30000,sampleMs:10000,now:()=>now,stopped:()=>stopped,
    wait:async ms=>{now+=ms;stopped=true;},sample:async phase=>samples.push(phase)});
  assert.ok(!samples.includes('idle-end'));
});

function fixture() {
  const sample = index => ({
    phase: index ? "active-end" : "active-start", atMs: index * 1000,
    processes: ["main", "renderer"].map((role, i) => ({
      role, pid: i + 10, createdAt: 1, cpuSeconds: index * (i + 1) / 100,
      workingSetKB: 100, cpuPercentOneCore: index ? i + 1 : null,
    })),
    mainHeap: { usedBytes: 10, totalBytes: 20 }, rendererHeap: { usedBytes: 30, totalBytes: 40 },
    worker: { status: "not-present", targets: [], workingSetKB: null, cpuSeconds: null, heapBytes: null },
    hidden: true, offscreen: true,
  });
  const samples = [sample(0), sample(1)];
  const cycles = [{ index: 1, status: "completed", durationMs: 50 }];
  const denominator = { attempted: 1, completed: 1, timeout: 0, failed: 0 };
  const report = { mainPid: 10, mainIdentity: { pid: 10, createdAt: 1, userData: path.resolve('synthetic-fixture/runtime/profile') }, status: "completed", cycles, samples, operationDenominator: denominator,
    options: { out: path.resolve('synthetic-fixture'), durationMs: 1000, recoveryMs: 0, sampleMs: 1000 }, activeElapsedMs: 1000, recoveryElapsedMs: 0,
    closed: true, mainExited: true, runtimeInputsStable: true };
  const records = [
    { type: "start", data: {} }, { type: "sample", data: samples[0] },
    { type: "cycle-start", data: { index: 1 } }, { type: "cycle", data: cycles[0] },
    { type: "sample", data: samples[1] }, { type: "end", data: { status: "completed", denominator, closed: true } },
  ].map((record, i) => ({ sequence: i + 1, ...record }));
  return { report, journal: { records, truncated: false } };
}
function removeReceipt(data, type) {
  data.journal.records = data.journal.records.filter(record => record.type !== type)
    .map((record, index) => ({ ...record, sequence: index + 1 }));
}

test("complete receipts include explicit absent Worker resources", () => {
  const { report, journal } = fixture();
  const result = verifyReceipts(report, journal);
  assert.equal(result.receiptsComplete, true);
  assert.equal(result.eligibleCompletedSoak, true);
});
test("missing operation receipt is rejected despite a completed final report", () => {
  const data = fixture();
  removeReceipt(data, "cycle");
  assert(verifyReceipts(data.report, data.journal).issues.includes("cycle-receipt-missing"));
});
test("missing resource receipt and terminal receipt are preserved as gaps", () => {
  const data = fixture();
  removeReceipt(data, "sample");
  removeReceipt(data, "end");
  const result = verifyReceipts(data.report, data.journal);
  assert(result.issues.includes("sample-receipt-mismatch"));
  assert(result.issues.includes("end-receipt-missing"));
  assert.equal(result.eligibleCompletedSoak, false);
});
test("truncated journal retains preceding records and refuses completion", () => {
  const { report, journal } = fixture();
  const parsed = parseJournal(journal.records.map(record => JSON.stringify(record)).join("\n") + '\n{"sequence":7');
  assert.equal(parsed.records.length, 6);
  assert.equal(parsed.truncated, true);
  assert(verifyReceipts(report, parsed).issues.includes("truncated-journal"));
});
test("PID replacement and absent heap receipts are rejected", () => {
  const { report, journal } = fixture();
  report.samples[1].processes[0].pid = 99;
  delete report.samples[1].rendererHeap;
  const result = verifyReceipts(report, journal);
  assert(result.issues.includes("process-identity-changed"));
  assert(result.issues.includes("heap-receipt-missing"));
});
test("missing duration cannot make a completed report eligible", () => {
  const { report, journal } = fixture();
  delete report.activeElapsedMs;
  assert(verifyReceipts(report, journal).issues.includes("duration-incomplete"));
});
test("explicit stop receipts remain complete with a stopped outcome", () => {
  const { report, journal } = fixture();
  report.status = "stopped";
  report.stopSignal = "configured-stop";
  journal.records.at(-1).data.status = "stopped";
  const result = verifyReceipts(report, journal);
  assert.equal(result.receiptsComplete, true);
  assert.equal(result.eligibleCompletedSoak, false);
});
test("failed reports require an explicit failure receipt", () => {
  const { report, journal } = fixture();
  report.status = "failed";
  journal.records.at(-1).data.status = "failed";
  assert(verifyReceipts(report, journal).issues.includes("failure-receipt-missing"));
});

test("missing Worker receipt is rejected", () => {
  const { report, journal } = fixture();
  delete report.samples[1].worker;
  assert(verifyReceipts(report, journal).issues.includes("worker-receipt-missing"));
});
test("absent Worker resources must retain explicit null values", () => {
  const { report, journal } = fixture();
  report.samples[1].worker.workingSetKB = 0;
  assert(verifyReceipts(report, journal).issues.includes("worker-absence-invalid"));
});


test("minute gaps are rejected when the same receipt is absent from both files", () => {
  const { report, journal } = fixture();
  report.options.durationMs = 120000;
  report.options.sampleMs = 60000;
  report.activeElapsedMs = 120000;
  report.samples[1].atMs = 120000;
  assert(verifyReceipts(report, journal).issues.includes("sampling-continuity-gap"));
});
test("completed runs require active boundary receipts", () => {
  const { report, journal } = fixture();
  report.samples[0].phase = "active";
  assert(verifyReceipts(report, journal).issues.includes("active-boundary-receipt-missing"));
});

// Test value: verifyReceipts must reject a completed run whose exit PID is not its sampled Main.
// Real bug: Electron launcher PID differs from app.evaluate process.pid; old checks only compared samples.
// Missing coverage: existing PID-replacement test changed samples, never the report/exit binding.
// Minimal input: stable sampled Main 10, report or exit PID 99. Tier: unit; 14 tests ran in 61 ms.
test("launcher exit cannot stand in for observed Main identity", () => {
  const { report, journal } = fixture();
  report.mainPid = 99;
  const result = verifyReceipts(report, journal);
  assert(result.issues.includes('report-main-pid-mismatch'));
  assert.equal(result.eligibleCompletedSoak, false);
});
test("exit receipt must bind the same observed Main", () => {
  const { report, journal } = fixture();
  report.exitIdentity = { mainPid: 99, mainExited: true };
  assert(verifyReceipts(report, journal).issues.includes('exit-identity-mismatch'));
});

// Remaining gap: top-level PID could match while realm/profile metadata referred to another instance.
// Minimal input changes one realm identity field; public verifyReceipts must refuse eligibility (unit tier).
for (const [field, value, issue] of [
  ['pid', 99, 'main-realm-identity-mismatch'],
  ['userData', path.resolve('other-profile'), 'main-profile-identity-mismatch'],
  ['createdAt', 2, 'main-realm-created-at-mismatch'],
]) test(`realm ${field} must match the sampled Main/profile`, () => {
  const { report, journal } = fixture();
  report.mainIdentity[field] = value;
  const result = verifyReceipts(report, journal);
  assert(result.issues.includes(issue));
  assert.equal(result.eligibleCompletedSoak, false);
});
