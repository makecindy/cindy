import { describe, expect, it } from 'vitest';

import type { FileDiff, ReviewData, ReviewDiffSummaryEntry } from '@/lib/gitReview.types';

import {
  buildChangeGroups,
  buildChangeListEntries,
  changeStatusLetter,
  changeStatusTone,
  countChangeRows,
  driftedScopeDir,
  filterChangeRows,
  findChangeRow,
  splitChangePath,
  stepChangeEntryKey,
} from '../changeRows';
import { resolveChangeOpenRelPath } from '../changeOpenPath';

function diff(
  source: 'staged' | 'unstaged',
  path: string,
  patch: Partial<FileDiff> = {},
): FileDiff {
  return {
    id: `${source}:${path}`,
    source,
    path,
    oldPath: null,
    status: 'modified',
    kind: 'text',
    size: 10,
    additions: 1,
    deletions: 0,
    isBinary: false,
    isSubmodule: false,
    isTooLarge: false,
    mode: { old: null, new: null },
    index: { oldOid: null, newOid: null },
    rawHeader: '',
    rawPatch: '',
    hunks: [],
    error: null,
    ...patch,
  };
}

function reviewData(patch: Partial<ReviewData> = {}): ReviewData {
  return {
    scope: {
      sessionId: 's1',
      workdir: '/repo',
      worktreePath: null,
      workingDir: '/repo',
      repoRoot: '/repo',
      branch: 'main',
      headOid: null,
      isDetached: false,
      isUnborn: false,
      source: 'worktree',
      aheadBehind: { ahead: 0, behind: 0, upstream: null, stale: true },
      disabledReason: null,
      disabledMessage: null,
      resolutionChain: [],
    },
    status: {
      scope: {
        sessionId: 's1',
        workdir: '/repo',
        worktreePath: null,
        workingDir: '/repo',
        repoRoot: '/repo',
        branch: 'main',
        headOid: null,
        isDetached: false,
        isUnborn: false,
        source: 'worktree',
        aheadBehind: { ahead: 0, behind: 0, upstream: null, stale: true },
        disabledReason: null,
        disabledMessage: null,
        resolutionChain: [],
      },
      files: [],
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      unmergedCount: 0,
      inProgress: [],
      writeDisabledReasons: [],
      dirty: false,
    },
    diffs: { staged: [], unstaged: [], capped: { staged: null, unstaged: null } },
    summary: {
      sessionId: 's1',
      disabledReason: null,
      disabledMessage: null,
      totalFiles: 0,
      stagedFiles: 0,
      unstagedFiles: 0,
      untrackedFiles: 0,
      unmergedFiles: 0,
      dirty: false,
    },
    ...patch,
  };
}

function entry(
  source: 'staged' | 'unstaged',
  path: string,
  patch: Partial<ReviewDiffSummaryEntry> = {},
): ReviewDiffSummaryEntry {
  return {
    id: `${source}:${path}`,
    source,
    path,
    oldPath: null,
    status: 'modified',
    additions: 2,
    deletions: 3,
    changedLines: 5,
    changedBytes: 20,
    isBinary: false,
    isSubmodule: false,
    ...patch,
  };
}

describe('changeStatusLetter / changeStatusTone', () => {
  it.each([
    ['modified', 'M', 'modified'],
    ['added', 'A', 'added'],
    ['deleted', 'D', 'deleted'],
    ['renamed', 'R', 'neutral'],
    ['copied', 'C', 'neutral'],
    ['typechange', 'T', 'neutral'],
    ['untracked', 'U', 'added'],
    ['unmerged', '!', 'deleted'],
    ['unknown', '?', 'neutral'],
  ] as const)('%s renders %s with the %s tone', (status, letter, tone) => {
    expect(changeStatusLetter(status)).toBe(letter);
    expect(changeStatusTone(status)).toBe(tone);
  });
});

