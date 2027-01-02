import type { RepositoryTrustRequest } from '../../../shared/repositoryTrust';
import { askRepositoryTrust, installRepositoryTrustPrompt } from '../repositoryTrust';

export async function trustRepository(repository = '/shared'): Promise<void> {
  const api = window.electronAPI;
  const previous = api.worktreeRepositoryTrust;
  const uninstall = installRepositoryTrustPrompt({ confirm: async () => true, reportFailure: () => {} });
  api.worktreeRepositoryTrust = async ({ confirmedRepository }: RepositoryTrustRequest) =>
    confirmedRepository ? { status: 'trusted' } : { status: 'confirm', repository };
  try {
    await askRepositoryTrust(repository);
  } finally {
    uninstall();
    api.worktreeRepositoryTrust = previous;
  }
}
