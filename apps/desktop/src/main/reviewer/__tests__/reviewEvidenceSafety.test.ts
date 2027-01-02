import path from 'node:path';

import { describe, expect, it } from 'vitest';

import type { FileDiff, ReviewDiffBucket } from '../../../shared/gitReviewWire.js';
import type { TurnChangeSetDetail } from '../../../shared/turnChangeSet.js';
import {
  reviewChangeSetContentPaths,
  sanitizeReviewChangeSet,
  sanitizeReviewDiffBucket,
  usableReviewChangeSet,
} from '../reviewEvidenceSafety.js';

function fileDiff(overrides: Partial<FileDiff> = {}): FileDiff {
  return {
    id: 'file-1',
    source: 'unstaged',
    path: 'src/a.ts',
    oldPath: null,
    status: 'modified',
    kind: 'text',
    size: 12,
    additions: 1,
    deletions: 1,
    isBinary: false,
    isSubmodule: false,
    isTooLarge: false,
    mode: { old: null, new: null },
    index: { oldOid: null, newOid: null },
    rawHeader: 'diff --git a/src/a.ts b/src/a.ts',
    rawPatch: '@@ -1 +1 @@\n-old\n+new',
    hunks: [],
    error: null,
    ...overrides,
  };
}

describe('review Git evidence safety', () => {
  it('removes sensitive staged, unstaged, renamed, and capped paths', () => {
    const bucket: ReviewDiffBucket = {
      staged: [
        fileDiff({ source: 'staged', path: '.env.local', rawPatch: '+SECRET=value' }),
        fileDiff({ source: 'staged', id: 'safe', path: 'src/safe.ts' }),
      ],
      unstaged: [
        fileDiff({
          id: 'renamed-secret',
          path: 'notes.txt',
          oldPath: 'credentials.json',
          status: 'renamed',
        }),
      ],
      capped: {
        staged: {
          reason: 'file-count',
          stats: { fileCount: 2, totalChangedLines: 2, totalChangedBytes: 20 },
          files: [
            {
              id: 'key',
              source: 'staged',
              path: 'private.pem',
              oldPath: null,
              status: 'modified',
              additions: 1,
              deletions: 0,
              changedLines: 1,
              changedBytes: 10,
              isBinary: false,
              isSubmodule: false,
            },
          ],
        },
        unstaged: null,
      },
    };

    const result = sanitizeReviewDiffBucket(bucket);

    expect(result.value.staged.map((diff) => diff.path)).toEqual(['src/safe.ts']);
    expect(result.value.unstaged).toEqual([]);
    expect(result.value.capped?.staged?.files).toEqual([]);
    expect(result.omittedSensitiveFiles).toBe(3);
    expect(JSON.stringify(result.value)).not.toContain('SECRET=value');
    expect(JSON.stringify(result.value)).not.toContain('credentials.json');
  });

  it('marks the latest-turn fallback partial when sensitive diffs are omitted', () => {
    const changeSet: TurnChangeSetDetail = {
      id: 'turn-1',
      sessionId: 'source-1',
      anchorClientId: 'message-1',
      provider: 'codex',
      providerTurnId: null,
      cwd: '/repo',
      state: 'complete',
      workspaceState: 'applied',
      isReversible: true,
      incompleteReasons: [],
      createdAt: 1,
      completedAt: 2,
      files: [
        {
          id: 'secret',
          path: '.env',
          oldPath: null,
          status: 'modified',
          additions: 1,
          deletions: 0,
        },
      ],
      fileCount: 1,
      additions: 1,
      deletions: 0,
      diffs: [fileDiff({ path: '.env', rawPatch: '+TOKEN=secret' })],
    };

    const result = sanitizeReviewChangeSet(changeSet);

    expect(result.value?.diffs).toEqual([]);
    expect(result.value?.files).toEqual([]);
    expect(result.value?.incompleteReasons).toContain('sensitive-file');
    expect(JSON.stringify(result.value)).not.toContain('TOKEN=secret');
  });
});

