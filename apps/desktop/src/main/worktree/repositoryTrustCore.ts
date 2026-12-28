import type { RepositoryTrustReply } from '../../shared/repositoryTrust.js';
import {
  canTrustWithoutConfirmation,
  readDubiousRepositoryPath,
  requireRepositoryConfirmation,
  saveConfirmedRepository,
} from './gitExec.js';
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
  const gitOptions = {
    timeoutMs: budget.timeoutMs, deadlineAtMs: budget.deadlineAtMs, avoidMacGitInstallPrompt: true,
  };
  const repository = await findUntrustedRepository(cwd, budget);
  if (!repository) return { status: 'settled' };
  if (repository !== confirmedRepository) return askUnlessManaged(repository);
  await saveConfirmedRepository(repository, gitOptions);
  const remaining = await findUntrustedRepository(cwd, budget);
  if (!remaining) return { status: 'trusted' };
  if (remaining === repository) throw new Error('Git still rejects the confirmed repository');
  return askUnlessManaged(remaining);

  async function askUnlessManaged(target: string): Promise<RepositoryTrustReply> {
    if (await canTrustWithoutConfirmation(target, gitOptions).catch(() => false)) return { status: 'settled' };
    requireRepositoryConfirmation(target);
    return { status: 'confirm', repository: target };
  }
}
