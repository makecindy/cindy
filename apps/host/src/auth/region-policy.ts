import { canRestoreAuthSessionForMembership } from '../../../desktop/src/main/authRealmPolicy.ts';
import { resolveHostRegion } from '../profile-path.mjs';
import { hostReleaseRegion } from '../runtime-layout.mjs';

export type HostRegion = 'cn' | 'global';

export function hostPackageRegion(): HostRegion {
  return resolveHostRegion() as HostRegion;
}

export function knownHostPackageRegion(
  requested = process.env.CINDY_HOST_REGION, release: string | null = hostReleaseRegion(),
): HostRegion | null {
  return release === null && !requested ? null : resolveHostRegion(requested, release) as HostRegion;
}

export class HostCrossRegionPersonalAccountError extends Error {
  readonly code = 'HOST_CROSS_REGION_PERSONAL_ACCOUNT';
  constructor(readonly sessionRealm: string, readonly packageRegion: HostRegion) {
    super(`This personal account belongs to the "${sessionRealm}" region, and this Cindy Host is for the `
      + `"${packageRegion}" region. Personal accounts sign in only to a Host of their own region; `
      + 'organization accounts can sign in across regions.');
    this.name = 'HostCrossRegionPersonalAccountError';
  }
}

export function assertHostSessionRegion(input: {
  packageRegion: HostRegion;
  sessionRealm: HostRegion;
  membershipKind: unknown;
}): void {
  const kind = input.membershipKind === 'org' ? 'org' : 'personal';
  if (!canRestoreAuthSessionForMembership(input.packageRegion, input.sessionRealm, kind)) {
    throw new HostCrossRegionPersonalAccountError(input.sessionRealm, input.packageRegion);
  }
}
