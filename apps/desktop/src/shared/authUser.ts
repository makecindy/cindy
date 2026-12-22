import type { AuthMembership } from '@cindy/auth-client';

const DEFAULT_MODEL = 'claude-sonnet-4-6';
const DEFAULT_EFFORT = 'medium';

export interface User {
  id: string;
  name: string;
  avatar: string | null;
  email: string | null;
  defaultModel: string;
  defaultEffort: string;
  membershipKind: 'personal' | 'org';
  membershipRole: 'owner' | 'admin' | 'member';
  orgId: string | null;
  orgName: string | null;
  orgSlug: string | null;
  orgLogoUrl: string | null;
  tapdbChargeAlias?: string;
  tapdbUsageAlias?: string;
  passportId: string;
}

export interface CurrentUser extends User {
  membershipDisplayName: string;
}


export function mapMembershipToAuthUser(membership: AuthMembership, passportId?: string): CurrentUser {
  return {
    id: membership.id,
    tapdbChargeAlias: membership.tapdbChargeAlias,
    tapdbUsageAlias: membership.tapdbUsageAlias,
    name: membership.displayName || membership.email || 'Cindy',
    membershipDisplayName: membership.displayName,
    avatar: membership.avatarUrl ?? null,
    email: membership.email,
    defaultModel: DEFAULT_MODEL,
    defaultEffort: DEFAULT_EFFORT,
    membershipKind: membership.kind,
    membershipRole: membership.role,
    orgId: membership.orgId,
    orgName: membership.orgName,
    orgLogoUrl: membership.orgLogoUrl ?? null,
    orgSlug: null,
    passportId: passportId ?? membership.passportId ?? '',
  };
}

