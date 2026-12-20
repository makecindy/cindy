const fields = ['main', 'renderer', 'gpu', 'mainHeap', 'rendererHeap', 'nodes', 'jsEventListeners'];

function measure(rows, aggregate) {
  return Object.fromEntries(
    fields.map((key) => {
      const values = rows.map((row) => row[key]);
      return [key, values.length && values.every(Number.isFinite) ? aggregate(values) : null];
    }),
  );
}

export function summarizeMemory(rows) {
  const gpuPids = new Set(rows.map((row) => row.gpuPid).filter((pid) => pid != null));
  if (gpuPids.size > 1) throw new Error('GPU process restarted during measurement');
  return Object.fromEntries(
    Object.entries(Object.groupBy(rows, (row) => row.phase)).map(([phase, samples]) => {
      const settled = samples.filter((row) => row.kind === 'settled');
      if (settled.length !== 5) throw new Error('Incomplete settled samples for ' + phase);
      const afterGC = samples.find((row) => row.kind === 'afterGC');
      return [
        phase,
        {
          sampledPeak: measure(
            samples.filter((row) => row.kind !== 'afterGC'),
            (values) => Math.max(...values),
          ),
          settledMedian: measure(settled, (values) => values.sort((a, b) => a - b)[2]),
          afterGC: afterGC ? measure([afterGC], (values) => values[0]) : null,
        },
      ];
    }),
  );
}

export function checkTiming(rows, end) {
  const issues = [];
  if (end.suspends.length) issues.push('suspended');
  const phases = {};
  for (const name of ['active', 'paused', 'idle']) {
    const { startedAt, endedAt, durationMs, intervalMs } = end[name];
    const samples = rows.filter((row) => row.phase === name && row.kind === 'sample');
    const stamps = [startedAt, ...samples, endedAt];
    let maxGapMs = 0;
    let maxClockDriftMs = 0;
    for (let i = 1; i < stamps.length; i++) {
      const elapsed = stamps[i].ms - stamps[i - 1].ms;
      const wall = stamps[i].wallMs - stamps[i - 1].wallMs;
      maxGapMs = Math.max(maxGapMs, elapsed, wall);
      maxClockDriftMs = Math.max(maxClockDriftMs, Math.abs(wall - elapsed));
      if (elapsed < 0 || wall < 0) issues.push(name + ':clock-backwards');
    }
    const elapsedMs = endedAt.ms - startedAt.ms;
    const wallMs = endedAt.wallMs - startedAt.wallMs;
    const limitMs = intervalMs * 1.5 + 500;
    if (!samples.length || maxGapMs > limitMs) issues.push(name + ':missing-samples');
    if (elapsedMs < durationMs || wallMs < durationMs - 1000) issues.push(name + ':too-short');
    if (maxClockDriftMs > 1000 || Math.abs(elapsedMs - wallMs) > 1000)
      issues.push(name + ':clock-drift');
    phases[name] = {
      samples: samples.length,
      elapsedMs,
      wallMs,
      maxGapMs,
      limitMs,
      maxClockDriftMs,
    };
  }
  return { valid: issues.length === 0, issues, phases };
}
