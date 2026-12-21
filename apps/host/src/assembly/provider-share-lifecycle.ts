import path from 'node:path';
import { createProviderShareUsageStore } from '../../../desktop/src/main/device-link/providerShareUsageStore.js';
import { createShareLifecycleCore, type ShareLifecycleSources } from '../agent/wave4/providerShareLifecycleCore.js';
import { createHostShareSnapshot, type HostShareSnapshotSources } from './provider-share-snapshot.js';

export interface HostShareLifecycleSources extends ShareLifecycleSources {
  lists: HostShareSnapshotSources['lists'];
  owned: Omit<HostShareSnapshotSources['owned'], 'memberReady' | 'lifecycle'>;
  directory: HostShareSnapshotSources['directory'];
}

export function createHostShareLifecycle(input: HostShareLifecycleSources) {
  const { lists, owned, directory } = input;
  const file = path.join(input.userDataDir, 'remote-agent', 'provider-share-usage.json');
  return createShareLifecycleCore({
    ...input,
    scope() {
      if (!input.connected() || !lists.isAuthenticated() || lists.isBoundaryPending() || lists.isProfileHeld()) return null;
      const deviceId = owned.selfDeviceId();
      if (!deviceId) return null;
      const ownerScope = lists.shareOwnerKey();
      const key = JSON.stringify([ownerScope, deviceId, lists.ownerLifetime(), lists.ownerScopeKey(), lists.authorityOwnerKey(),
        lists.endpoint(), lists.authRealm(), lists.encryptedSharing(), lists.sharingPolicyGeneration(), owned.profileHoldGeneration()]);
      return { key, ownerScope, deviceId };
    },
    openUsage: transactionCheck => createProviderShareUsageStore(file, { transactionCheck }),
    openSnapshot(lifecycle) {
      const snapshot = createHostShareSnapshot({
        lists: { ...lists, isAuthenticated: lifecycle.current }, directory,
        owned: { ...owned, lifecycle, memberReady: lifecycle.events.memberReady },
      });
      return { ...snapshot.owned, captureMemberCommit: snapshot.captureMemberCommit, stop: snapshot.stop };
    },
  });
}