describe('buildChangeGroups', () => {
  it('splits diffs by source and keeps stats, renames and statuses', () => {
    const groups = buildChangeGroups(
      reviewData({
        diffs: {
          staged: [diff('staged', 'a.ts'), diff('staged', 'old.ts', { path: 'new.ts', oldPath: 'old.ts', status: 'renamed' })],
          unstaged: [
            diff('unstaged', 'b.ts', { additions: 4, deletions: 2 }),
            diff('unstaged', 'c.png', { status: 'untracked', isBinary: true }),
          ],
          capped: { staged: null, unstaged: null },
        },
      }),
    );
    expect(groups.staged.map((row) => row.key)).toEqual(['staged:a.ts', 'staged:new.ts']);
    expect(groups.unstaged.map((row) => row.key)).toEqual(['unstaged:b.ts', 'unstaged:c.png']);
    expect(groups.staged[1]).toMatchObject({
      source: 'staged',
      path: 'new.ts',
      oldPath: 'old.ts',
      status: 'renamed',
    });
    expect(groups.unstaged).toEqual([
      expect.objectContaining({ key: 'unstaged:b.ts', additions: 4, deletions: 2, isBinary: false }),
      expect.objectContaining({ key: 'unstaged:c.png', status: 'untracked', isBinary: true }),
    ]);
    expect(countChangeRows(groups)).toBe(4);
  });

  it('falls back to the capped summaries when a bucket is capped', () => {
    const groups = buildChangeGroups(
      reviewData({
        diffs: {
          staged: [],
          unstaged: [],
          capped: {
            staged: null,
            unstaged: {
              reason: 'file-count',
              stats: { fileCount: 2, totalChangedLines: 10, totalChangedBytes: 40 },
              files: [entry('unstaged', 'x.ts'), entry('unstaged', 'y.ts', { status: 'deleted' })],
            },
          },
        },
      }),
    );
    expect(groups.staged).toEqual([]);
    expect(groups.unstaged).toEqual([
      expect.objectContaining({ key: 'unstaged:x.ts', additions: 2, deletions: 3 }),
      expect.objectContaining({ key: 'unstaged:y.ts', status: 'deleted' }),
    ]);
  });

  it('marks unmerged files as conflicts instead of unknown', () => {
    const data = reviewData({
      diffs: {
        staged: [],
        unstaged: [diff('unstaged', 'conflict.ts', { status: 'unknown' })],
        capped: { staged: null, unstaged: null },
      },
    });
    data.status!.files = [
      {
        path: 'conflict.ts',
        oldPath: null,
        indexStatus: 'unmerged',
        worktreeStatus: 'unmerged',
        isUntracked: false,
        isUnmerged: true,
        isSubmodule: false,
        sources: ['unstaged'],
        rawXY: 'UU',
      },
    ];
    expect(buildChangeGroups(data).unstaged[0]?.status).toBe('unmerged');
  });
});

describe('filterChangeRows', () => {
  const groups = buildChangeGroups(
    reviewData({
      diffs: {
        staged: [],
        unstaged: [
          diff('unstaged', 'src/App.tsx'),
          diff('unstaged', 'docs/readme.md', { oldPath: 'docs/README.md', status: 'renamed' }),
        ],
        capped: { staged: null, unstaged: null },
      },
    }),
  );

  it('returns a copy for an empty query', () => {
    const rows = filterChangeRows(groups.unstaged, '  ');
    expect(rows.map((row) => row.path)).toEqual(['docs/readme.md', 'src/App.tsx']);
    expect(rows).not.toBe(groups.unstaged);
  });

  it('matches case-insensitively against the path and the previous path', () => {
    expect(filterChangeRows(groups.unstaged, 'app').map((row) => row.path)).toEqual(['src/App.tsx']);
    expect(filterChangeRows(groups.unstaged, 'README').map((row) => row.path)).toEqual(['docs/readme.md']);
    expect(filterChangeRows(groups.unstaged, 'nothing')).toEqual([]);
  });
});

describe('buildChangeListEntries', () => {
  const unstagedRow = buildChangeGroups(
    reviewData({ diffs: { staged: [], unstaged: [diff('unstaged', 'b.ts')], capped: { staged: null, unstaged: null } } }),
  ).unstaged[0]!;
  const stagedRow = buildChangeGroups(
    reviewData({ diffs: { staged: [diff('staged', 'a.ts')], unstaged: [], capped: { staged: null, unstaged: null } } }),
  ).staged[0]!;

  it('lists the working-tree group before the staged group and skips empty groups', () => {
    const entries = buildChangeListEntries({ unstaged: [unstagedRow], staged: [] }, new Set());
    expect(entries.map((item) => (item.type === 'group' ? `${item.source}:${item.count}` : item.row.key))).toEqual([
      'unstaged:1',
      'unstaged:b.ts',
    ]);
  });

  it('hides rows of a collapsed group but keeps its header', () => {
    const entries = buildChangeListEntries(
      { unstaged: [unstagedRow], staged: [stagedRow] },
      new Set(['unstaged']),
    );
    expect(entries.map((item) => (item.type === 'group' ? item.source : item.row.key))).toEqual([
      'unstaged',
      'staged',
      'staged:a.ts',
    ]);
  });
});

