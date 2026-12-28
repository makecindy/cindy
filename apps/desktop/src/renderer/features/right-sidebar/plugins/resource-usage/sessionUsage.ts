import type { ProcessUsageEntry } from '../../../../../shared/processMonitor';

export type UsageRow = ProcessUsageEntry & { members?: ProcessUsageEntry[] };
export type Reading = Pick<ProcessUsageEntry, 'cpuPercent' | 'memoryKb'> & { time: number };
const HISTORY_MS = 300_000;
const CAPACITY = HISTORY_MS / 2_000 + 1;
type Series = { values: Float64Array; last: number; size: number };
export type Trends = Map<string, Series>;

export function processKey(entry: ProcessUsageEntry): string {
  return entry.processInstanceId ?? `${entry.pid}:${entry.registeredAtMs ?? entry.kind}`;
}

export function sessionRows(entries: ProcessUsageEntry[]): UsageRow[] {
  const rows: UsageRow[] = [];
  const sessions = new Map<string, number>();
  for (const entry of entries) {
    const index = entry.sessionId ? sessions.get(entry.sessionId) : undefined;
    if (index === undefined) {
      if (entry.sessionId) sessions.set(entry.sessionId, rows.length);
      rows.push(entry);
      continue;
    }
    let group = rows[index];
    if (!group.members) {
      group = { ...group, members: [group] };
      rows[index] = group;
    }
    group.members!.push(entry);
    group.terminable = false;
    group.cpuPercent += entry.cpuPercent;
    group.memoryKb += entry.memoryKb;
    group.processCount += entry.processCount;
    if (entry.registeredAtMs != null) {
      group.registeredAtMs = Math.min(group.registeredAtMs ?? Infinity, entry.registeredAtMs);
    }
  }
  return rows;
}

export function recordSample(previous: Trends, time: number, rows: UsageRow[]): Trends {
  const next: Trends = new Map();
  function record(key: string, entry: ProcessUsageEntry, series = previous.get(key)) {
    series ??= { values: new Float64Array(CAPACITY * 3), last: 0, size: 0 };
    const { values } = series;
    if (!series.size || values[series.last] !== time) {
      if (time < values[series.last]) series.size = 0;
      series.last = (series.last + 3) % values.length;
      series.size = Math.min(CAPACITY, series.size + 1);
    }
    values[series.last] = time;
    values[series.last + 1] = entry.cpuPercent;
    values[series.last + 2] = entry.memoryKb;
    next.set(key, series);
    return series;
  }
  for (const row of rows) {
    if (!row.members) {
      const series = record(processKey(row), row);
      if (row.sessionId) {
        const key = 'session:' + row.sessionId;
        const session = previous.get(key);
        if (session && session !== series) record(key, row, session);
        else next.set(key, series);
      }
      continue;
    }
    const key = 'session:' + row.sessionId;
    let group = previous.get(key);
    if (group && row.members.some(member => previous.get(processKey(member)) === group)) {
      group = { ...group, values: group.values.slice() };
    }
    record(key, row, group);
    for (const member of row.members) record(processKey(member), member);
  }
  return next;
}

export function readTrend({ values, last, size }: Series): Reading[] {
  const points: Reading[] = [];
  const cutoff = values[last] - HISTORY_MS;
  for (let i = 0, offset = last; i < size; i++) {
    if (values[offset] < cutoff) break;
    points.push({ time: values[offset], cpuPercent: values[offset + 1], memoryKb: values[offset + 2] });
    offset = offset === 0 ? values.length - 3 : offset - 3;
  }
  return points.reverse();
}
