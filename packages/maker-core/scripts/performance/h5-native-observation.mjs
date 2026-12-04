import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { captureProcessResources } from './process-resource-observation.mjs';

export const observationSourceFiles = ['./process-resource-observation.mjs', './process-resource-platform.mjs'];

export function summarizeNativeH5(report) {
  const use = report.events.find(e => e.stage === 'tool-use' && e.fixtureTool);
  const result = report.events.find(e => e.stage === 'tool-result' && e.fixtureTool &&
    e.callId === use?.callId && e.nativeToolUseId === use?.nativeToolUseId &&
    e.sessionInstanceId === use?.sessionInstanceId && e.generation === use?.generation);
  const terminal = report.events.find(e => e.stage === 'terminal' && e.callId === use?.callId &&
    e.sessionInstanceId === use?.sessionInstanceId && e.generation === use?.generation);
  const issues = [];
  if (report.events.filter(e => e.stage === 'tool-use' && e.fixtureTool).length !== 1 ||
      report.events.filter(e => e.stage === 'tool-result' && e.fixtureTool).length !== 1)
    issues.push('fixture-call-denominator-mismatch');
  if (!use || !result || !terminal) issues.push('same-call-terminal-join-missing');
  if (terminal && terminal.terminalType !== 'done') issues.push('tool-turn-not-completed');
  if (result && (!Number.isSafeInteger(result.resultBytes) || result.resultBytes < 0)) issues.push('result-projection-byte-count-invalid');
  const processes = report.identities.map(identity => {
    const rows = report.resourceSamples.flatMap(sample => sample.processes.filter(p =>
      p.pid === identity.pid && p.createdAt === identity.createdAt && p.identityStatus === 'matched' &&
      Number.isFinite(p.workingSetBytes)).map(p => ({ sample, process: p })));
    const baseline = rows.filter(r => r.sample.stage === 'before-send' && r.sample.callId === use?.callId &&
      r.sample.endedAtMs <= (use?.atMs ?? -Infinity));
    // Whole read interval must fit; an overlapping query cannot locate a peak inside the call.
    const during = rows.filter(r => r.sample.startedAtMs >= (use?.atMs ?? Infinity) &&
      r.sample.endedAtMs <= (result?.atMs ?? -Infinity));
    const recovery = rows.filter(r => r.sample.stage === 'post-tool-idle' && r.sample.callId === use?.callId &&
      r.sample.startedAtMs >= (terminal?.atMs ?? Infinity));
    return { ...identity, sampleCount: rows.length, baselineCount: baseline.length,
      toolIntervalCount: during.length, recoveryCount: recovery.length,
      baselineWorkingSetBytes: baseline.at(-1)?.process.workingSetBytes ?? null,
      sampledToolMaxWorkingSetBytes: during.length ? Math.max(...during.map(r => r.process.workingSetBytes)) : null,
      postTerminalIdleWorkingSetBytes: recovery.at(-1)?.process.workingSetBytes ?? null,
      nativeHeapBytes: null, nativeHeapReason: 'not-exposed',
      reasons: [!baseline.length && 'before-tool-baseline-missing', !during.length && 'no-read-contained-in-tool-interval',
        !recovery.length && 'post-terminal-idle-missing'].filter(Boolean) };
  });
  if (!processes.length) issues.push('native-process-identity-missing');
  if (processes.some(p => p.reasons.length)) issues.push('phase-resource-coverage-partial');
  if (report.gaps.length) issues.push('resource-sampling-gaps');
  if (report.resourceSamples.some(s => s.processes.some(p => p.identityStatus !== 'matched' || p.workingSetBytes === null)))
    issues.push('resource-field-or-identity-missing');
  const missingFields = report.resourceSamples.flatMap(s => s.processes.flatMap(p =>
    ['cpuSeconds', 'workingSetBytes', 'privateBytes', 'peakWorkingSetBytes'].filter(field => !Number.isFinite(p[field]))
      .map(field => ({ stage: s.stage, pid: p.pid, field, reason: p.fieldStatus?.[field]?.reason ?? 'unavailable' }))));
  if (missingFields.length) issues.push('optional-resource-fields-partial');
  const cleanup = report.events.find(e => e.stage === 'cleanup');
  if (!cleanup?.cleanupSucceeded || !cleanup.nativeProcessesExited) issues.push('native-cleanup-not-confirmed');
  return { status: issues.length ? 'partial' : 'complete', issues, processes, missingFields,
    denominator: { fixtureCallsObserved: report.events.filter(e => e.stage === 'tool-use' && e.fixtureTool).length,
      fixtureResultsObserved: report.events.filter(e => e.stage === 'tool-result' && e.fixtureTool).length,
      terminalCompleted: report.events.filter(e => e.stage === 'terminal' && e.terminalType === 'done').length,
      terminalFailed: report.events.filter(e => e.stage === 'terminal' && e.terminalType === 'error').length,
      resourceReads: report.resourceSamples.length, skippedBusy: report.gaps.filter(g => g.reason === 'skipped-busy').length } };
}

