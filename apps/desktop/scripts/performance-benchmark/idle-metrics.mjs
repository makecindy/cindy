const roles = ['main', 'renderer'];
const nonnegative = (value) => Number.isFinite(value) && value >= 0;

export function summarizeIdlePhase(phase) {
  if (
    !Array.isArray(phase?.samples) ||
    phase.samples.length < 3 ||
    phase?.hidden !== true ||
    phase?.offscreen !== true ||
    phase?.documentVisible !== true ||
    phase?.networkBlockedRequests !== 0
  )
    throw new Error('Idle phase is missing or not isolated');
  const samples = phase.samples;
  for (let i = 0; i < samples.length; i++) {
    const item = samples[i];
    if (
      !Number.isFinite(item?.atEpochMs) ||
      !nonnegative(item.collectionMs) ||
      !Array.isArray(item.processes) ||
      item.processes.length !== 2 ||
      (i > 0 && item.atEpochMs <= samples[i - 1].atEpochMs)
    )
      throw new Error('Invalid idle sample');
  }
  const durationMs = samples.at(-1).atEpochMs - samples[0].atEpochMs;
  if (durationMs < 1000) throw new Error('Idle phase is too short');
  const processes = {};
  for (const role of roles) {
    const rows = samples.map((sample) => sample.processes.find((process) => process.role === role));
    const first = rows[0];
    if (
      !first ||
      !Number.isSafeInteger(first.pid) ||
      first.pid <= 0 ||
      !nonnegative(first.createdAt) ||
      rows.some(
        (row) =>
          !row ||
          row.pid !== first.pid ||
          row.createdAt !== first.createdAt ||
          !nonnegative(row.cpuSeconds) ||
          !nonnegative(row.workingSetKB),
      )
    )
      throw new Error('Idle process identity or counter changed');
    const cpuDeltaSeconds = rows.at(-1).cpuSeconds - first.cpuSeconds;
    if (!nonnegative(cpuDeltaSeconds)) throw new Error('Idle CPU counter went backwards');
    const memoryMiB = rows.map((row) => row.workingSetKB / 1024).sort((a, b) => a - b);
    processes[role] = {
      cpuCorePercent: ((cpuDeltaSeconds * 1000) / durationMs) * 100,
      memoryMedianMiB: memoryMiB[Math.floor(memoryMiB.length / 2)],
      memoryStartMiB: rows[0].workingSetKB / 1024,
      memoryEndMiB: rows.at(-1).workingSetKB / 1024,
    };
  }
  const collectionMs = samples.reduce((sum, sample) => sum + sample.collectionMs, 0);
  // This is a wall-time upper bound for synchronous polling work, not a CPU
  // correction. It includes sampling both roles and cannot be subtracted.
  return {
    durationMs,
    sampleCount: samples.length,
    processes,
    samplerWallMs: collectionMs,
    samplerWallPercentUpperBound: (collectionMs / durationMs) * 100,
  };
}

export function summarizeIdleRuns(runs) {
  if (!Array.isArray(runs) || !runs.length) throw new Error('No idle runs');
  const phases = runs.map((run) => ({
    blank: summarizeIdlePhase(run.blank),
    companion: summarizeIdlePhase(run.companion),
  }));
  const metrics = {};
  for (const phase of ['blank', 'companion'])
    for (const role of roles) {
      const values = phases
        .map((item) => item[phase].processes[role].cpuCorePercent)
        .sort((a, b) => a - b);
      const mid = Math.floor(values.length / 2);
      metrics[`${phase}.${role}.cpuCorePercent`] = {
        unit: 'percent-of-one-core',
        count: values.length,
        median: values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2,
        min: values[0],
        max: values.at(-1),
      };
    }
  return {
    schemaVersion: 1,
    scope: 'offscreen-electron-companion-idle',
    runs: runs.length,
    metrics,
  };
}
