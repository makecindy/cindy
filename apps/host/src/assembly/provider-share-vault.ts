import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { sharingVaultFiles } from '../../../desktop/src/main/device-link/agentNetSharingVaultCore.js';
import { createShareVaultSession, vaultUnavailable, type ShareVaultSources } from '../agent/wave4/providerShareVaultCore.js';
import { createVaultLinked, type VaultLinkedSources } from '../agent/wave4/providerShareVaultLinkedCore.js';
import { createVaultRoutes, createVaultRouteView, type VaultRouteSources } from '../agent/wave4/providerShareVaultRoutesCore.js';
import { captureDomainAdmission, type DomainAdmissionLease } from './domain-admission.js';

export interface HostShareVaultSources extends ShareVaultSources {
  profile: string;
  profileAdmission(): DomainAdmissionLease | null;
  linkedSharesFile(profile: string, owner: string): string;
  routes: VaultRouteSources;
  linked: VaultLinkedSources;
}

export function createHostShareVault(sources: HostShareVaultSources) {
  const { profile } = sources;
  const session = createShareVaultSession(sources);
  const path = (version: 2 | 3) => ownerScopedPath(profile, session.owner, 'device-link-relay', 'agent-net', 'sharing-v' + version + '.enc');
  const paths = [path(2), path(3)] as const;
  const linked = sources.linkedSharesFile(profile, session.owner);
  function captureProfile() {
    const lease = sources.profileAdmission();
    const check = captureDomainAdmission(profile, lease);
    return () => {
      check();
      if (sources.profileAdmission() !== lease) vaultUnavailable();
    };
  }
  const withRoutes = createVaultRoutes(session, profile, paths, sources.routes, captureProfile);
  return {
    routeView: createVaultRouteView(session, profile, paths, sources.routes, captureProfile),
    withRoutes, access: withRoutes.access,
    ...createVaultLinked(session, {
      id: linked,
      read: () => sharingVaultFiles.read(profile, linked),
      write: (cipher, check) => sharingVaultFiles.publish(profile, linked, cipher, check),
    }, sources.linked),
    retire: session.retire,
  };
}
