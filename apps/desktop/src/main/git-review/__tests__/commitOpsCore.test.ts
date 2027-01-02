import { describe, expect, it } from 'vitest';

import {
  commitErrorFromGit,
  GitReviewCommitError,
  type GitCommitFailureInput,
} from '../commitOpsCore.js';

function failure(overrides: Partial<GitCommitFailureInput> = {}): GitCommitFailureInput {
  return {
    args: ['commit', '-F', '-'],
    exitCode: 1,
    stdout: '',
    stderr: '',
    message: 'git commit -F - failed with exit code 1',
    ...overrides,
  };
}

describe('commitErrorFromGit', () => {
  it('classifies a non-zero commit exit as commit-failed and merges stdout and stderr', () => {
    const err = commitErrorFromGit(
      failure({ stdout: 'checking files\n', stderr: 'lint error in file.ts\n' }),
    );

    expect(err).toBeInstanceOf(GitReviewCommitError);
    expect(err.kind).toBe('commit-failed');
    expect(err.message).toBe('checking files\nlint error in file.ts');
    expect(err.stderr).toBe('lint error in file.ts\n');
  });

  it('classifies a commit timeout as commit-failed and keeps timeout message with partial output', () => {
    const err = commitErrorFromGit(
      failure({
        exitCode: null,
        timeoutMs: 120_000,
        stdout: 'running checks\n',
        stderr: 'still waiting\n',
        message: 'git commit -F - timed out after 120000ms',
      }),
    );

    expect(err.kind).toBe('commit-failed');
    expect(err.message).toBe('git commit -F - timed out after 120000ms\nrunning checks\nstill waiting');
  });

  it('falls back to err.message when stdout and stderr are empty', () => {
    const err = commitErrorFromGit(failure({ message: 'git commit exited silently' }));

    expect(err.kind).toBe('commit-failed');
    expect(err.message).toBe('git commit exited silently');
  });

  it('keeps non-commit commands as generic errors', () => {
    const addErr = commitErrorFromGit(
      failure({ args: ['add', '-A', '--', ':/'], stderr: 'permission denied\n' }),
    );
    const revParseErr = commitErrorFromGit(
      failure({ args: ['rev-parse', 'HEAD'], stderr: 'not a valid object name\n' }),
    );

    expect(addErr.kind).toBe('generic');
    expect(addErr.message).toBe('permission denied');
    expect(revParseErr.kind).toBe('generic');
    expect(revParseErr.message).toBe('not a valid object name');
  });

  it('keeps a commit that never exited or timed out as a generic error', () => {
    const spawnErr = commitErrorFromGit(
      failure({
        exitCode: null,
        timeoutMs: undefined,
        message: 'git commit -F - failed: spawn git ENOENT',
      }),
    );

    expect(spawnErr.kind).toBe('generic');
    expect(spawnErr.message).toBe('git commit -F - failed: spawn git ENOENT');
  });
});
