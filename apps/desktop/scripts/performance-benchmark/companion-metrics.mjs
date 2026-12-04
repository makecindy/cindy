import { distribution, validateManifest } from './metrics.mjs';
import { COMPANION_SCENARIOS } from './companion-scenarios.mjs';

const roles = ['main', 'renderer'];
const nonnegative = value => Number.isFinite(value) && value >= 0;

export function alignProcessSamples(samples, startEpochMs, durationMs) {
  const timeline = [];
  let previous = null;
  for (const sample of samples) {
    const atMs = sample?.atEpochMs - startEpochMs;
    if (!Number.isFinite(atMs) || !nonnegative(sample.collectionMs) || !Array.isArray(sample.processes)
      || (previous && atMs <= previous.atMs)) throw new Error('Invalid Electron process sample');
    const processes = {};
    for (const process of sample.processes) {
      if (!roles.includes(process?.role) || Object.hasOwn(processes, process.role)
        || !Number.isSafeInteger(process.pid) || process.pid <= 0 || !nonnegative(process.createdAt)) {
        throw new Error('Invalid Electron sample identity');
      }
      processes[process.role] = process;
    }
    const startMs = previous?.atMs ?? null;
    const inAction = atMs >= 0 && atMs <= durationMs;
    const intervalInAction = startMs !== null && startMs >= 0 && inAction;
    for (const role of roles) {
      const current = processes[role];
      if (!current) continue;
      const prior = previous?.processes[role];
      const same = prior && prior.pid === current.pid && prior.createdAt === current.createdAt;
      const cpuMs = same && nonnegative(prior.cpuSeconds) && nonnegative(current.cpuSeconds)
        && current.cpuSeconds >= prior.cpuSeconds ? (current.cpuSeconds - prior.cpuSeconds) * 1000 : null;
      timeline.push({
        role, startMs, endMs: atMs, inAction, intervalInAction,
        cpuCorePercent: cpuMs === null ? null : cpuMs / (atMs - startMs) * 100,
        workingSetMiB: nonnegative(current.workingSetKB) ? current.workingSetKB / 1024 : null,
      });
    }
    previous = { atMs, processes };
  }
  return timeline;
}

export function summarizeCompanionReport(report, manifest, source) {
  if (report?.kind !== 'cindy-companion-electron-report' || report.version !== 1
    || !COMPANION_SCENARIOS.includes(report.scenario) || !Number.isFinite(report.startEpochMs)
    || !nonnegative(report.durationMs) || report.durationMs === 0 || !Array.isArray(report.processSamples)
    || !Array.isArray(report.phases) || !/^[a-f0-9]{64}$/i.test(source?.sha256)) {
    throw new Error('Invalid companion Electron report');
  }
  const config = validateManifest(manifest);
  const reasons = [];
  if (report.rendererProfile) reasons.push('renderer-profiler-enabled');
  if (config.scope !== 'offscreen-electron-companion' || config.scenario !== report.scenario
    || config.runtimeVersion !== report.runtimeVersion || config.platform !== report.platform || config.arch !== report.arch
    || config.viewport?.width !== report.viewport?.width || config.viewport?.height !== report.viewport?.height) {
    reasons.push('source-manifest-mismatch');
  }
  if (report.hidden !== true || report.offscreen !== true || report.documentVisible !== true) reasons.push('offscreen-rendering-unverified');
  if (report.networkBlockedRequests !== 0) reasons.push('unexpected-network-or-unknown');
  if (!config.viewport) reasons.push('viewport-unrecorded');
  const timeline = alignProcessSamples(report.processSamples, report.startEpochMs, report.durationMs);
  if (!roles.every(role => timeline.some(row => row.role === role))) reasons.push('process-role-missing');
  const metrics = {};
  for (const [key, unit, values] of [
    ['companion.operationMs', 'ms', report.operationDurationsMs],
    ['companion.frameIntervalMs', 'ms', report.frameIntervalsMs],
    ['companion.longTaskMs', 'ms', report.longTaskDurationsMs],
    ['companion.domNodes', 'count', report.domNodeCounts],
    ...(report.scenario === 'companion-stream' && report.streamDomCommitLatencyMs !== undefined ? [
      ['companion.streamDomCommitLatencyMs', 'ms', report.streamDomCommitLatencyMs],
      ['companion.streamDomCommitBatchCount', 'count', [report.streamDomCommitBatchCount]],
    ] : []),
  ]) {
    if (!Array.isArray(values) || values.some(value => !nonnegative(value))) throw new Error('Invalid companion probe');
    const longTask = key === 'companion.longTaskMs';
    const supported = !longTask || report.longTaskSupported === true;
    metrics[key] = distribution(supported ? values : [], unit, !supported ? 'long-task-probe-unavailable'
      : longTask ? 'supported-no-long-task-events' : 'no-valid-observations');
  }
  if (metrics['companion.operationMs'].count === 0) reasons.push('operation-observations-missing');
  if (report.scenario === 'companion-stream' && report.streamDomCommitLatencyMs !== undefined &&
      (metrics['companion.streamDomCommitLatencyMs'].count !== report.workload?.increments ||
       !Number.isSafeInteger(report.streamDomCommitBatchCount) ||
       report.streamDomCommitBatchCount < 1 || report.streamDomCommitBatchCount > report.workload.increments)) {
    throw new Error('Invalid stream DOM commit observations');
  }
  for (const name of ['action', 'first-increment']) {
    const phase = report.phases.find(value => value?.name === name);
    if (!phase && (name !== 'action' && report.scenario !== 'companion-stream')) continue;
    if (!phase || !nonnegative(phase.startMs) || phase.endMs <= phase.startMs
      || phase.endMs > report.durationMs || !Number.isFinite(phase.endMs)) throw new Error('Invalid companion phase');
    metrics[`companion.${name}.durationMs`] = distribution([phase.endMs - phase.startMs], 'ms');
  }
  for (const role of roles) {
    const rows = timeline.filter(entry => entry.role === role);
    metrics[`companion.cpu.${role}.corePercent`] = distribution(
      rows.filter(entry => entry.intervalInAction).map(entry => entry.cpuCorePercent), 'percent', 'no-complete-in-action-interval');
    metrics[`companion.memory.${role}.workingSetMiB`] = distribution(
      rows.filter(entry => entry.inAction).map(entry => entry.workingSetMiB), 'MiB', 'no-in-action-working-set-sample');
  }
  return {
    schemaVersion: 1, kind: 'cindy-performance-summary', manifest: config,
    source: { sha256: source.sha256.toLowerCase(), mode: 'offscreen-electron-companion' },
    metrics, quality: { eligible: reasons.length === 0, reasons },
  };
}
