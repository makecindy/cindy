import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createObservation as createBaseObservation, summarizeNativeH5 } from './h5-native-observation.mjs';
import { createBufferClient } from './windows-working-set-buffer-client.mjs';
import { clockEnvelope, bufferCoverage } from './windows-working-set-buffer.mjs';

export const observationSourceFiles = ['./h5-native-observation.mjs', './process-resource-observation.mjs',
  './process-resource-platform.mjs', './windows-working-set-buffer-client.mjs', './windows-working-set-buffer.mjs',
  './windows-working-set-native.mjs'];

export function mapBufferedRows(receipt, clock, subjects) {
  if (!clock.valid || !receipt?.stopCompleted || !receipt.armed || !Array.isArray(receipt.rows)) return [];
  return receipt.rows.map(row => ({ stage: 'buffered-native', phase: 'buffered-native', samplingSource: 'highfreq-buffer',
    sequence: row.slot, startedAtMs: row.startedMs + clock.lowerMs, endedAtMs: row.endedMs + clock.upperMs,
    nativeStartedQpcMs: row.startedMs, nativeEndedQpcMs: row.endedMs,
    clockUncertaintyMs: clock.uncertaintyMs, nativeReadWallMs: row.nativeReadWallMs,
    processes: [projectCounter(row, subjects.get(row.pid), receipt.createdAt)] }));
}

export function verifyHighFrequency(report) {
  const h = report.highFrequency, issues = [];
  if (!h) return { valid: false, issues: ['highfreq-receipt-missing'] };
  const recomputedClock = clockEnvelope(h.clockBrackets ?? []);
  if (!recomputedClock.valid || JSON.stringify(recomputedClock) !== JSON.stringify(h.clock)) issues.push('clock-calibration-invalid');
  for (const label of ['pre-tool', 'post-tool']) if (!(h.clockBrackets ?? []).some(b => b.label === label))
    issues.push('clock-calibration-endpoint-missing');
  if ((h.clockBrackets ?? []).some(b => !(b.frequency > 0)) ||
      new Set(h.clockBrackets?.map(b => b.frequency)).size !== 1) issues.push('qpc-frequency-inconsistent');
  if (JSON.stringify(bufferCoverage(h.buffer)) !== JSON.stringify(h.coverage)) issues.push('buffer-coverage-mismatch');
  const pre = report.events.find(e => e.stage === 'tool-use' && e.fixtureTool);
  const terminal = report.events.find(e => e.stage === 'terminal' && e.callId === pre?.callId);
  if (!h.arm?.result?.armed || !Number.isFinite(h.arm.afterMs) || !(h.arm.afterMs <= pre?.atMs) ||
      h.setupCompletedMs > h.arm.beforeMs || !(h.warmRows > 0)) issues.push('pre-tool-arm-or-warmup-missing');
  if (!(h.stopQuery?.beforeMs >= terminal?.atMs) || !h.buffer?.stopCompleted) issues.push('terminal-stop-missing');
  if (!h.helperExit?.exited || h.helperExit.code !== 0 || h.helperExit.forcedTermination) issues.push('helper-exit-failed');
  const subjects = new Map((report.identities ?? []).map(p => [p.pid, { pid: p.pid,
    sourceRole: report.resourceSamples.find(s => s.processes?.some(r => r.pid === p.pid))?.processes.find(r => r.pid === p.pid)?.sourceRole }]));
  const expected = mapBufferedRows(h.buffer, h.clock, subjects);
  const actual = report.resourceSamples.filter(s => s.samplingSource === 'highfreq-buffer');
  if (JSON.stringify(expected) !== JSON.stringify(actual)) issues.push('buffer-clock-mapping-mismatch');
  for (const reason of h.coverage?.issues ?? []) if (!report.gaps.some(g => g.source === 'highfreq-buffer' && g.reason === reason))
    issues.push('buffer-failure-not-in-coverage');
  return { valid: issues.length === 0, issues: [...new Set(issues)], clockUncertaintyMs: h.clock?.uncertaintyMs ?? null,
    resourceCoverage: h.coverage?.status ?? 'partial', bufferedRows: actual.length };
}
function projectCounter(row, subject, expectedBirth) {
  const matched = row.status === 'sampled' && row.createdAt === expectedBirth;
  return { ...subject, pid: row.pid, createdAt: row.createdAt ?? null,
    role: 'native-engine-child', receipt: matched ? 'sampled' : 'unavailable',
    identityStatus: matched ? 'matched' : 'unavailable', cpuSeconds: matched ? row.cpuSeconds : null,
    workingSetBytes: matched ? row.workingSetBytes : null, peakWorkingSetBytes: matched ? row.peakWorkingSetBytes : null,
    privateBytes: matched ? row.privateBytes : null, cpuPercentOneCore: null,
    fieldStatus: Object.fromEntries(['cpuSeconds', 'workingSetBytes', 'peakWorkingSetBytes', 'privateBytes'].map(key => [key,
      { available: matched && Number.isFinite(row[key]), reason: !matched ? row.reason ?? 'identity-unverified' :
        Number.isFinite(row[key]) ? null : row.memoryReason ?? 'unavailable' }])),
    heap: { status: 'not-exposed', usedBytes: null, totalBytes: null, source: null } };
}