describe('lookup and keyboard stepping', () => {
  const groups = buildChangeGroups(
    reviewData({
      diffs: {
        staged: [diff('staged', 'a.ts')],
        unstaged: [diff('unstaged', 'b.ts'), diff('unstaged', 'c.ts')],
        capped: { staged: null, unstaged: null },
      },
    }),
  );
  const entries = buildChangeListEntries(groups, new Set());

  it('finds a row by selection', () => {
    expect(findChangeRow(groups, { source: 'staged', path: 'a.ts' })?.key).toBe('staged:a.ts');
    expect(findChangeRow(groups, { source: 'unstaged', path: 'a.ts' })).toBeNull();
    expect(findChangeRow(groups, null)).toBeNull();
  });

  it('walks visible entries through the group headers and clamps at both ends', () => {
    expect(entries.map((entry) => entry.key)).toEqual([
      'group:unstaged',
      'unstaged:b.ts',
      'unstaged:c.ts',
      'group:staged',
      'staged:a.ts',
    ]);
    expect(stepChangeEntryKey(entries, null, 1)).toBe('group:unstaged');
    expect(stepChangeEntryKey(entries, null, -1)).toBe('staged:a.ts');
    expect(stepChangeEntryKey(entries, 'group:unstaged', 1)).toBe('unstaged:b.ts');
    expect(stepChangeEntryKey(entries, 'unstaged:c.ts', 1)).toBe('group:staged');
    expect(stepChangeEntryKey(entries, 'group:staged', 1)).toBe('staged:a.ts');
    expect(stepChangeEntryKey(entries, 'staged:a.ts', 1)).toBe('staged:a.ts');
    expect(stepChangeEntryKey(entries, 'group:unstaged', -1)).toBe('group:unstaged');
    expect(stepChangeEntryKey([], 'unstaged:b.ts', 1)).toBeNull();
  });
});

describe('driftedScopeDir', () => {
  const scope = (patch: Record<string, unknown>) => ({ ...reviewData().scope, ...patch }) as ReviewData['scope'];

  it('follows the task into subfolders and other scope sources without complaint', () => {
    expect(driftedScopeDir(scope({ source: 'workingDir', workdir: '/repo' }))).toBeNull();
    expect(driftedScopeDir(scope({ source: 'worktree', workdir: '/repo' }))).toBeNull();
    expect(driftedScopeDir(scope({ source: 'telemetry', workdir: '/repo' }))).toBeNull();
    expect(driftedScopeDir(scope({ source: 'telemetry', workdir: '/repo/packages/app/' }))).toBeNull();
    expect(driftedScopeDir(scope({ source: 'remote', workdir: '/srv/site' }))).toBeNull();
    expect(driftedScopeDir(scope({ source: 'telemetry', workdir: null }))).toBeNull();
    expect(driftedScopeDir(scope({ source: 'telemetry', workingDir: null, workdir: '/elsewhere' }))).toBeNull();
  });

  it('names the folder the task last worked in when it lies outside the browsed one', () => {
    expect(driftedScopeDir(scope({ source: 'telemetry', workdir: '/opt/toolbox' }))).toBe('/opt/toolbox');
    expect(driftedScopeDir(scope({ source: 'telemetry', workdir: '/repo-other' }))).toBe('/repo-other');
    const windows = scope({ source: 'telemetry', workingDir: 'C:\\Work\\site', workdir: 'c:\\work\\site\\src' });
    expect(driftedScopeDir(windows)).toBeNull();
    expect(driftedScopeDir({ ...windows, workdir: 'D:\\tools' })).toBe('D:\\tools');
  });
});

describe('splitChangePath', () => {
  it('splits the file name from its parent directory', () => {
    expect(splitChangePath('app.ts')).toEqual({ name: 'app.ts', dir: '' });
    expect(splitChangePath('packages/core/src/index.ts')).toEqual({
      name: 'index.ts',
      dir: 'packages/core/src',
    });
  });
});

describe('resolveChangeOpenRelPath', () => {
  const base = diff('unstaged', 'packages/app.ts');

  it('uses the diff path as-is when the workdir is the repository root', () => {
    expect(resolveChangeOpenRelPath('/repo', '/repo', base)).toBe('packages/app.ts');
  });

  it('rebases the path when the workdir sits inside the repository', () => {
    expect(resolveChangeOpenRelPath('/repo/packages', '/repo', base)).toBe('app.ts');
  });

  it('offers nothing for files outside the workdir or files that no longer exist', () => {
    expect(resolveChangeOpenRelPath('/repo/apps', '/repo', base)).toBeNull();
    expect(resolveChangeOpenRelPath('/repo', '/repo', diff('unstaged', 'a.ts', { status: 'deleted' }))).toBeNull();
    expect(resolveChangeOpenRelPath('/repo', '/repo', diff('unstaged', 'vendor/x', { isSubmodule: true }))).toBeNull();
    expect(resolveChangeOpenRelPath('/repo', null, base)).toBeNull();
  });

  it('handles Windows-style roots case-insensitively', () => {
    expect(resolveChangeOpenRelPath('C:\\Work\\repo', 'c:\\work\\repo', base)).toBe('packages/app.ts');
    expect(resolveChangeOpenRelPath('C:\\Work\\other', 'C:\\Work\\repo', base)).toBeNull();
  });
});
