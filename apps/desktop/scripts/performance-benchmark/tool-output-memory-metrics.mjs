export const H5_SCOPE = 'isolated-electron-synthetic-tool-output-card';
export const H5_SIZES = Object.freeze([65_536, 1_048_576, 4_194_304]);
const ROLES = ['main', 'renderer', 'tool-host'];
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
};

/** Require phase coverage and stable process identity before any peak claim. */
export function summarizeToolOutputRun(report) {
  const reasons = [];
  if (report?.scope !== H5_SCOPE || !H5_SIZES.includes(report.bytes)
    || !Array.isArray(report.samples) || report.samples.length < 20)
    throw new Error('Invalid H5 report');
  if (report.outcome !== 'completed') reasons.push('run-not-completed');
  if (!report.hidden || !report.offscreen || !report.childAlive) reasons.push('isolation-or-child-invalid');
  if (report.pageErrors !== 0 || report.externalRequests !== 0) reasons.push('page-or-network-error');
  if ((report.cardMode === 'discarded'
      ? report.acknowledgedBytes !== report.bytes || report.renderedBytes !== null || report.retainedBytes !== 0
      : report.renderedBytes !== report.bytes || (report.retainedBytes != null && report.retainedBytes !== report.bytes))
    || report.clearedBytes !== 0)
    reasons.push('render-delivery-invalid');
  const { baselineEndAt, clearAt, endedAt } = report.phases ?? {};
  if (![baselineEndAt, clearAt, endedAt].every(Number.isFinite)
    || !(baselineEndAt < clearAt && clearAt + 3_000 < endedAt))
    reasons.push('phase-timeline-invalid');
  const processes = {};
  for (const role of ROLES) {
    const rows = report.samples.map((sample) => ({
      at: sample.atEpochMs,
      process: sample.processes?.find((item) => item.role === role),
    }));
    const pid = rows[0]?.process?.pid;
    if (!Number.isSafeInteger(pid) || pid <= 0
      || rows.some(({ at, process }, index) => !Number.isFinite(at)
        || (index > 0 && at <= rows[index - 1].at)
        || process?.pid !== pid || !Number.isFinite(process?.workingSetKB)
        || process.workingSetKB <= 0)) {
      reasons.push(`${role}-identity-or-counter-invalid`);
      continue;
    }
    const baseline = rows.filter(({ at }) => at <= baselineEndAt && at >= baselineEndAt - 600)
      .map(({ process }) => process.workingSetKB / 1024);
    const loaded = rows.filter(({ at }) => at > baselineEndAt && at < clearAt)
      .map(({ process }) => process.workingSetKB / 1024);
    const recovery = rows.filter(({ at }) => at >= clearAt + 3_000 && at <= endedAt)
      .map(({ process }) => process.workingSetKB / 1024);
    if (baseline.length < 3 || loaded.length < 3 || recovery.length < 3) {
      reasons.push(`${role}-phase-coverage-invalid`);
      continue;
    }
    const baselineMiB = median(baseline);
    const peakMiB = Math.max(...loaded);
    const recoveryMiB = median(recovery);
    processes[role] = {
      pid,
      baselineMiB,
      peakMiB,
      recoveryMiB,
      peakAboveBaselineMiB: peakMiB - baselineMiB,
      residualAboveBaselineMiB: recoveryMiB - baselineMiB,
      peakToRecoveryMiB: peakMiB - recoveryMiB,
    };
  }
  return { eligible: reasons.length === 0, reasons, processes };
}

export function summarizeToolOutputRuns(reports) {
  const runs = reports.map(summarizeToolOutputRun);
  if (!reports.length || runs.some((run) => !run.eligible))
    throw new Error('H5 requires all eligible runs');
  const sizes = Object.fromEntries(H5_SIZES.filter((bytes) =>
    reports.some((report) => report.bytes === bytes)).map((bytes) => {
    const selected = runs.filter((_, index) => reports[index].bytes === bytes);
    return [bytes, Object.fromEntries(ROLES.map((role) => [role, {
      count: selected.length,
      peakAboveBaselineMiB: selected.map((run) => run.processes[role].peakAboveBaselineMiB),
      residualAboveBaselineMiB: selected.map((run) => run.processes[role].residualAboveBaselineMiB),
      medianPeakAboveBaselineMiB: median(selected.map((run) => run.processes[role].peakAboveBaselineMiB)),
      medianResidualAboveBaselineMiB: median(selected.map((run) => run.processes[role].residualAboveBaselineMiB)),
    }]))];
  }));
  return { schemaVersion: 1, scope: H5_SCOPE, status: 'passed', runCount: reports.length, sizes };
}
