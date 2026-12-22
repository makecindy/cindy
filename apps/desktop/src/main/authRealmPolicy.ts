import type { AuthMembership, AuthRegion } from '@cindy/auth-client';

export function canRestoreAuthSessionForMembership(
  buildRegion: AuthRegion,
  sessionRealm: AuthRegion,
  membershipKind: AuthMembership['kind'],
): boolean {
  return membershipKind === 'org' || sessionRealm === buildRegion;
}
