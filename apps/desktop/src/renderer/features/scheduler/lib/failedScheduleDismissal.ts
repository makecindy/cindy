import { compareFailedScheduleRuns, type FailedScheduleRunSnapshot } from '@cindy/maker-shared/schedule-model';
export { compareFailedScheduleRuns, type FailedScheduleRunSnapshot } from '@cindy/maker-shared/schedule-model';

export function failedScheduleDismissalPrefix(ownerId: string, sessionId: string): string {
  return `scheduleFailureDismissal:${JSON.stringify([ownerId, sessionId])}:`;
}

function readRecords(prefix: string) {
  const records: Array<{ key: string; run: FailedScheduleRunSnapshot }> = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(prefix)) continue;
    try {
      const snapshot = JSON.parse(key.slice(prefix.length));
      if (
        Array.isArray(snapshot) &&
        snapshot.length === 2 &&
        typeof snapshot[1] === 'string' &&
        typeof snapshot[0] === 'number' &&
        Number.isFinite(snapshot[0])
      ) {
        records.push({ key, run: { firedAt: snapshot[0], runId: snapshot[1] } });
      }
    } catch {
    }
  }
  return records.sort((a, b) => compareFailedScheduleRuns(b.run, a.run));
}

export function readLatestDismissedScheduleFailure(
  prefix: string | null,
): FailedScheduleRunSnapshot | null {
  try {
    return prefix ? (readRecords(prefix)[0]?.run ?? null) : null;
  } catch {
    return null;
  }
}

export function dismissScheduleFailure(prefix: string, run: FailedScheduleRunSnapshot): void {
  localStorage.setItem(`${prefix}${JSON.stringify([run.firedAt, run.runId])}`, '1');
  const records = readRecords(prefix);
  for (const record of records.slice(1)) localStorage.removeItem(record.key);
}
