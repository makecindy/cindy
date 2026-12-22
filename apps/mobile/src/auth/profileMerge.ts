import type { AuthMembership } from '@cindy/auth-client';

import type { MobileUser } from './AuthContext';

export function mapMembershipToMobileUser(
  membership: AuthMembership,
  passportId?: string,
): MobileUser {
  return {
    id: membership.id,
    tapdbChargeAlias: membership.tapdbChargeAlias,
    tapdbUsageAlias: membership.tapdbUsageAlias,
    name: membership.displayName || membership.email || 'Cindy',
    avatar: membership.avatarUrl ?? null,
    email: membership.email,
    membershipKind: membership.kind,
    membershipRole: membership.role,
    orgId: membership.orgId,
    orgName: membership.orgName,
    orgLogoUrl: membership.orgLogoUrl ?? null,
    passportId: passportId ?? membership.passportId ?? '',
  };
}

export function mergeMembershipWithExisting(
  membership: AuthMembership,
  existing: MobileUser | null,
  passportId?: string,
): MobileUser {
  const mapped = mapMembershipToMobileUser(membership, passportId);
  if (!existing || existing.id !== mapped.id) return mapped;
  return {
    ...mapped,
    avatar: mapped.avatar ?? existing.avatar,
    passportId: mapped.passportId || existing.passportId,
    orgLogoUrl: mapped.orgLogoUrl ?? existing.orgLogoUrl ?? null,
  };
}