export function createObservation({ outDir, engine, expectedResultBytes, diagnosticFixtureOverride = false }, options = {}) {
  const now = options.now ?? (() => performance.now());
  const capture = options.capture ?? captureProcessResources;
  const sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const save = options.save ?? (report => writeFile(path.join(outDir, 'h5-resources.json'),
    JSON.stringify(report, null, 2) + '\n', { flag: 'wx' }));
  const periodMs = options.periodMs ?? 500, recoveryMs = options.recoveryMs ?? 3000;
  const ledger = new Map(), subjects = new Map(), identities = new Map();
  const report = { schemaVersion: 1, scope: 'native-D5-H5-observation', engine, expectedResultBytes,
    fixtureWorkload: diagnosticFixtureOverride ? 'diagnostic-stdio-override-not-comparable-to-immediate-D5' : 'immediate-D5',
    events: [], resourceSamples: [],
    identities: [], gaps: [], requestedPeriodMs: periodMs, requestedIdleRecoveryMs: recoveryMs,
    boundaries: ['sampled-max-only-lower-bound', 'PeakWorkingSet64-is-lifetime-high-water',
      'native-heap-not-exposed', 'RSS-is-not-exclusive-memory', 'post-terminal-idle-retains-history',
      'observation-wall-time-is-not-business-CPU', 'event-time-is-not-resource-read-time'] };
  let pending = null, stopped = false, current = {}, timer, toolTerminal, toolIdleRecorded = false;
  function sample(stage, trigger = current) {
    if (stopped) return Promise.resolve();
    if (pending) { report.gaps.push({ stage, atMs: now(), reason: 'skipped-busy' }); return pending; }
    const active = [...subjects.values()].filter(p => p.active).map(({ active: _, ...p }) => p);
    const observedStage = { stage, triggerAtMs: trigger.atMs ?? now(), callId: trigger.callId ?? null };
    pending = (async () => {
      if (!active.length) { report.gaps.push({ ...observedStage, reason: 'no-registered-native-process' }); return; }
      try {
        const reading = await capture(active, stage, { previous: ledger });
        if (stopped) return;
        for (const p of reading.processes) {
          if (p.createdAt && !identities.has(p.pid)) identities.set(p.pid, { pid: p.pid, createdAt: p.createdAt });
          p.identityStatus = !p.createdAt ? 'unavailable' : identities.get(p.pid)?.createdAt === p.createdAt ? 'matched' : 'changed';
          // A native PID is never eligible for the driver's JS heap, even in injected fixtures.
          p.heap = { status: 'not-exposed', usedBytes: null, totalBytes: null, source: null };
        }
        report.resourceSamples.push({ ...reading, ...observedStage });
      } catch { if (!stopped) report.gaps.push({ ...observedStage, reason: 'resource-read-failed' }); }
    })().finally(() => { pending = null; });
    return pending;
  }
  async function atBoundary(stage, event) { if (pending) await pending; await sample(stage, event); }
  async function observeToolIdle() {
    if (!toolTerminal || toolIdleRecorded) return;
    clearInterval(timer); timer = null;
    if (pending) await pending;
    const start = now();
    await sleep(recoveryMs);
    report.actualIdleWaitWallMs = now() - start;
    await atBoundary('post-tool-idle', toolTerminal);
    toolIdleRecorded = true;
  }
  return {
    async onStage(event) {
      if (stopped) return;
      report.events.push({ ...event }); current = event;
      if (event.stage === 'register') {
        subjects.set(event.pid, { pid: event.pid, role: 'native-engine-child', sourceRole: event.role, active: true });
        await atBoundary('register', event);
        if (!timer) { timer = setInterval(() => { void sample('interval'); }, periodMs); timer.unref?.(); }
      } else if (event.stage === 'unregister') {
        const subject = subjects.get(event.pid); if (subject) subject.active = false;
      } else if (['before-send', 'tool-use', 'tool-result', 'terminal'].includes(event.stage)) {
        if (event.stage === 'terminal' && event.callId === report.events.find(e => e.stage === 'tool-use' && e.fixtureTool)?.callId)
          toolTerminal = event;
        // The original D5 following turn must not contaminate the tool's recovery.
        // This optional idle wait ends before the next sendAt is recorded by D5.
        if (event.stage === 'before-send' && event.phase === 'next') {
          await observeToolIdle();
          if (!timer) { timer = setInterval(() => { void sample('interval'); }, periodMs); timer.unref?.(); }
        }
        await atBoundary(event.stage, event);
      } else if (event.stage === 'before-close') {
        clearInterval(timer); timer = null;
        await observeToolIdle();
        await atBoundary('before-close', event);
      } else if (event.stage === 'cleanup') {
        clearInterval(timer); timer = null;
        if (pending) await pending;
        report.identities = [...identities.values()];
        report.summary = summarizeNativeH5(report);
        await save(report);
      }
    },
    async dispose() { stopped = true; clearInterval(timer); if (pending) await pending; },
  };
}
