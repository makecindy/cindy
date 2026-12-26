import type { User } from '../../../../desktop/src/shared/authUser.js';

export type AuthorReviewIdentityUser = Pick<
  User,
  'id' | 'passportId' | 'membershipKind' | 'membershipRole' | 'orgId' | 'orgSlug'
>;

export function authorReviewMembershipKey(
  realm: string,
  user: AuthorReviewIdentityUser,
  ownerScopeKey?: string,
): string {
  return JSON.stringify([
    ...(ownerScopeKey === undefined ? [] : [ownerScopeKey]),
    realm,
    user.id,
    user.passportId,
    user.membershipKind,
    user.membershipRole,
    user.orgId,
    user.orgSlug,
  ]);
}

export function authorReviewOrganizationLease(input: {
  boundaryPending: boolean;
  isAuthenticated: boolean;
  user: AuthorReviewIdentityUser | null;
  ownerScopeKey: string;
  realm: string;
}): string | null {
  const { user } = input;
  if (input.boundaryPending || !input.isAuthenticated || !user || user.membershipKind !== 'org' || !user.orgId) {
    return null;
  }
  return authorReviewMembershipKey(input.realm, user, input.ownerScopeKey);
}
