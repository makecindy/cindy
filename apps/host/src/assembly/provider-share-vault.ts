import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { sharingVaultFiles } from '../../../desktop/src/main/device-link/agentNetSharingVaultCore.js';
import { createShareVaultSession, type ShareVaultSources } from '../agent/wave4/providerShareVaultCore.js';
import { createVaultLinked, type VaultLinkedSources } from '../agent/wave4/providerShareVaultLinkedCore.js';
import { createVaultRoutes, type VaultRouteSources } from '../agent/wave4/providerShareVaultRoutesCore.js';

export interface HostShareVaultSources extends ShareVaultSources {
  profile: string;
  linkedSharesFile(profile: string, owner: string): string;
  routes: VaultRouteSources;
  linked: VaultLinkedSources;
}

export function createHostShareVault(sources: HostShareVaultSources) {
  const { profile } = sources;
  const session = createShareVaultSession(sources);
  const path = (version: 2 | 3) => ownerScopedPath(profile, session.owner, 'device-link-relay', 'agent-net', 'sharing-v' + version + '.enc');
  const linked = sources.linkedSharesFile(profile, session.owner);
  return {
    withRoutes: createVaultRoutes(session, profile, [path(2), path(3)], sources.routes),
    ...createVaultLinked(session, {
      id: linked,
      read: () => sharingVaultFiles.read(profile, linked),
      write: (cipher, check) => sharingVaultFiles.publish(profile, linked, cipher, check),
    }, sources.linked),
    retire: session.retire,
  };
}
