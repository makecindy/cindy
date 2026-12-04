// Unit tier: protect H5 provenance/partial-report contract, absent from legacy card
// tests. Minimal counterexamples: callback throw, wrong generation, PID reuse,
// query straddling a call, and one denied field. No real model/process/OS queries.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createObservationBridge } from './h5-observation-hook.mjs';
import { createObservation, summarizeNativeH5 } from './h5-native-observation.mjs';
import { verifyNativeH5 } from './h5-native-verify.mjs';
import { createHeldProtocol } from './h5-held-stdio.mjs';
import { verifyHeldH5 } from './h5-held-verify.mjs';
import { clockEnvelope, bufferCoverage } from './windows-working-set-buffer.mjs';
import { mapBufferedRows, verifyHighFrequency } from './h5-highfreq-observation.mjs';

test('hook only exposes whitelisted immutable metadata, and preserves FIFO despite async callbacks', async () => {
  const seen = []; let release;
  const gate = new Promise(resolve => { release = resolve; });
  const bridge = await createObservationBridge(() => ({ async onStage(e) {
    if (e.stage === 'register') await gate;
    seen.push(e);
  } }), { engine: 'codex' });
  const first = bridge.emit('register', { pid: 7, role: 'task-host', fullText: 'PRIVATE', apiKey: 'SECRET' });
  const second = bridge.emit('before-send', { callId: 'call' });
  release(); await Promise.all([first, second]); await bridge.finish({ cleanupSucceeded: true });
  assert.deepEqual(seen.map(e => e.stage), ['register', 'before-send', 'cleanup']);
  assert(Object.isFrozen(seen[0])); assert(!JSON.stringify(seen).includes('PRIVATE'));
  assert(!JSON.stringify(seen).includes('SECRET')); assert.equal(seen[0].pid, 7);
});

test('callback throws and factory failures remain observation receipts, never escape into product flow', async () => {
  for (const factory of [() => { throw Error('PRIVATE'); }, () => ({ onStage() { throw Error('SECRET'); } })]) {
    const bridge = await createObservationBridge(factory, {});
    await bridge.emit('before-send', {}); await bridge.finish({});
    assert(bridge.receipt.failures.length > 0);
    assert(!JSON.stringify(bridge.receipt).includes('PRIVATE')); assert(!JSON.stringify(bridge.receipt).includes('SECRET'));
  }
});

test('hung hook is bounded and closed bridge refuses later callbacks', async () => {
  const seen = [];
  const bridge = await createObservationBridge(() => ({ onStage(e) {
    seen.push(e.stage); if (e.stage === 'before-send') return new Promise(() => {});
  } }), {}, { timeoutMs: 1 });
  await bridge.emit('before-send', {}); await bridge.finish({});
  await bridge.emit('late', {});
  assert.deepEqual(bridge.receipt.failures, [{ stage: 'before-send', reason: 'timeout' }]);
  assert(!seen.includes('late'));
});

const event = (stage, atMs, extra = {}) => ({ stage, atMs, callId: 'a', fixtureTool: true,
  nativeToolUseId: 'tool-1', sessionInstanceId: 'instance-1', generation: 1, ...extra });
const proc = (extra = {}) => ({ pid: 42, createdAt: 'birth-1', identityStatus: 'matched',
  workingSetBytes: 100, cpuSeconds: 1, privateBytes: 80, peakWorkingSetBytes: 120,
  heap: { status: 'not-exposed', usedBytes: null, totalBytes: null }, ...extra });
const sample = (stage, startedAtMs, endedAtMs, extra = {}) => ({ stage, callId: 'a', startedAtMs,
  endedAtMs, processes: [proc()], ...extra });
const fixture = () => ({ expectedResultBytes: 4096, identities: [{ pid: 42, createdAt: 'birth-1' }], gaps: [],
  events: [event('tool-use', 10), event('tool-result', 20, { resultBytes: 4096 }),
    event('terminal', 25, { terminalType: 'done' }), event('cleanup', 50, { cleanupSucceeded: true, nativeProcessesExited: true })],
  resourceSamples: [sample('before-send', 1, 2), sample('interval', 12, 13), sample('post-tool-idle', 40, 41)] });

