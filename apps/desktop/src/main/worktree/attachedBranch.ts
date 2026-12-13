import { gitExec } from './gitExec';

const LOCAL_BRANCH_REF_PREFIX = 'refs/heads/';

export async function readAttachedWorktreeBranch(worktreePath: string): Promise<string | null> {
  try {
    const { stdout } = await gitExec(['symbolic-ref', '--quiet', 'HEAD'], worktreePath);
    const ref = stdout.trim();
    if (!ref.startsWith(LOCAL_BRANCH_REF_PREFIX)) return null;
    const branch = ref.slice(LOCAL_BRANCH_REF_PREFIX.length);
    return branch || null;
  } catch {
    return null;
  }
}
