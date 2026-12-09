export function displayWorktreeBranch(ref: string): string {
  return ref.replace(/^refs\/remotes\//, '');
}

export function worktreeBranchGroups(
  branches: readonly string[],
  remoteDefaultBranch: string | undefined,
  fetchedBranches: readonly string[] | undefined,
  query: string,
) {
  const remote = new Set<string>();
  if (remoteDefaultBranch) remote.add(remoteDefaultBranch);
  if (Array.isArray(fetchedBranches)) {
    for (const ref of fetchedBranches) {
      if (typeof ref === 'string' && ref.startsWith('refs/remotes/')) remote.add(ref);
    }
  }
  const search = query.trim().toLowerCase();
  return {
    count: branches.length + remote.size,
    hasRemote: remote.size > 0,
    remoteBranches: [...remote].filter(ref => displayWorktreeBranch(ref).toLowerCase().includes(search)),
    localBranches: branches.filter(branch => branch.toLowerCase().includes(search)),
  };
}
