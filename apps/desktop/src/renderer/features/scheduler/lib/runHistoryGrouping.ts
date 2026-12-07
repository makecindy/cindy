import type { ScheduleRun } from '@cindy/maker-scheduler';

export type RunHistoryDisplayEntry =
  | { kind: 'run'; key: string; run: ScheduleRun }
  | { kind: 'session'; key: string; sessionId: string; runs: ScheduleRun[] };

export type FoldedRunHistoryDisplayEntry =
  | RunHistoryDisplayEntry
  | { kind: 'skipped-group'; key: string; runs: ScheduleRun[] };

/**
 * 将相邻 2 条及以上的独立 skipped 运行记录折叠成一条聚合行，
 * 避免高频心跳前置检查跳过占满整屏；单条跳过和会话分组保持原样。
 */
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

/**
 * 持续会话按 sessionId 二次分组，但不丢弃任何 run；无 sessionId 的失败/跳过记录
 * 保持原位置独立展示。非持续会话维持原来的逐 run 平铺。
 */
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
