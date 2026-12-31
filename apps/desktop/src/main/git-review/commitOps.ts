import { GitRunError, runGit } from './gitRunner.js';
import type { ReviewScope, ReviewStatus } from './types.js';

const GIT_WRITE_MAX_STDOUT_BYTES = 4 * 1024 * 1024;

export interface CommitStagedChangesOptions {
  includeUnstaged?: boolean;
}

export type GitReviewCommitErrorKind = 'generic' | 'commit-failed';

export class GitReviewCommitError extends Error {
  readonly stderr?: string;
  readonly kind: GitReviewCommitErrorKind;

  constructor(message: string, stderr?: string, kind: GitReviewCommitErrorKind = 'generic') {
    super(message);
    this.name = 'GitReviewCommitError';
    this.stderr = stderr;
    this.kind = kind;
  }
}

function commitErrorFromGit(err: GitRunError): GitReviewCommitError {
  const timedOut = err.timeoutMs !== undefined;
  const ranCommit = err.args[0] === 'commit' && (timedOut || err.exitCode !== null);
  const output = [timedOut ? err.message : '', err.stdout, err.stderr]
    .map((part) => part.trim())
    .filter(Boolean)
    .join('\n');
  return new GitReviewCommitError(
    output || err.message,
    err.stderr,
    ranCommit ? 'commit-failed' : 'generic',
  );
}

function assertCanCommit(
  scope: ReviewScope,
  status: ReviewStatus,
  message: string,
  options: CommitStagedChangesOptions,
): string {
  if (scope.disabledReason || !scope.repoRoot) {
    throw new GitReviewCommitError(scope.disabledMessage ?? 'git review is unavailable');
  }
  if (message.trim() === '') throw new GitReviewCommitError('commit message is required');
  if (status.writeDisabledReasons.length > 0) {
    throw new GitReviewCommitError(`git commit is disabled: ${status.writeDisabledReasons.join(', ')}`);
  }
  if (options.includeUnstaged && !status.dirty) {
    throw new GitReviewCommitError('there are no changes to commit');
  }
  if (!options.includeUnstaged && status.stagedCount === 0) {
    throw new GitReviewCommitError('there are no staged changes to commit');
  }
  return scope.repoRoot;
}

export async function commitStagedChanges(
  scope: ReviewScope,
  status: ReviewStatus,
  message: string,
  options: CommitStagedChangesOptions = {},
): Promise<{ commitOid: string; stdout: string; stderr: string }> {
  const repoRoot = assertCanCommit(scope, status, message, options);
  try {
    if (options.includeUnstaged) {
      await runGit(['add', '-A', '--', ':/'], {
        cwd: repoRoot,
        timeoutMs: 120_000,
        settleAfterExit: true,
      });
    }
    const result = await runGit(['commit', '-F', '-'], {
      cwd: repoRoot,
      stdin: message,
      timeoutMs: 120_000,
      maxStdoutBytes: GIT_WRITE_MAX_STDOUT_BYTES,
      settleAfterExit: true,
    });
    const { stdout } = await runGit(['rev-parse', 'HEAD'], { cwd: repoRoot });
    return { commitOid: stdout.trim(), stdout: result.stdout, stderr: result.stderr };
  } catch (err) {
    if (err instanceof GitRunError) {
      throw commitErrorFromGit(err);
    }
    throw err;
  }
}
