// Unit tier: supplemental adapter contract. Pure numeric fixtures; no OS/apps.
// Protect missing-data boundaries: direct endpoints, incarnation identity,
// native Electron role evidence, unknown/absent resources, signed growth.
import test from 'node:test';
import assert from 'node:assert/strict';
import { projectMissing } from './report-missing-resource.mjs';
const sha = 'a'.repeat(64);
function project(x) {
  const rows = [];
  const identified = projectMissing(x, sha, (id, data, pointer, metadata, run, eligible) =>
    rows.push({ id, data, pointer, metadata, run, eligible }),
  );
  return { identified, rows };
}
const p = (role = 'main', pid = 1, cpu = 1, createdAt = 'birth') => ({
  role,
  pid,
  cpuSeconds: cpu,
  createdAt,
  workingSetBytes: 1048576,
});
test('S6 readable spans direct method start through successful child read including gap', () => {
  const x = {
    schema: 'cindy-s6-fork-first-turn',
    engine: 'codex',
    passed: true,
    cleanupSucceeded: true,
    processesExited: true,
    sourceBefore: { a: sha },
    sourceAfter: { a: sha },
    denominator: { forkAttempts: 1, failed: 0, timeouts: 0 },
    identity: { sourceSdkSessionId: 'source', childSdkSessionId: 'child' },
    phases: [
      { phase: 'clone-method-return', startedAtMs: 10, endedAtMs: 20, childSdkSessionId: 'child' },
      { phase: 'child-history-first-read', startedAtMs: 25, endedAtMs: 30, bytes: 100 },
    ],
  };
  const rows = project(x).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'F3.readable');
  assert.equal(rows[0].data.median, 20);
  assert.equal(rows[0].run, sha);
  assert.equal(rows[0].data.unit, 'ms');
  for (const mutate of [
    (r) => (r.phases[0].childSdkSessionId = 'wrong'),
    (r) => (r.phases[1].endedAtMs = 24),
    (r) => (r.cleanupSucceeded = false),
    (r) => (r.sourceAfter.a = 'changed'),
  ]) {
    const bad = structuredClone(x);
    mutate(bad);
    assert.equal(project(bad).rows.length, 0);
  }
  assert.equal(project({ kind: 'measured', forkCallMs: 10, childReadMs: 2 }).rows.length, 0);
});
test('active soak CPU uses same PID birth and one-core percent; no inventory counters synthesized', () => {
  const x = {
    schema: 'cindy-resource-soak',
    status: 'completed',
    runtimeInputsStable: true,
    closed: true,
    mainExited: true,
    mainPid: 1,
    mainIdentity: { pid: 1 },
    exitIdentity: { mainPid: 1 },
    samples: [
      {
        phase: 'active-start',
        atMs: 0,
        processes: [p('main', 1, 0), p('renderer', 2, 0)],
        processInventory: [{ pid: 3, type: 'GPU' }],
      },
      { phase: 'active-end', atMs: 1000, processes: [p('main', 1, 1), p('renderer', 2, 2)] },
    ],
  };
  const rows = project(x).rows;
  assert.equal(rows.find((r) => r.id === 'H2.cpu').data.median, 300);
  assert.equal(rows.find((r) => r.id === 'H2.main').data.median, 100);
  assert(!rows.some((r) => r.id === 'H2.gpu'));
  x.samples[1].processes[0].createdAt = 'reused';
  assert(!project(x).rows.some((r) => r.id === 'H2.main' || r.id === 'H2.cpu'));
});
test('login idle is an explicitly scoped subset and absence does not become GPU zero', () => {
  const x = {
    schema: 'cindy-h1-owned-login-idle',
    status: 'completed',
    eligible: true,
    uiActionsIssued: 0,
    modelRequestsIssued: 0,
    restartIssued: 0,
    samples: [
      { resource: { startedAtMs: 0, endedAtMs: 2, processes: [p('main', 1, 0)] } },
      { resource: { startedAtMs: 1000, endedAtMs: 1002, processes: [p('main', 1, 0.1)] } },
    ],
  };
  const rows = project(x).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'H1.cpu');
  assert.equal(rows[0].data.median, 10);
  assert.match(rows[0].metadata.scope, /subset/);
  x.uiActionsIssued = 1;
  assert.equal(project(x).rows.length, 0);
  x.uiActionsIssued = 0;
  x.restartIssued = false;
  assert.equal(project(x).rows.length, 1);
});
test('native engine children are not Electron other; missing group wall endpoints never reconstructed from duration maximum', () => {
  const x = {
    schema: 'cindy-engine-resource-concurrency',
    passed: true,
    sessions: [{ sendToTerminalMs: 10 }],
    resourceSamples: [{ processes: [{ ...p('native-engine-child'), receipt: 'sampled' }] }],
  };
  assert.equal(project(x).identified, true);
  assert.deepEqual(project(x).rows, []);
  assert.equal(
    project({ schema: 'cindy-h6-physical-io-readiness-v1', logicalBytes: 100 }).rows.length,
    0,
  );
});
test('future explicit group clock accepts shared direct endpoints, rejects mismatched latest terminal', () => {
  const x = {
    schema: 'cindy-engine-resource-concurrency',
    passed: true,
    sessionsPlanned: 2,
    groupObservation: { clock: 'parent-performance-now', startedAtMs: 100, endedAtMs: 200 },
    sessions: [
      {
        terminalAtMs: 190,
        terminalObservation: 'direct-product-terminal',
        terminalSource: 'done',
        closed: true,
        processExited: true,
      },
      {
        terminalAtMs: 200,
        terminalObservation: 'direct-product-terminal',
        terminalSource: 'done',
        closed: true,
        processExited: true,
      },
    ],
  };
  assert.equal(project(x).rows.find((r) => r.id === 'I4.wall').data.median, 100);
  x.groupObservation.endedAtMs = 201;
  assert.equal(project(x).rows.length, 0);
});
const role = (nativeType, role, pid = 1, cpu = 0, memory = 1048576) => ({
  ...p(role, pid, cpu),
  nativeType,
  workingSetBytes: memory,
});
const fixture = () => ({
  schema: 'cindy-resource-role-fixture-v1',
  status: 'completed',
  sourceStable: true,
  externalRequests: 0,
  exit: { code: 0 },
  cleanup: { mainExited: true, allObservedExited: true },
  samples: [
    {
      phase: 'idle',
      atMs: 0,
      processes: [role('GPU', 'gpu', 1, 0), role('Utility', 'utility', 2, 0)],
    },
    {
      phase: 'idle',
      atMs: 1000,
      processes: [role('GPU', 'gpu', 1, 0.1), role('Utility', 'utility', 2, 0.02)],
    },
    {
      phase: 'active',
      atMs: 2000,
      processes: [role('GPU', 'gpu', 1, 0.1), role('Utility', 'utility', 2, 0.02)],
    },
    {
      phase: 'active',
      atMs: 3000,
      processes: [role('GPU', 'gpu', 1, 0.3), role('Utility', 'utility', 2, 0.03)],
    },
  ],
});
test('working set uses matched native role and complete PID lifetime; signed growth survives', () => {
  const x=fixture();
  x.sourceBefore=x.sourceAfter='d'.repeat(64);
  x.samples[0].processes[0].workingSetBytes=3*1048576;
  x.samples[1].processes[0].workingSetBytes=1048576;
  let rows=project(x).rows;
  assert.equal(rows.find(r=>r.id==='H3.gpu').data.median,2);
  assert.equal(rows.find(r=>r.id==='H4.gpu').data.median,-2);
  x.samples[1].processes[0].createdAt+=1;
  rows=project(x).rows;
  assert(!rows.some(r=>r.id==='H4.gpu' && r.data.median<0));
});
test('real Electron type zero CPU is valid, absent other remains missing', () => {
  const x = fixture();
  x.samples[1].processes[0].cpuSeconds = 0;
  const rows = project(x).rows;
  assert.equal(rows.find((r) => r.id === 'H1.gpu').data.median, 0);
  assert(Math.abs(rows.find((r) => r.id === 'H2.gpu').data.median - 20) < 1e-12);
  assert(!rows.some((r) => r.id.endsWith('.other')));
});
test('unknown or mismatched Electron classification cannot manufacture other/gpu measurements', () => {
  for (const nativeType of ['unknown', 'native-engine-child', null, 'Arbitrary']) {
    const x = fixture();
    for (const s of x.samples) s.processes = [role(nativeType, 'other')];
    assert.equal(project(x).rows.length, 0);
  }
  const x = fixture();
  for (const s of x.samples) s.processes = [role('Utility', 'gpu')];
  assert.equal(project(x).rows.length, 0);
});
test('positive documented other type allows signed same-incarnation growth, reused PID excluded', () => {
  const x = fixture();
  x.samples = x.samples.filter((s) => s.phase === 'active');
  x.samples[0].processes = [role('Sandbox helper', 'other', 3, 0, 2 * 1048576)];
  x.samples[1].processes = [role('Sandbox helper', 'other', 3, 0.1, 1048576)];
  Object.assign(x,{mainPid:42,sourceBefore:sha,sourceAfter:sha});
  for(const s of x.samples) {
    s.processes[0].createdAt=1000;
    s.processes.push({...role('Browser','main',42,0),createdAt:800});
  }
  assert.equal(project(x).rows.find((r) => r.id === 'H4.other').data.median, -1);
  x.samples[1].processes[0].createdAt = 'reused';
  assert(!project(x).rows.some((r) => r.id === 'H4.other'));
});
test('failed fixture and invalid SHA never emit; all callback values stay numeric and contextual', () => {
  const x = fixture();
  x.status = 'failed';
  assert.equal(project(x).rows.length, 0);
  assert.equal(
    projectMissing(fixture(), 'no-sha', () => assert.fail()),
    false,
  );
  for (const r of project(fixture()).rows) {
    assert.equal(r.data.unit, 'percent');
    assert(Number.isFinite(r.data.median));
    assert(r.pointer.startsWith('/'));
    assert.equal(r.eligible, true);
  }
});