test('only whole resource-read intervals inside same tool call qualify for sampled max', () => {
  const r = fixture();
  r.resourceSamples.push(sample('interval', 9, 11, { processes: [proc({ workingSetBytes: 900 })] }));
  const summary = summarizeNativeH5(r);
  assert.equal(summary.status, 'complete'); assert.equal(summary.processes[0].sampledToolMaxWorkingSetBytes, 100);
  r.resourceSamples = r.resourceSamples.filter(s => s.startedAtMs !== 12);
  const partial = summarizeNativeH5(r);
  assert.equal(partial.status, 'partial'); assert.equal(partial.processes[0].sampledToolMaxWorkingSetBytes, null);
});

test('result from another generation cannot complete call; failed terminal and cleanup remain explicit', () => {
  for (const mutate of [r => { r.events[1].generation = 2; }, r => { r.events[2].terminalType = 'error'; },
    r => { r.events[3].nativeProcessesExited = false; }]) {
    const r = fixture(); mutate(r); assert.equal(summarizeNativeH5(r).status, 'partial');
  }
});

test('one denied memory field preserves curve/report and names field reason', () => {
  const r = fixture(); r.resourceSamples[1].processes[0].privateBytes = null;
  r.resourceSamples[1].processes[0].fieldStatus = { privateBytes: { reason: 'permission-denied' } };
  const summary = summarizeNativeH5(r);
  assert.equal(summary.status, 'partial'); assert.equal(summary.processes[0].sampledToolMaxWorkingSetBytes, 100);
  assert.equal(summary.missingFields[0].reason, 'permission-denied');
});

test('actual observer queries OS birth per point; reused PID excluded and native heap stays null', async () => {
  let saved, reads = 0, clock = 0;
  const observer = createObservation({ engine: 'codex', expectedResultBytes: 4096 }, {
    now: () => clock, periodMs: 1e6, recoveryMs: 3,
    sleep: async ms => { clock += ms; }, save: async r => { saved = r; },
    capture: async (subjects, phase) => {
      const startedAtMs = ++clock; reads++;
      assert.equal(subjects[0].role, 'native-engine-child');
      return { phase, startedAtMs, endedAtMs: ++clock,
        processes: [proc({ createdAt: reads > 2 ? 'birth-2' : 'birth-1', heap: { usedBytes: 999 } })] };
    },
  });
  await observer.onStage({ stage: 'register', pid: 42, role: 'task-host', atMs: clock });
  await observer.onStage(event('before-send', clock));
  await observer.onStage(event('tool-use', clock));
  await observer.onStage(event('tool-result', clock, { resultBytes: 4096 }));
  await observer.onStage(event('terminal', clock, { terminalType: 'done' }));
  await observer.onStage(event('before-close', clock));
  await observer.onStage(event('cleanup', clock, { cleanupSucceeded: true, nativeProcessesExited: true }));
  await observer.dispose();
  assert.equal(reads, 7); assert.equal(saved.resourceSamples[2].processes[0].identityStatus, 'changed');
  assert(saved.resourceSamples.every(s => s.processes[0].heap.usedBytes === null));
  assert.equal(saved.summary.processes[0].sampledToolMaxWorkingSetBytes, null);
  assert.equal(saved.actualIdleWaitWallMs, 3);
});

test('resource query failure and unregistered native process remain gaps, not zero memory', async () => {
  let saved;
  const observer = createObservation({ engine: 'claude' }, { periodMs: 1e6, recoveryMs: 0,
    sleep: async () => {}, save: async r => { saved = r; }, capture: async () => { throw Error('PRIVATE'); } });
  await observer.onStage(event('before-send', 1));
  await observer.onStage({ stage: 'register', pid: 42, role: 'task-host', atMs: 2 });
  await observer.onStage(event('before-close', 3));
  await observer.onStage(event('cleanup', 4)); await observer.dispose();
  assert.equal(saved.resourceSamples.length, 0); assert.equal(saved.summary.status, 'partial');
  assert(saved.gaps.some(g => g.reason === 'no-registered-native-process'));
  assert(saved.gaps.some(g => g.reason === 'resource-read-failed'));
  assert(!JSON.stringify(saved).includes('PRIVATE'));
});

