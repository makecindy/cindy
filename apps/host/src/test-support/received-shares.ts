import type { TestContext } from 'node:test';
import {
  activeOwnerScopeKey, getActiveAppSession, getActiveDataOwnerPushStamp, getDataOwnerLifetime, isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.ts';
import { PARITY_ENDPOINT, type ParityServer } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import {
  createHostProviderShareGuest, createHostReceivedShareAuthority, type HostReceivedSharesDeps,
} from '../agent/provider-share-received.ts';

export function sharingPolicySource(encrypted = false) {
  const source = {
    encrypted, generation: 0,
    set(value: boolean) { if (value !== source.encrypted) { source.encrypted = value; source.generation++; } },
  };
  return source;
}

export function assembleHostReceivedShares(t: TestContext, server: ParityServer, overrides: Partial<HostReceivedSharesDeps> = {}) {
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, request: RequestInit, beforeDispatch?: () => void) => {
    beforeDispatch?.();
    return server.fetch(url, request);
  });
  const profileHold = { held: false };
  const policy = sharingPolicySource();
  const deps: HostReceivedSharesDeps = {
    serverApi: createHostServerApi({ token: () => 'synthetic-share-list-token', refresh: async () => false, invalidate: async () => {},
      locale: () => 'en' }),
    endpoint: () => PARITY_ENDPOINT,
    authorityOwnerKey: () => JSON.stringify([getDataOwnerLifetime(), getActiveAppSession().dataOwnerId, 'global', PARITY_ENDPOINT,
      'host-fixture-device']),
    ownerScopeKey: activeOwnerScopeKey,
    ownerLifetime: getDataOwnerLifetime,
    ownerPushStamp: getActiveDataOwnerPushStamp,
    shareOwnerKey: () => `${getActiveAppSession().mode}:${getActiveAppSession().dataOwnerId ?? 'none'}`,
    isAuthenticated: () => true,
    isBoundaryPending: isAppSessionBoundaryPending,
    isProfileHeld: () => profileHold.held,
    authRealm: () => 'global',
    encryptedSharing: () => policy.encrypted,
    sharingPolicyGeneration: () => policy.generation,
    ...overrides,
  };
  const authority = createHostReceivedShareAuthority(deps);
  const guest = createHostProviderShareGuest(deps, authority);
  t.after(guest.stop);
  return { guest, authority, profileHold, policy };
}
