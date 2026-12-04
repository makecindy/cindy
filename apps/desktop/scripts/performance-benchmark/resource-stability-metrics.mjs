const roles = ['main', 'renderer'];
const finiteNonnegative = (value) => Number.isFinite(value) && value >= 0;
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

export const STABILITY_SCOPE = 'offscreen-electron-companion-route-cycles';

export function summarizeStabilityRun(report) {
  if (
    report?.kind !== 'cindy-resource-stability-report' ||
    report.scope !== STABILITY_SCOPE ||
    !Number.isSafeInteger(report.cyclesPlanned) ||
    report.cyclesPlanned < 1 ||
    !Array.isArray(report.cycles) ||
    !Array.isArray(report.samples) ||
    !['completed', 'renderer-crash', 'cycle-timeout', 'host-error'].includes(report.outcome)
  ) {
    throw new Error('Invalid stability report');
  }
  const quality = [];
  if (report.hidden !== true || report.offscreen !== true || report.documentVisible !== true)
    quality.push('offscreen-visibility-unverified');
  if (report.networkBlockedRequests !== 0) quality.push('unexpected-network');
  if (report.outcome !== 'completed') quality.push(`run-${report.outcome}`);
  const completedCycles = report.cycles.filter((cycle) => cycle?.status === 'completed');
  if (
    completedCycles.some((cycle) => !finiteNonnegative(cycle.durationMs)) ||
    completedCycles.length !== report.cycles.length ||
    (report.outcome === 'completed' && completedCycles.length !== report.cyclesPlanned)
  ) {
    quality.push('cycle-coverage-invalid');
  }
  const time = report.samples.map((sample) => sample?.atEpochMs);
  if (
    time.some((at, index) => !Number.isFinite(at) || (index && at <= time[index - 1])) ||
    report.samples.length < 3
  )
    quality.push('sample-timeline-invalid');
  const processMetrics = {};
  for (const role of roles) {
    const rows = report.samples.map((sample) =>
      sample?.processes?.find((process) => process.role === role),
    );
    const first = rows[0];
    if (
      !first ||
      !Number.isSafeInteger(first.pid) ||
      first.pid <= 0 ||
      !finiteNonnegative(first.createdAt) ||
      rows.some(
        (row) =>
          !row ||
          row.pid !== first.pid ||
          row.createdAt !== first.createdAt ||
          !finiteNonnegative(row.cpuSeconds) ||
          !finiteNonnegative(row.workingSetKB),
      )
    ) {
      quality.push(`${role}-identity-or-counter-invalid`);
      continue;
    }
    const elapsedMs = time.at(-1) - time[0];
    const cpuDelta = rows.at(-1).cpuSeconds - first.cpuSeconds;
    if (!finiteNonnegative(elapsedMs) || elapsedMs < 1_000 || !finiteNonnegative(cpuDelta)) {
      quality.push(`${role}-duration-or-cpu-invalid`);
      continue;
    }
    const memory = rows.map((row) => row.workingSetKB / 1024);
    processMetrics[role] = {
      cpuCorePercent: ((cpuDelta * 1000) / elapsedMs) * 100,
      memoryStartMiB: memory[0],
      memoryEndMiB: memory.at(-1),
      memoryPeakMiB: Math.max(...memory),
      memoryDeltaMiB: memory.at(-1) - memory[0],
    };
  }
  const groupSize = Math.max(1, Math.floor(completedCycles.length / 3));
  return {
    eligible: quality.length === 0,
    reasons: quality,
    observedMs: time.length > 1 ? time.at(-1) - time[0] : null,
    completedCycles: completedCycles.length,
    earlyCycleMs: median(completedCycles.slice(0, groupSize).map((cycle) => cycle.durationMs)),
    lateCycleMs: median(completedCycles.slice(-groupSize).map((cycle) => cycle.durationMs)),
    processes: processMetrics,
  };
}

export function summarizeStabilityRuns(reports) {
  if (!Array.isArray(reports) || !reports.length) throw new Error('No stability runs');
  const runs = reports.map(summarizeStabilityRun);
  const eligible = runs.filter((run) => run.eligible);
  const metrics = {};
  for (const role of roles)
    for (const key of [
      'cpuCorePercent',
      'memoryStartMiB',
      'memoryEndMiB',
      'memoryPeakMiB',
      'memoryDeltaMiB',
    ]) {
      const values = eligible.map((run) => run.processes[role]?.[key]).filter(Number.isFinite);
      metrics[`${role}.${key}`] = {
        count: values.length,
        median: median(values),
        unit: key === 'cpuCorePercent' ? 'percent-of-one-core' : 'MiB',
      };
    }
  for (const key of ['earlyCycleMs', 'lateCycleMs']) {
    const values = eligible.map((run) => run[key]).filter(Number.isFinite);
    metrics[key] = { count: values.length, median: median(values), unit: 'ms' };
  }
  return {
    schemaVersion: 1,
    scope: STABILITY_SCOPE,
    runCount: reports.length,
    eligibleRunCount: eligible.length,
    observedRendererCrashes: reports.filter((report) => report.outcome === 'renderer-crash').length,
    observedCycleTimeouts: reports.filter((report) => report.outcome === 'cycle-timeout').length,
    observedHostErrors: reports.filter((report) => report.outcome === 'host-error').length,
    completedCycles: eligible.reduce((sum, run) => sum + run.completedCycles, 0),
    metrics,
    quality: { descriptiveOnly: eligible.length < 3, reasons: runs.map((run) => run.reasons) },
  };
}