test('verifier binds D5 native call identity and refuses following-turn contamination', () => {
  const h5 = fixture(); h5.summary = summarizeNativeH5(h5);
  const d5 = { passed: true, cleanupSucceeded: true, nativeProcessesExited: true,
    hashBefore: { source: 'a'.repeat(64) }, hashAfter: { source: 'a'.repeat(64) }, resultBytes: 4096,
    fixture: { textBytes: 4096, textSha256: 'b'.repeat(64) },
    observation: { enabled: true, failures: [] }, processes: [{ pid: 42 }],
    samples: [{ phase: 'tool', callId: 'a', instanceId: 'instance-1', generation: 1,
      nativeToolUseId: 'tool-1', resultReceipt: { bytes: 4096 },
      stdio: [{ stage: 'tool-result-write-called', callId: 'a', textBytes: 4096, textSha256: 'b'.repeat(64) }] }, { phase: 'next', sendAt: 45 }] };
  assert.equal(verifyNativeH5(d5, h5).validFunctionalEvidence, true);
  d5.samples[0].generation = 2;
  assert(verifyNativeH5(d5, h5).issues.includes('D5-tool-result-identity-mismatch'));
  d5.samples[0].generation = 1; d5.samples[1].sendAt = 40;
  assert(verifyNativeH5(d5, h5).issues.includes('tool-recovery-overlaps-following-turn'));
});

test('externalized result projection bytes differ from stdio bytes without corrupting same-call resource proof', () => {
  const h5 = fixture(); h5.events[1].resultBytes = 2460; h5.summary = summarizeNativeH5(h5);
  const d5 = { passed: true, cleanupSucceeded: true, nativeProcessesExited: true,
    hashBefore: { source: 'a'.repeat(64) }, hashAfter: { source: 'a'.repeat(64) }, resultBytes: 4096,
    fixture: { textBytes: 4096, textSha256: 'b'.repeat(64) },
    observation: { enabled: true, failures: [] }, processes: [{ pid: 42 }],
    samples: [{ phase: 'tool', callId: 'a', instanceId: 'instance-1', generation: 1,
      nativeToolUseId: 'tool-1', resultReceipt: { bytes: 2460 },
      stdio: [{ stage: 'tool-result-write-called', callId: 'a', textBytes: 4096, textSha256: 'b'.repeat(64) }] },
    { phase: 'next', sendAt: 45 }] };
  assert.equal(verifyNativeH5(d5, h5).validFunctionalEvidence, true);
  assert(!h5.summary.issues.includes('fixture-result-byte-mismatch'));
  d5.samples[0].stdio[0].textBytes = 1;
  assert(verifyNativeH5(d5, h5).issues.includes('stdio-fixture-proof-mismatch'));
});

test('held diagnostic emits one fixed result only after its explicit 2s wait, with measured same-call receipt', async () => {
  const rows = [], sent = []; let release, clock = 0, requested;
  const gate = new Promise(resolve => { release = resolve; });
  const handle = createHeldProtocol('x'.repeat(4096), { record: r => rows.push({ ...r, childMs: clock }),
    send: raw => sent.push(JSON.parse(raw)), now: () => clock, wait: ms => { requested = ms; return gate; } });
  const pending = handle({ id: 7, method: 'tools/call', params: { name: 'fixture', arguments: { callId: 'a', scenario: 'success' } } });
  assert.equal(requested, 2000); assert.equal(sent.length, 0);
  assert.equal(rows.filter(r => r.stage === 'diagnostic-hold-start').length, 1);
  clock = 2004; release(); await pending;
  assert.equal(sent.length, 1); assert.equal(sent[0].id, 7); assert.equal(sent[0].result.content[0].text.length, 4096);
  assert.equal(rows.find(r => r.stage === 'diagnostic-hold-end').actualHoldMs, 2004);
  assert.equal(rows.find(r => r.stage === 'tool-result-write-called').callId, 'a');
});