describe('review change set content paths', () => {
  const abs = (...segments: string[]) => path.resolve(...segments);

  function changeSet(
    files: TurnChangeSetDetail['files'],
    cwd = '/repo',
    overrides: Partial<TurnChangeSetDetail> = {},
  ): TurnChangeSetDetail {
    return {
      id: 'turn-1',
      sessionId: 'source-1',
      anchorClientId: 'message-1',
      provider: 'codex',
      providerTurnId: null,
      cwd,
      state: 'complete',
      workspaceState: 'applied',
      isReversible: true,
      incompleteReasons: [],
      createdAt: 1,
      completedAt: 2,
      files,
      fileCount: files.length,
      additions: 0,
      deletions: 0,
      diffs: [],
      ...overrides,
    };
  }

  function file(path: string, oldPath: string | null = null): TurnChangeSetDetail['files'][number] {
    return { id: path, path, oldPath, status: 'modified', additions: 1, deletions: 0 };
  }

  it('does not make incomplete Claude Bash history a prerequisite for current Git review', () => {
    const captured = changeSet([], '/repo', {
      provider: 'claude-code', state: 'partial', isReversible: false,
      incompleteReasons: ['opaque-tool', 'concurrent-workspace'],
    });
    expect(reviewChangeSetContentPaths(captured, '/repo').truncated).toBe(true);
    expect(usableReviewChangeSet(captured, '/repo', { hasGitBaseline: true, hasExplicitArtifacts: false })).toBeNull();
    expect(usableReviewChangeSet(captured, '/repo', { hasGitBaseline: false, hasExplicitArtifacts: true })).toBeNull();
    expect(usableReviewChangeSet(captured, '/repo', { hasGitBaseline: false, hasExplicitArtifacts: false })).toBe(captured);
    const complete = changeSet([file('src/a.ts')]);
    expect(usableReviewChangeSet(complete, '/repo', { hasGitBaseline: true, hasExplicitArtifacts: false })).toBe(complete);
  });

  it('resolves changed and renamed-from paths against the recorded cwd', () => {
    expect(
      reviewChangeSetContentPaths(
        changeSet([file('src/a.ts'), file('docs/new.md', 'docs/old.md')]),
        '/other',
      ).paths.sort(),
    ).toEqual(
      [abs('/repo', 'docs/new.md'), abs('/repo', 'docs/old.md'), abs('/repo', 'src/a.ts')].sort(),
    );
  });

  it('returns nothing when there is no change set', () => {
    expect(reviewChangeSetContentPaths(null, '/repo')).toEqual({ paths: [], truncated: false });
  });

  it('falls back to the working directory when the change set has no cwd', () => {
    expect(
      reviewChangeSetContentPaths(changeSet([file('src/a.ts')], ''), '/fallback').paths,
    ).toEqual([abs('/fallback', 'src/a.ts')]);
  });

  it('refuses escapes, absolute paths and credential files', () => {
    expect(
      reviewChangeSetContentPaths(
        changeSet([
          file('../outside.ts'),
          file('a/../../outside.ts'),
          file('/etc/passwd'),
          file('.env'),
          file('config/credentials.json'),
        ]),
        '/repo',
      ).paths,
    ).toEqual([]);
  });

  it('keeps ordinary filenames that begin with two dots', () => {
    expect(
      reviewChangeSetContentPaths(
        changeSet([file('..config/result.md'), file('..report')]),
        '/repo',
      ).paths.sort(),
    ).toEqual([abs('/repo', '..config/result.md'), abs('/repo', '..report')].sort());
  });

  it('keeps a confined new path when only its rename source is unsafe', () => {
    expect(
      reviewChangeSetContentPaths(changeSet([file('renamed.ts', '../secret.ts')]), '/repo').paths,
    ).toEqual([abs('/repo', 'renamed.ts')]);
  });

  it('deduplicates paths reached through more than one entry', () => {
    expect(
      reviewChangeSetContentPaths(changeSet([file('src/a.ts'), file('src/a.ts')]), '/repo').paths,
    ).toEqual([abs('/repo', 'src/a.ts')]);
  });

  it('recovers files that the summarized list dropped but the patch still names', () => {
    const result = reviewChangeSetContentPaths(
      changeSet([file('kept.ts')], '/repo', {
        fileCount: 2,
        diffs: [fileDiff({ path: 'dropped.ts' })],
      }),
      '/repo',
    );

    expect(result.paths.sort()).toEqual(
      [abs('/repo', 'dropped.ts'), abs('/repo', 'kept.ts')].sort(),
    );
    expect(result.truncated).toBe(false);
  });

  it('reports truncation when the change set names fewer files than it counts', () => {
    const result = reviewChangeSetContentPaths(
      changeSet([file('kept.ts')], '/repo', { fileCount: 51 }),
      '/repo',
    );

    expect(result.paths).toEqual([abs('/repo', 'kept.ts')]);
    expect(result.truncated).toBe(true);
  });

  it('does not treat a rename as two files when judging truncation', () => {
    expect(
      reviewChangeSetContentPaths(changeSet([file('new.ts', 'old.ts')], '/repo'), '/repo')
        .truncated,
    ).toBe(false);
  });

  it('does not let a rename hide a file the summary dropped', () => {
    expect(
      reviewChangeSetContentPaths(
        changeSet([file('new.ts', 'old.ts')], '/repo', { fileCount: 2 }),
        '/repo',
      ).truncated,
    ).toBe(true);
  });

  it('treats deliberately redacted credential files as accounted for', () => {
    const sanitized = sanitizeReviewChangeSet(
      changeSet([file('src/a.ts'), file('.env')], '/repo', {
        diffs: [fileDiff({ path: 'src/a.ts' }), fileDiff({ path: '.env' })],
      }),
    );

    const result = reviewChangeSetContentPaths(sanitized.value, '/repo');

    expect(sanitized.value?.incompleteReasons).toContain('sensitive-file');
    expect(result.paths).toEqual([abs('/repo', 'src/a.ts')]);
    expect(result.truncated).toBe(false);
  });

  it('fails closed when the turn changed something it could not enumerate', () => {
    const result = reviewChangeSetContentPaths(
      changeSet([], '/repo', { fileCount: 0, incompleteReasons: ['opaque-tool'] }),
      '/repo',
    );

    expect(result.paths).toEqual([]);
    expect(result.truncated).toBe(true);
  });

  it('fails closed for an unenumerable gap even alongside recorded files', () => {
    expect(
      reviewChangeSetContentPaths(
        changeSet([file('src/a.ts')], '/repo', { incompleteReasons: ['diff-too-large'] }),
        '/repo',
      ).truncated,
    ).toBe(true);
  });

  it('does not treat redaction alone as an unenumerable gap', () => {
    expect(
      reviewChangeSetContentPaths(
        changeSet([file('src/a.ts')], '/repo', { incompleteReasons: ['sensitive-file'] }),
        '/repo',
      ).truncated,
    ).toBe(false);
  });

  it('still fails closed when redaction cannot explain the whole shortfall', () => {
    const sanitized = sanitizeReviewChangeSet(
      changeSet([file('src/a.ts'), file('.env')], '/repo', {
        fileCount: 3,
        diffs: [fileDiff({ path: 'src/a.ts' }), fileDiff({ path: '.env' })],
      }),
    );

    expect(reviewChangeSetContentPaths(sanitized.value, '/repo').truncated).toBe(true);
  });

  it.each([
    '/repo/.claude/worktrees/topic',
    '/home/user/.codex/worktrees/ab12/repo',
  ])(
    'keeps normal source paths inside %s while still refusing internal credential files',
    (worktreeDir) => {
      const result = reviewChangeSetContentPaths(
        changeSet(
          [
            file('src/index.ts'),
            file('.env'),
            file('.claude/settings.json'),
            file('.codex/auth.json'),
          ],
          worktreeDir,
        ),
        worktreeDir,
      );

      expect(result.paths).toEqual([abs(worktreeDir, 'src/index.ts')]);
    },
  );

  it.each(['/home/user/.claude', '/home/user/.codex', '/home/user/.claude/worktrees'])(
    'refuses files when cwd itself is a sensitive root %s',
    (sensitiveRoot) => {
      const result = reviewChangeSetContentPaths(
        changeSet([file('settings.json')], sensitiveRoot),
        sensitiveRoot,
      );

      expect(result.paths).toEqual([]);
    },
  );
});
