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

export function isSameMobileUser(
  left: MobileUser | null,
  right: MobileUser | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.id === right.id &&
    left.name === right.name &&
    left.avatar === right.avatar &&
    left.email === right.email &&
    left.membershipKind === right.membershipKind &&
    left.membershipRole === right.membershipRole &&
    left.orgId === right.orgId &&
    left.orgName === right.orgName &&
    left.orgLogoUrl === right.orgLogoUrl &&
    left.passportId === right.passportId &&
    left.tapdbChargeAlias === right.tapdbChargeAlias &&
    left.tapdbUsageAlias === right.tapdbUsageAlias
  );
}

export type PersistedMobileProfile = { accountKey: string | null; user: MobileUser | null };

export function isMobileProfilePersisted(
  persisted: PersistedMobileProfile | null,
  user: MobileUser | null,
  accountKey: string | null,
): boolean {
  return persisted !== null && persisted.accountKey === accountKey && isSameMobileUser(persisted.user, user);
}