test('held diagnostic discovery never waits, and invalid tool/scenario cannot enter hold or produce result', async () => {
  let waits = 0; const sent = [];
  const handle = createHeldProtocol('x'.repeat(4096), { record() {}, send: raw => sent.push(JSON.parse(raw)),
    wait: async () => { waits++; } });
  await handle({ id: 1, method: 'initialize', params: { protocolVersion: 'test' } });
  await handle({ id: 2, method: 'tools/list' });
  assert.equal(waits, 0); assert.equal(sent[1].result.tools[0].name, 'fixture');
  for (const params of [{ name: 'wrong', arguments: { callId: 'a', scenario: 'success' } },
    { name: 'fixture', arguments: { callId: 'a', scenario: 'failure' } }]) {
    await assert.rejects(handle({ id: 3, method: 'tools/call', params }));
  }
  assert.equal(waits, 0); assert.equal(sent.length, 2);
});

test('held verifier requires same-call duration and contained reads; preserves gaps as partial', () => {
  const h5 = fixture(); h5.events[1].atMs = 2020; h5.events[2].atMs = 2025; h5.events[3].atMs = 2050;
  h5.fixtureWorkload = 'diagnostic-stdio-override-not-comparable-to-immediate-D5';
  h5.resourceSamples[2].startedAtMs = 2040; h5.resourceSamples[2].endedAtMs = 2041;
  h5.gaps.push({ reason: 'skipped-busy' });
  h5.summary = summarizeNativeH5(h5);
  const d5 = { passed: true, cleanupSucceeded: true, nativeProcessesExited: true,
    hashBefore: { source: 'a'.repeat(64) }, hashAfter: { source: 'a'.repeat(64) }, resultBytes: 4096,
    fixture: { textBytes: 4096, textSha256: 'b'.repeat(64) },
    observation: { enabled: true, failures: [] }, processes: [{ pid: 42 }],
    diagnosticWorkload: { stdioFixtureOverride: true, comparisonWithImmediateD5: 'unsupported-distinct-diagnostic-load' },
    samples: [{ phase: 'tool', callId: 'a', instanceId: 'instance-1', generation: 1,
      nativeToolUseId: 'tool-1', resultReceipt: { bytes: 4096 },
      stdio: [{ stage: 'tool-result-write-called', callId: 'a', textBytes: 4096, textSha256: 'b'.repeat(64) }] },
    { phase: 'next', sendAt: 2060 }] };
  const row = (stage, childMs, extra = {}) => ({ stage, childMs, childEpochMs: 10000 + childMs,
    pid: 99, rpcId: 1, callId: 'a', requestedHoldMs: 2000, diagnosticOnly: true, ...extra });
  const stdio = [row('diagnostic-hold-start', 1, { textBytes: 4096, textSha256: 'b'.repeat(64) }),
    row('diagnostic-hold-end', 2002, { actualHoldMs: 2001 }),
    row('tool-result-write-called', 2003, { textBytes: 4096, textSha256: 'b'.repeat(64) })];
  const valid = verifyHeldH5(d5, h5, stdio);
  assert.equal(valid.validHeldPhaseEvidence, true); assert.equal(valid.periodicCoverage, 'partial');
  const malformed = structuredClone(stdio); malformed[1].callId = 'other';
  assert(verifyHeldH5(d5, h5, malformed).issues.includes('held-stdio-receipt-invalid'));
  const short = structuredClone(stdio); short[1].actualHoldMs = 20;
  assert(verifyHeldH5(d5, h5, short).issues.includes('held-stdio-receipt-invalid'));
  const tooShort = structuredClone(h5); tooShort.events[1].atMs = 20; tooShort.summary = summarizeNativeH5(tooShort);
  assert(verifyHeldH5(d5, tooShort, stdio).issues.includes('native-tool-interval-shorter-than-diagnostic-hold'));
  h5.resourceSamples[1].endedAtMs = 2021; h5.summary = summarizeNativeH5(h5);
  assert(verifyHeldH5(d5, h5, stdio).issues.includes('no-resource-read-contained-in-native-tool-interval'));
});

