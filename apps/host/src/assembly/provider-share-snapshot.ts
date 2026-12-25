import { createHostProviderShareGuest, createHostReceivedShareAuthority, type HostReceivedSharesDeps }
  from '../agent/provider-share-received.js';
import { createHostOwnedShareSnapshot, type HostOwnedSharesDeps } from '../agent/provider-share-owned.js';
import { createHostShareDirectory, type HostShareDirectoryDeps } from '../agent/provider-share-directory.js';

export interface HostShareSnapshotSources {
  lists: HostReceivedSharesDeps;
  owned: Pick<HostOwnedSharesDeps, 'profileHoldGeneration' | 'selfDeviceId' | 'remoteControlEnabled' | 'providerRemote' | 'memberReady' | 'lifecycle'>;
  directory: Pick<HostShareDirectoryDeps, 'revocation' | 'read'>;
}

export function createHostShareSnapshot(sources: HostShareSnapshotSources) {
  const { lists } = sources;
  const authority = createHostReceivedShareAuthority(lists);
  const receivedShares = createHostProviderShareGuest(lists, authority);
  const owned = createHostOwnedShareSnapshot({
    ...sources.owned, listOwned: authority.listOwned,
    ownerScopeKey: lists.ownerScopeKey, ownerLifetime: lists.ownerLifetime, shareOwnerKey: lists.shareOwnerKey,
    isAuthenticated: lists.isAuthenticated, isBoundaryPending: lists.isBoundaryPending, isProfileHeld: lists.isProfileHeld,
  });
  const shareDirectory = createHostShareDirectory({
    ...sources.directory, ownerKey: lists.ownerScopeKey, isBoundaryPending: lists.isBoundaryPending,
    holdGeneration: sources.owned.profileHoldGeneration, shares: receivedShares,
  });
  return {
    receivedShares, owned, shareDirectory, captureMemberCommit: authority.captureMemberCommit, ownedListSource: authority.ownedListSource,
    stop() {
      receivedShares.stop();
      owned.stop();
    },
  };
}

export type HostShareSnapshot = ReturnType<typeof createHostShareSnapshot>;