export async function createObservation(context) {
  const setupStartedMs = performance.now();
  const client = await createBufferClient(context.outDir);
  let warm;
  try { warm = await client.query({ op: 'warm' }); }
  catch (error) { await client.close(); throw error; }
  const setupCompletedMs = performance.now();
  const subjects = new Map(), births = new Map(), brackets = [], faults = [];
  let arm, buffer, stopQuery, stopAttempted = false, closeReceipt;
  async function calibrate(label) {
    for (let i = 0; i < 8; i++) {
      const ping = await client.query({ op: 'ping' });
      if (!ping.result.highResolution || !(ping.result.frequency > 0)) throw Error('qpc-unavailable');
      brackets.push({ label, beforeMs: ping.beforeMs, afterMs: ping.afterMs, qpcMs: ping.result.qpcMs,
        frequency: ping.result.frequency });
    }
  }
  async function capture(active, phase) {
    const before = performance.now(), processes = [];
    for (const subject of active) {
      const reply = await client.query({ op: 'read', pid: subject.pid, expectedBirth: births.get(subject.pid) ?? '' });
      const row = reply.result.rows?.[0];
      if (!row) throw Error('native-read-receipt-missing');
      if (row.status === 'sampled' && !births.has(subject.pid)) births.set(subject.pid, row.createdAt);
      processes.push(projectCounter(row, subject, births.get(subject.pid)));
    }
    return { phase, startedAtMs: before, endedAtMs: performance.now(), processes,
      cpuSource: 'Windows GetProcessTimes cumulative seconds', memorySource: 'Windows K32GetProcessMemoryInfo',
      timingSource: 'parent RPC send/receive brackets; conservative full read bounds' };
  }
  const base = createBaseObservation(context, { capture, save: async report => {
    const clock = clockEnvelope(brackets);
    const coverage = bufferCoverage(buffer);
    report.samplingMode = 'windows-highfreq-buffered';
    report.highFrequency = { setupStartedMs, setupCompletedMs, warmRows: warm.result.rows?.length ?? 0,
      helper: client.receipt, arm, stopQuery, buffer, clockBrackets: brackets, clock, coverage, faults };
    for (const reason of coverage.issues) report.gaps.push({ reason, source: 'highfreq-buffer',
      skipped: coverage.skipped, overflow: coverage.overflow });
    if (!clock.valid) report.gaps.push({ reason: clock.reason, source: 'highfreq-clock' });
    for (const fault of faults) report.gaps.push({ reason: fault, source: 'highfreq-lifecycle' });
    report.resourceSamples.push(...mapBufferedRows(buffer, clock, subjects));
    report.resourceSamples.sort((a, b) => a.startedAtMs - b.startedAtMs);
    closeReceipt = await client.close(); report.highFrequency.helperExit = closeReceipt;
    if (!closeReceipt.exited || closeReceipt.code !== 0 || closeReceipt.forcedTermination)
      report.gaps.push({ reason: 'helper-exit-incomplete', source: 'highfreq-lifecycle' });
    report.summary = summarizeNativeH5(report);
    report.highFrequencyVerification = verifyHighFrequency(report);
    if (!report.highFrequencyVerification.valid) {
      report.gaps.push({ reason: 'highfreq-verification-failed', source: 'highfreq-lifecycle' });
      report.summary = summarizeNativeH5(report);
    }
    await writeFile(path.join(context.outDir, 'h5-resources.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  } });
  return {
    async onStage(event) {
      if (event.stage === 'register') subjects.set(event.pid, { pid: event.pid, sourceRole: event.role });
      await base.onStage(event);
      if (event.stage === 'before-send' && event.phase === 'tool') {
        if (subjects.size !== 1) { faults.push('single-native-PID-required'); return; }
        const pid = [...subjects.keys()][0];
        if (!births.get(pid)) { faults.push('native-birth-unavailable'); return; }
        try {
          await calibrate('pre-tool');
          arm = await client.query({ op: 'begin', pid, expectedBirth: births.get(pid), periodMs: 2, capacity: 4096, durationMs: 30000 });
          if (!arm.result.armed) faults.push('buffer-not-armed');
        } catch { faults.push('buffer-arm-failed'); }
      }
      if ((event.stage === 'terminal' && event.phase === 'tool') || event.stage === 'before-close') {
        if (arm && !stopAttempted) {
          stopAttempted = true;
          try { stopQuery = await client.query({ op: 'end' }); buffer = stopQuery.result; await calibrate('post-tool'); }
          catch { faults.push('buffer-stop-or-calibration-failed'); }
        }
      }
    },
    async dispose() { await base.dispose(); if (!closeReceipt) closeReceipt = await client.close(); },
  };
}
