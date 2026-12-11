import { XD_ORG_SLUG, isXdOrgUser, type XdOrgIdentity } from '../shared/xdOrg.js';

export { XD_ORG_SLUG, isXdOrgUser };

export type XdOrgBetaUser = XdOrgIdentity;

export interface XdOrgBetaChannelState {
  enableBeta: boolean;
  isCustomized: boolean;
}

export interface XdOrgBetaDefaultRequest {
  expectedAuthEpoch: number;
  expectedUserId: string;
  user: XdOrgBetaUser;
}

export type OrgBetaDefaultDecision = 'xd-legacy' | 'flag-enable' | 'skip';

export interface XdOrgBetaDefaultDeps {
  readCurrentAuthIdentity(): { authEpoch: number; userId: string | null };
  readChannelState(): XdOrgBetaChannelState;
  probeBetaManifest(): Promise<boolean>;
  enableBeta(): boolean | Promise<boolean>;
}

export type XdOrgBetaDefaultOutcome =
  | { kind: 'enabled' }
  | {
      kind: 'skipped';
      reason:
        'not-xd-org' | 'already-enabled' | 'user-customized' | 'beta-unavailable' | 'stale-auth';
    };

export function shouldAttemptOrgBetaDefault(input: {
  user: XdOrgBetaUser | null | undefined;
  defaultEnableBeta?: boolean;
}): OrgBetaDefaultDecision {
  if (isXdOrgUser(input.user)) return 'xd-legacy';
  if (input.user?.membershipKind !== 'org' || input.defaultEnableBeta !== true) {
    return 'skip';
  }
  return 'flag-enable';
}

function isCurrentAuth(request: XdOrgBetaDefaultRequest, deps: XdOrgBetaDefaultDeps): boolean {
  const current = deps.readCurrentAuthIdentity();
  return (
    current.authEpoch === request.expectedAuthEpoch && current.userId === request.expectedUserId
  );
}

export async function maybeEnableXdOrgBetaDefault(
  request: XdOrgBetaDefaultRequest,
  deps: XdOrgBetaDefaultDeps,
): Promise<XdOrgBetaDefaultOutcome> {
  if (!isXdOrgUser(request.user)) {
    return { kind: 'skipped', reason: 'not-xd-org' };
  }
  return maybeEnableBetaDefaultForEligibleUser(request, deps);
}

export async function maybeEnableNonXdOrgBetaDefault(
  request: XdOrgBetaDefaultRequest,
  deps: XdOrgBetaDefaultDeps,
): Promise<XdOrgBetaDefaultOutcome> {
  if (isXdOrgUser(request.user)) {
    return { kind: 'skipped', reason: 'not-xd-org' };
  }
  return maybeEnableBetaDefaultForEligibleUser(request, deps);
}

async function maybeEnableBetaDefaultForEligibleUser(
  request: XdOrgBetaDefaultRequest,
  deps: XdOrgBetaDefaultDeps,
): Promise<XdOrgBetaDefaultOutcome> {
  if (!isCurrentAuth(request, deps)) {
    return { kind: 'skipped', reason: 'stale-auth' };
  }

  const state = deps.readChannelState();
  if (state.enableBeta) return { kind: 'skipped', reason: 'already-enabled' };
  if (state.isCustomized) return { kind: 'skipped', reason: 'user-customized' };

  let available = false;
  try {
    available = await deps.probeBetaManifest();
  } catch {
    return { kind: 'skipped', reason: 'beta-unavailable' };
  }
  if (!available) return { kind: 'skipped', reason: 'beta-unavailable' };
  if (!isCurrentAuth(request, deps)) return { kind: 'skipped', reason: 'stale-auth' };

  const wrote = await deps.enableBeta();
  if (!wrote) {
    const latest = deps.readChannelState();
    if (latest.enableBeta) return { kind: 'skipped', reason: 'already-enabled' };
    return { kind: 'skipped', reason: 'user-customized' };
  }
  return { kind: 'enabled' };
}
