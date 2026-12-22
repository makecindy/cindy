import { describe, expect, it } from 'vitest';
import type { ScheduleRun } from '@cindy/maker-scheduler';

import {
  foldConsecutiveSkippedEntries,
  groupRunsForHistory,
} from '../runHistoryGrouping';

function run(
  id: string,
  sessionId?: string,
  status: ScheduleRun['status'] = 'success',
): ScheduleRun {
  return {
    id,
    scheduleId: 'schedule-1',
    sessionId,
    firedAt: Number(id.replace(/\D/g, '')) || 1,
    status,
  };
}

describe('groupRunsForHistory', () => {
  it('keeps non-persistent schedules flat', () => {
    expect(groupRunsForHistory([run('r3', 'shared'), run('r2', 'shared')], false)).toEqual([
      { kind: 'run', key: 'r3', run: run('r3', 'shared') },
      { kind: 'run', key: 'r2', run: run('r2', 'shared') },
    ]);
  });

  it('groups persistent runs by session without dropping standalone failures', () => {
    const entries = groupRunsForHistory([
      run('r5', 'current'),
      run('r4'),
      run('r3', 'current'),
      run('r2', 'historical'),
      run('r1', 'historical'),
    ], true);

    expect(entries).toEqual([
      { kind: 'session', key: 'session:current', sessionId: 'current', runs: [run('r5', 'current'), run('r3', 'current')] },
      { kind: 'run', key: 'r4', run: run('r4') },
      { kind: 'session', key: 'session:historical', sessionId: 'historical', runs: [run('r2', 'historical'), run('r1', 'historical')] },
    ]);
  });
});

describe('foldConsecutiveSkippedEntries', () => {
  it('folds 2+ adjacent skipped runs while keeping single skipped runs and other statuses flat', () => {
    const s4 = run('r4', undefined, 'skipped');
    const s3 = run('r3', undefined, 'skipped');
    const ok = run('r2', 'sess-1', 'success');
    const s1 = run('r1', undefined, 'skipped');
    const entries = groupRunsForHistory([s4, s3, ok, s1], false);

    expect(foldConsecutiveSkippedEntries(entries)).toEqual([
      { kind: 'skipped-group', key: 'skipped:r4:r3', runs: [s4, s3] },
      { kind: 'run', key: 'r2', run: ok },
      { kind: 'run', key: 'r1', run: s1 },
    ]);
  });
});
