import { createReadOnlyGitBudget, readOnlyGitExec } from '../worktree/readOnlyGit.js';
import { isMobileControllerInvoke } from './invoke-context.js';

export async function readMobileWorktreeBranches(baseRepo: string): Promise<{ remoteBranches?: string[] }> {
  if (!isMobileControllerInvoke()) return {};
  try {
    const { stdout } = await readOnlyGitExec(
      ['for-each-ref', '--format=%(if)%(symref)%(then)%(else)%(refname)%(end)', 'refs/remotes/'],
      baseRepo,
      createReadOnlyGitBudget(),
    );
    return { remoteBranches: stdout.split(/\r?\n/).filter(Boolean) };
  } catch {
    return {};
  }
}
