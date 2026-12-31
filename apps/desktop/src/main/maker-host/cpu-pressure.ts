import os from 'node:os';

const SAMPLE_MS = 2_000;
const MAX_GAP_MS = 15_000;

function readTicks() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const { times } of cpus) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total, cores: cpus.length };
}

export function createCpuPressureReader(read = readTicks, now = () => performance.now()) {
  let previous: ReturnType<typeof readTicks> | undefined;
  let sampledAt = -Infinity;
  let lastDemand = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let hot = 0;
  let cool = 0;
  let limited = false;

  function sample(at: number) {
    if (at - sampledAt < SAMPLE_MS) return;
    const last = previous;
    const gap = at - sampledAt;
    sampledAt = at;
    try { previous = read(); } catch { previous = undefined; }
    const total = (previous?.total ?? 0) - (last?.total ?? 0);
    const idle = (previous?.idle ?? 0) - (last?.idle ?? 0);
    if (!previous || !last || gap > MAX_GAP_MS || !previous.cores || previous.cores !== last.cores
      || total <= 0 || idle < 0 || idle > total) {
      limited = false;
      hot = cool = 0;
      return;
    }
    hot = idle * 10 <= total ? hot + 1 : 0;
    cool = idle * 4 >= total ? cool + 1 : 0;
    if (hot >= 2) limited = true;
    if (cool >= 2) limited = false;
  }

  function refresh() {
    timer = undefined;
    const at = now();
    if (at - lastDemand > MAX_GAP_MS) return;
    sample(at);
    arm();
  }

  function arm() {
    if (timer) return;
    timer = setTimeout(refresh, SAMPLE_MS);
    timer.unref?.();
  }

  return () => {
    const at = now();
    if (at - lastDemand > MAX_GAP_MS) {
      previous = undefined;
      sampledAt = -Infinity;
    }
    sample(at);
    lastDemand = at;
    arm();
    return limited;
  };
}

export const underCpuPressure = createCpuPressureReader();

export function heavyCommandLimit(limit: number, capped: boolean): number {
  return capped && limit > 1 && underCpuPressure() ? Math.max(1, Math.floor(limit / 2)) : limit;
}
