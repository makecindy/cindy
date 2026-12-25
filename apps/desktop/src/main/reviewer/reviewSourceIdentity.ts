export interface ReviewSourceIdentity {
  workingDir: string | null;
  workspaceKind: string | null;
  status: string;
}

export function reviewSourceIdentityMatches(
  launched: ReviewSourceIdentity,
  current: ReviewSourceIdentity | null,
): boolean {
  return (
    current !== null &&
    current.status === 'active' &&
    current.workingDir === launched.workingDir &&
    current.workspaceKind === launched.workspaceKind
  );
}
