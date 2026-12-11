import type { XdOrgBetaUser } from '../xdOrgBetaDefault.js';

export function isExternalOrganizationByokUser(
  user: (XdOrgBetaUser & { orgId: string | null }) | null | undefined,
): user is XdOrgBetaUser & { orgId: string } {
  return Boolean(
    user?.membershipKind === 'org' &&
    typeof user.orgId === 'string' &&
    user.orgId.trim().length > 0,
  );
}
