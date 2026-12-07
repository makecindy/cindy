import path from 'node:path';
import {
  readOnlyGitExec,
  readOnlyStatusArgs,
  ReadOnlyGitUnavailableError,
  type ReadOnlyGitBudget,
} from '../../../desktop/src/main/worktree/readOnlyGit.js';
import type { WorktreeBrowseRepository } from './worktree-browse.js';

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

/**
 * Keep the index tied to the admitted checkout. The shared probe suppresses filter programs
 * (including LFS) and treats populated submodules as unknown. Git may refresh a split index's
 * shared timestamp, while the index contents and repository files stay unchanged.
 */
export async function readOnlyWorktreeStatusArgs(
  checkout: WorktreeBrowseRepository,
  budget: ReadOnlyGitBudget,
): Promise<string[]> {
  const { physical, gitDir } = checkout;
  const run = (args: readonly string[]) => readOnlyGitExec(args, physical, budget, { maxBuffer: MAX_OUTPUT_BYTES });
  const { stdout } = await run(['rev-parse', '--path-format=absolute', '--git-path', 'index']);
  const indexPath = stdout.replace(/\r?\n$/, '');
  if (!path.isAbsolute(indexPath) || path.relative(path.join(gitDir, 'index'), indexPath) !== '') {
    throw new ReadOnlyGitUnavailableError('Nonstandard worktree index path');
  }
  return readOnlyStatusArgs(physical, budget);
}
