import type { RepositoryTrustReply } from '../../shared/repositoryTrust.js';
import { ensureGlobalSafeDirectory, readDubiousRepositoryPath } from './gitExec.js';
import { createReadOnlyGitBudget, readOnlyGitExec, type ReadOnlyGitBudget } from './readOnlyGit.js';

async function findUntrustedRepository(cwd: string, budget: ReadOnlyGitBudget): Promise<string | null> {
  try {
    await readOnlyGitExec(['rev-parse', '--git-dir'], cwd, budget);
    return null;
  } catch (error) {
    return readDubiousRepositoryPath(error);
  }
}

export async function resolveRepositoryTrust(cwd: string, confirmedRepository?: string): Promise<RepositoryTrustReply> {
  const budget = createReadOnlyGitBudget();
  const repository = await findUntrustedRepository(cwd, budget);
  if (!repository) return { status: 'settled' };
  if (repository !== confirmedRepository) return { status: 'confirm', repository };
  await ensureGlobalSafeDirectory(repository, {
    timeoutMs: budget.timeoutMs, deadlineAtMs: budget.deadlineAtMs, avoidMacGitInstallPrompt: true,
  });
  const remaining = await findUntrustedRepository(cwd, budget);
  if (!remaining) return { status: 'trusted' };
  if (remaining === repository) throw new Error('Git still rejects the confirmed repository');
  return { status: 'confirm', repository: remaining };
}
