import type { RepositoryTrustReply } from '../../shared/repositoryTrust.js';
import {
  readDubiousRepositoryPath,
  requireRepositoryConfirmation,
  saveConfirmedRepository,
  trustManagedRepository,
} from './gitExec.js';
import { createReadOnlyGitBudget, readOnlyGitExec, type ReadOnlyGitBudget } from './readOnlyGit.js';

const MAX_MANAGED_TRUST_STEPS = 3;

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
  let repository = await findUntrustedRepository(cwd, budget);
  if (!repository) return { status: 'settled' };
  if (repository === confirmedRepository) {
    await saveConfirmedRepository(repository, gitOptions);
    const remaining = await findUntrustedRepository(cwd, budget);
    if (!remaining) return { status: 'trusted' };
    if (remaining === repository) throw new Error('Git still rejects the confirmed repository');
    repository = remaining;
  }
  for (let steps = 0; steps < MAX_MANAGED_TRUST_STEPS; steps += 1) {
    if (!(await trustManagedRepository(repository, gitOptions))) break;
    const remaining = await findUntrustedRepository(cwd, budget);
    if (!remaining) return { status: 'trusted' };
    if (remaining === repository) throw new Error('Git still rejects the managed repository');
    repository = remaining;
  }
  requireRepositoryConfirmation(repository);
  return { status: 'confirm', repository };
}
