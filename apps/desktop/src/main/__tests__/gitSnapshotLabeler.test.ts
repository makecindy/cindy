import { describe, expect, it } from 'vitest';

import { deterministicLabel } from '../git-snapshot/gitSnapshotLabeler';

describe('gitSnapshotLabeler', () => {
  it('formats a deterministic label from staged diffStat file names', () => {
    expect(
      deterministicLabel(' src/login.ts | 12 ++++++++\n src/api.ts | 3 +-\n 2 files changed'),
    ).toBe('改动 2 个文件: login.ts, api.ts');
    expect(
      deterministicLabel(
        ' src/a.ts | 1 +\n src/b.ts | 2 +\n src/c.ts | 3 +\n 3 files changed',
      ),
    ).toBe('改动 3 个文件: a.ts, b.ts');
    expect(deterministicLabel(' src\\nested\\login.ts | 1 +\n test/login.ts | 1 +')).toBe(
      '改动 login.ts',
    );
    expect(deterministicLabel('')).toBe('保存改动');
    expect(deterministicLabel(' 0 files changed')).toBe('保存改动');
  });
});