const bufferFixture = () => ({ pid: 42, createdAt: 'birth-1', armed: true, stopCompleted: true, reason: 'requested-stop',
  retained: 1, attempted: 1, overflowDropped: 0, skippedSlots: 0, logicalSlots: 1, failed: 0,
  armedMs: 100, stopRequestedMs: 120, stoppedMs: 121,
  rows: [{ pid: 42, slot: 0, createdAt: 'birth-1', status: 'sampled', startedMs: 110, endedMs: 110.02,
    cpuSeconds: 1, workingSetBytes: 1234, peakWorkingSetBytes: 1234, privateBytes: 1024 }] });
test('highfreq clock uses full RTT bracket intersection, never midpoint to manufacture contained point', () => {
  const clock = clockEnvelope([{ beforeMs: 9, afterMs: 11, qpcMs: 110 }, { beforeMs: 10, afterMs: 10.5, qpcMs: 110 }]);
  assert.equal(clock.valid, true); assert.equal(clock.lowerMs, -100); assert.equal(clock.upperMs, -99.5);
  const rows = mapBufferedRows(bufferFixture(), clock, new Map([[42, { pid: 42 }]]));
  assert.equal(rows[0].startedAtMs, 10); assert.equal(rows[0].endedAtMs, 10.519999999999996);
  const r = fixture(); r.events[0].atMs = 10.1; r.events[1].atMs = 10.4; r.resourceSamples = rows;
  assert.equal(summarizeNativeH5(r).processes[0].sampledToolMaxWorkingSetBytes, null);
  assert.equal(clockEnvelope([{ beforeMs: 0, afterMs: 1, qpcMs: 0 }, { beforeMs: 3, afterMs: 4, qpcMs: 0 }]).valid, false);
  assert.deepEqual(mapBufferedRows(bufferFixture(), { valid: false }, new Map()), []);
});
test('buffer stop, dropped slots, overflow, identity and in-flight read all affect partial coverage', () => {
  assert.equal(bufferCoverage(bufferFixture()).status, 'complete');
  for (const [reason, mutate] of [
    ['buffer-overflow', r => { r.attempted=2; r.overflowDropped=1; r.logicalSlots=2; }],
    ['skipped-deadline', r => { r.skippedSlots=2; r.logicalSlots=3; }],
    ['stop-receipt-incomplete', r => { r.stopCompleted=false; }],
    ['in-flight-at-stop', r => { r.rows[0].endedMs=120.1; }],
    ['buffer-row-identity-or-time-invalid', r => { r.rows[0].createdAt='reused'; }],
    ['buffer-denominator-mismatch', r => { r.retained=2; }],
  ]) { const r=bufferFixture(); mutate(r); assert(bufferCoverage(r).issues.includes(reason)); }
});
test('highfreq verifier rejects late arm and silent buffer-overflow coverage', () => {
  const r = fixture(), b = bufferFixture();
  const brackets = [{ label: 'pre-tool', beforeMs: 0, afterMs: .1, qpcMs: 100, frequency: 10000000 },
    { label: 'post-tool', beforeMs: 30, afterMs: 30.1, qpcMs: 130, frequency: 10000000 }];
  const clock=clockEnvelope(brackets), subjects=new Map([[42,{pid:42,sourceRole:undefined}]]);
  r.resourceSamples = mapBufferedRows(b,clock,subjects);
  r.highFrequency = { clockBrackets:brackets,clock,buffer:b,coverage:bufferCoverage(b),warmRows:100,setupCompletedMs:-1,
    arm:{beforeMs:0,afterMs:1,result:{armed:true}},stopQuery:{beforeMs:26},helperExit:{exited:true,code:0} };
  assert.equal(verifyHighFrequency(r).valid,true);
  r.highFrequency.arm.afterMs=11;
  assert(verifyHighFrequency(r).issues.includes('pre-tool-arm-or-warmup-missing'));
  r.highFrequency.arm.afterMs=1; b.overflowDropped=1;b.attempted=2;b.logicalSlots=2;
  r.highFrequency.coverage=bufferCoverage(b);
  assert(verifyHighFrequency(r).issues.includes('buffer-failure-not-in-coverage'));
});
