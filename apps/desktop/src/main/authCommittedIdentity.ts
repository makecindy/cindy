export interface CommittedAuthIdentity {
  userId: string;
  membershipKind: 'personal' | 'org';
  isAuthenticated: boolean;
}

export function projectCommittedAuthIdentity(
  user: { readonly id?: unknown; readonly membershipKind?: unknown } | null | undefined,
  accessToken: unknown,
): CommittedAuthIdentity | null {
  if (!user || typeof user.id !== 'string' || !user.id
    || (user.membershipKind !== 'personal' && user.membershipKind !== 'org')) return null;
  return {
    userId: user.id,
    membershipKind: user.membershipKind,
    isAuthenticated: typeof accessToken === 'string' && accessToken.length > 0,
  };
}
