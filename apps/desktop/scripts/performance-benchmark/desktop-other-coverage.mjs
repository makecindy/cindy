const known = new Set([
  'Browser',
  'Tab',
  'GPU',
  'Utility',
  'Zygote',
  'Sandbox helper',
  'Pepper Plugin',
  'Pepper Plugin Broker',
]);
export const positiveOther = (type) =>
  known.has(type) && !['Browser', 'Tab', 'GPU', 'Utility'].includes(type);
const nonnegative = (n) => Number.isFinite(n) && n >= 0;

export function desktopOtherCoverage(report) {
  const samples = report.samples;
  const types = new Set();
  const cpu = [],
    memory = [],
    growth = [],
    histories = new Map(),
    errors = { cpu: 0, memory: 0, growth: 0 };
  let valid = 0,
    present = 0,
    previous = -Infinity;
  const closeHistory = (key, h) => {
    if (h.count > 1) growth.push((h.last - h.first) / 1024);
    else errors.growth++;
    histories.delete(key);
  };
  for (const s of samples) {
    const rows = s?.processes;
    const usable =
      report.mode !== 'task-chain' &&
      s?.resourceQuality?.status === 'sampled' &&
      s.resourceQuality.droppedProcesses === 0 &&
      Array.isArray(rows) &&
      rows.length > 0 &&
      nonnegative(s.at) &&
      s.at > previous &&
      rows.every((p) => p && known.has(p.type) && Number.isSafeInteger(p.pid) && p.pid > 0) &&
      new Set(rows.map((p) => p.pid)).size === rows.length;
    const alive = new Set();
    if (usable) {
      previous = s.at;
      valid++;
      for (const p of rows) types.add(p.type);
      const others = rows.filter((p) => positiveOther(p.type));
      if (others.length) {
        present++;
        if (others.every((p) => nonnegative(p.cpu)))
          cpu.push(others.reduce((a, p) => a + p.cpu, 0));
        else errors.cpu++;
        if (others.every((p) => nonnegative(p.memoryKB)))
          memory.push(others.reduce((a, p) => a + p.memoryKB / 1024, 0));
        else errors.memory++;
        for (const p of others) {
          if (!nonnegative(p.memoryKB) || !Number.isFinite(p.createdAt) || p.createdAt <= 0) {
            errors.growth++;
            continue;
          }
          const key = p.pid + '/' + p.createdAt;
          const h = histories.get(key) ?? { first: p.memoryKB, count: 0 };
          h.last = p.memoryKB;
          h.count++;
          histories.set(key, h);
          alive.add(key);
        }
      }
    }
    for (const [key, h] of histories) if (!alive.has(key)) closeHistory(key, h);
  }
  for (const [key, h] of histories) closeHistory(key, h);
  const pending = report.resourceCapture?.inFlightAtStop ?? 0;
  const incomplete =
    report.partial === true ||
    report.coverage?.resources?.status === 'partial' ||
    report.coverage?.resources?.status === 'unavailable' ||
    pending > 0;
  return {
    cpu,
    memory,
    growth,
    errors,
    valid,
    present,
    windows: samples.length,
    types: [...types].sort(),
    incomplete,
  };
}
