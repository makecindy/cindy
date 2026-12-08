import type { ScheduleRun } from '@cindy/maker-scheduler';

export type RunHistoryDisplayEntry =
  | { kind: 'run'; key: string; run: ScheduleRun }
  | { kind: 'session'; key: string; sessionId: string; runs: ScheduleRun[] };

export type FoldedRunHistoryDisplayEntry =
  | RunHistoryDisplayEntry
  | { kind: 'skipped-group'; key: string; runs: ScheduleRun[] };

export function foldConsecutiveSkippedEntries(
  entries: readonly RunHistoryDisplayEntry[],
): FoldedRunHistoryDisplayEntry[] {
  const out: FoldedRunHistoryDisplayEntry[] = [];
  let i = 0;
  while (i < entries.length) {
    const cur = entries[i]!;
    if (cur.kind === 'run' && cur.run.status === 'skipped') {
      const chunk: ScheduleRun[] = [cur.run];
      let j = i + 1;
      while (j < entries.length) {
        const next = entries[j]!;
        if (next.kind === 'run' && next.run.status === 'skipped') {
          chunk.push(next.run);
          j += 1;
        } else {
          break;
        }
      }
      if (chunk.length >= 2) {
        out.push({
          kind: 'skipped-group',
          key: `skipped:${chunk[0]!.id}:${chunk[chunk.length - 1]!.id}`,
          runs: chunk,
        });
      } else {
        out.push(cur);
      }
      i = j;
      continue;
    }
    out.push(cur);
    i += 1;
  }
  return out;
}

export function groupRunsForHistory(
  runs: readonly ScheduleRun[],
  groupBySession: boolean,
): RunHistoryDisplayEntry[] {
  if (!groupBySession) {
    return runs.map((run) => ({ kind: 'run', key: run.id, run }));
  }

  const entries: RunHistoryDisplayEntry[] = [];
  const groups = new Map<string, Extract<RunHistoryDisplayEntry, { kind: 'session' }>>();
  for (const run of runs) {
    if (!run.sessionId) {
      entries.push({ kind: 'run', key: run.id, run });
      continue;
    }
    const existing = groups.get(run.sessionId);
    if (existing) {
      existing.runs.push(run);
      continue;
    }
    const group: Extract<RunHistoryDisplayEntry, { kind: 'session' }> = {
      kind: 'session',
      key: `session:${run.sessionId}`,
      sessionId: run.sessionId,
      runs: [run],
    };
    groups.set(run.sessionId, group);
    entries.push(group);
  }
  return entries;
}
