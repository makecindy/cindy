export type GitReviewCommitErrorKind = 'generic' | 'commit-failed';

export interface GitCommitFailureInput {
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly message: string;
  readonly timeoutMs?: number;
}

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

export function commitErrorFromGit(err: GitCommitFailureInput): GitReviewCommitError {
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
