import type { InvokeResultPayload } from '@cindy/device-link';
import {
  activeOwnerScopeKey, getActiveAppSession, getActiveDataOwnerPushStamp, getDataOwnerLifetime, isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.js';
import { readAuthEndpoints } from '../auth/endpoints.mjs';
import type { GuardedDeviceRead } from '../device-link/guarded-read.js';
import { linkRevocation, type HostRevocationSource } from '../device-link/hostShareRevocationCore.js';
import { createHostShareDirectory, type HostShareDirectoryDeps } from '../agent/provider-share-directory.js';
import { createHostProviderShareGuest, type HostReceivedSharesDeps } from '../agent/provider-share-received.js';
import type { ScopedShareRuntime } from '../agent/wave4/providerShareAccessCore.js';
import { createGroupShareRead } from '../agent/wave4/providerGroup/groupShareReadCore.js';
import type { createHostServerApi } from '../server-api.js';

export interface GroupShareReadLink {
  readonly shareRevocation?: HostRevocationSource;
  readonly settingsRevocation: ReturnType<HostShareDirectoryDeps['revocation']>;
  invokeGuardedDeviceRead(read: GuardedDeviceRead): Promise<InvokeResultPayload>;
  readDeviceLinkSettings?(): { agentNetOnlyEncrypted?: boolean };
}

export interface HostGroupShareReadBorrowed {
  live(): ScopedShareRuntime | null;
  runtimeKey(): string | null;
  onRuntimeChanged(listener: () => void): () => void;
}

export interface HostGroupShareReadSources {
  serverApi: ReturnType<typeof createHostServerApi>;
  account(): { realm?: string | null; authenticated?: boolean };
  deviceId(): string | null;
  deviceLink(): GroupShareReadLink | null;
  holdGeneration(): number;
  isProfileHeld(): boolean;
  borrowed?: HostGroupShareReadBorrowed;
  warn(code: string): void;
}

function realmOf(value: string | null | undefined): 'cn' | 'global' | null {
  return value === 'cn' || value === 'global' ? value : null;
}

export function createHostGroupShareRead(sources: HostGroupShareReadSources) {
  const realm = () => realmOf(sources.account().realm);
  const endpoint = () => {
    const region = realm();
    return region ? readAuthEndpoints(region).deviceLinkApiBaseUrl ?? '' : '';
  };
  const authenticated = () => sources.account().authenticated === true && realm() !== null && !!getActiveAppSession().dataOwnerId;
  const baseScopeKey = () => {
    if (!authenticated() || isAppSessionBoundaryPending()) return null;
    return JSON.stringify([activeOwnerScopeKey(), getDataOwnerLifetime(), realm(), endpoint(), sources.deviceId(), sources.holdGeneration()]);
  };
  let links = new WeakMap<GroupShareReadLink, number>();
  let linkIds = 0;
  const linkId = (link: GroupShareReadLink) => {
    let id = links.get(link);
    if (id === undefined) links.set(link, id = ++linkIds);
    return id;
  };
  const borrowedSource = sources.borrowed;
  const read = createGroupShareRead({
    scopeKey: () => {
      const link = sources.deviceLink();
      if (!link) return null;
      const key = baseScopeKey();
      if (!key) return null;
      if (!borrowedSource) return key + '#' + linkId(link);
      if (sources.isProfileHeld()) return null;
      const runtimeKey = borrowedSource.runtimeKey();
      const runtime = borrowedSource.live();
      if (!runtimeKey || !runtime || !runtime.current()) return null;
      return JSON.stringify([runtimeKey, key, linkId(link)]);
    },
    ...(borrowedSource ? {
      borrowed: {
        read() {
          const runtime = borrowedSource.live();
          if (!runtime || !runtime.current()) return null;
          return {
            guest: runtime.receivedShares,
            directory: runtime.shareDirectory,
            current: runtime.current,
          };
        },
        onChanged: borrowedSource.onRuntimeChanged,
      },
    } : {
      open() {
        const link = sources.deviceLink();
        if (!link) throw new Error('device link unavailable');
        const deps: HostReceivedSharesDeps = {
          serverApi: sources.serverApi,
          endpoint,
          authorityOwnerKey: () => JSON.stringify([getDataOwnerLifetime(), getActiveAppSession().dataOwnerId, realm(), endpoint(), sources.deviceId()]),
          ownerScopeKey: activeOwnerScopeKey,
          ownerLifetime: getDataOwnerLifetime,
          ownerPushStamp: getActiveDataOwnerPushStamp,
          shareOwnerKey: () => `${getActiveAppSession().mode}:${getActiveAppSession().dataOwnerId ?? 'none'}`,
          isAuthenticated: authenticated,
          isBoundaryPending: isAppSessionBoundaryPending,
          isProfileHeld: sources.isProfileHeld,
          authRealm: () => realm() ?? 'global',
          encryptedSharing: () => link.readDeviceLinkSettings?.().agentNetOnlyEncrypted === true,
          sharingPolicyGeneration: () => 0,
        };
        const guest = createHostProviderShareGuest(deps);
        const directory = createHostShareDirectory({
          shares: guest,
          ownerKey: deps.authorityOwnerKey,
          isBoundaryPending: isAppSessionBoundaryPending,
          holdGeneration: sources.holdGeneration,
          revocation: () => linkRevocation(link),
          read: guarded => link.invokeGuardedDeviceRead(guarded),
        });
        return { guest, directory };
      },
    }),
    warn: code => sources.warn(code),
  });
  return {
    ...read,
    close(): void {
      read.close();
      links = new WeakMap();
    },
  };
}

export type HostGroupShareRead = ReturnType<typeof createHostGroupShareRead>;
