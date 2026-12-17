import type { DeviceLinkClientOptions } from '@cindy/device-link';
import {
  activeOwnerScopeKey, getActiveAppSession, getActiveDataOwnerPushStamp, getDataOwnerLifetime,
  isAppSessionBoundaryPending, onAppSessionInvalidated,
} from '../../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { controlledCatalogReader, type CatalogReader } from './providerCatalogReadCore.js';
import { captureCatalogPolicy } from './providerCatalogPolicyCore.js';
import { openPeerDirectory } from './providerRegionCore.js';
import { readAuthEndpoints } from '../../auth/endpoints.mjs';
import { receivedProviderCatalogs } from '../../../../desktop/src/main/device-link/providerShareCommandsCore.js';
import { createHostProviderShareGuest } from '../provider-share-received.js';
import type { createHostDeviceLink } from '../../device-link.js';
import type { SharedWiringServices } from '../../assembly/wiring/services.js';

type ProviderCatalogLink = Pick<ReturnType<typeof createHostDeviceLink>, 'adaptReceivedPeerCatalog' | 'createReceivedCatalogInvoke' | 'getSelfDeviceId' | 'state'>;
export type ProviderDirectoryServices = Pick<SharedWiringServices,
  'account' | 'profileDir' | 'serverApi' | 'sessionControlAdmission' | 'captureDocument' | 'hostWriteRefusal'
> & {
  readonly accountUser: Pick<NonNullable<SharedWiringServices['accountUser']>, 'id' | 'passportId'> | null;
  readonly currentDeviceId: string | null;
  readonly taskWriteAdmission: Pick<SharedWiringServices['taskWriteAdmission'], 'profileHoldGeneration'>;
};
type Region = 'cn' | 'global';

function refuse(): never {
  throwIpcError('PERMISSION_DENIED', 'Provider catalog session changed');
}

function origin(value?: string) {
  if (!value) refuse();
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) refuse();
  return url.origin;
}

export function createReceivedDirectory(services: ProviderDirectoryServices, deviceLink: () => ProviderCatalogLink | null,
  realm: Region, version: string, createWebSocket?: DeviceLinkClientOptions['createWebSocket']) {
  let lookup: ((id: string) => string | null) | undefined;
  let reading = false;
  const peer = realm === 'cn' ? 'global' : 'cn';
  const read: CatalogReader = async (args, scope) => {
    const link = deviceLink();
    const device = services.currentDeviceId;
    const control = services.sessionControlAdmission;
    const session = control?.current();
    const db = getCurrentDbClientSnapshot();
    const owner = activeOwnerScopeKey();
    const passport = services.accountUser?.passportId;
    const lifetime = getDataOwnerLifetime();
    const generation = services.taskWriteAdmission.profileHoldGeneration();
    if (!link?.createReceivedCatalogInvoke || !link.adaptReceivedPeerCatalog || !device ||
        !control || !session || session.profile !== services.profileDir || !db) refuse();
    const checkOwner = () => {
      scope.assertCurrent();
      session.assertCurrent();
      if (link.getSelfDeviceId() !== device || link.state().status !== 'online' ||
          services.account.realm !== realm || !services.account.authenticated || !db.userId ||
          services.accountUser?.id !== db.userId || services.accountUser.passportId !== passport ||
          getActiveAppSession().mode !== 'cloud' || getActiveAppSession().dataOwnerId !== db.userId ||
          getCurrentDbClientSnapshot() !== db || services.sessionControlAdmission !== control || control.current() !== session ||
          deviceLink() !== link || services.currentDeviceId !== device || services.hostWriteRefusal() ||
          services.taskWriteAdmission.profileHoldGeneration() !== generation || isAppSessionBoundaryPending() ||
          activeOwnerScopeKey() !== owner || getDataOwnerLifetime() !== lifetime) refuse();
    };
    checkOwner();
    const unconfirmed = { ready: false, shares: [] };
    scope.registerReplyCheck?.(() => { try { checkOwner(); return true; } catch { return false; } });
    if (reading) return unconfirmed;
    const policy = captureCatalogPolicy(session.profile);
    const current = readAuthEndpoints(realm);
    const authBase = origin(current.authApiBaseUrl);
    const endpoint = origin(current.deviceLinkApiBaseUrl);
    const peerBase = origin(readAuthEndpoints(peer).deviceLinkApiBaseUrl);
    if (endpoint === peerBase || authBase === peerBase) refuse();
    const stop = new AbortController();
    const signal = AbortSignal.any([scope.signal, stop.signal]);
    const check = () => { signal.throwIfAborted(); checkOwner(); policy.check(); };
    let remote: Awaited<ReturnType<typeof openPeerDirectory>> | undefined;
    const received = createHostProviderShareGuest({
      serverApi: (path, init) => services.serverApi(path, {
        ...init, signal,
        beforeDispatch() { check(); init.beforeDispatch?.(); },
        authAdmission() { check(); return init.authAdmission?.() !== false; },
      }),
      authRealm: () => realm, ownerPushStamp: getActiveDataOwnerPushStamp,
      ownerLifetime: getDataOwnerLifetime, ownerScopeKey: activeOwnerScopeKey, authorityOwnerKey: activeOwnerScopeKey,
      shareOwnerKey: () => 'cloud:' + db.userId, endpoint: () => endpoint,
      isAuthenticated() {
        try { signal.throwIfAborted(); checkOwner(); return true; } catch { return false; }
      },
      isBoundaryPending: isAppSessionBoundaryPending,
      isProfileHeld: () => !!services.hostWriteRefusal(),
      encryptedSharing: () => policy.encryptedOnly,
      sharingPolicyGeneration: () => services.taskWriteAdmission.profileHoldGeneration(),
      capturePeerCatalog() {
        const snapshot = remote?.capturePeerCatalog();
        if (!snapshot) return null;
        const guarded = link.adaptReceivedPeerCatalog(snapshot, { signal, assertAuthorized: check });
        if (!guarded || guarded.shares.length !== snapshot.shares.length ||
            guarded.shares.some((row, index) => row !== snapshot.shares[index])) return null;
        return { ...guarded, accessEpoch: snapshot.accessEpoch?.bind(snapshot) };
      },
    });
    const off = onAppSessionInvalidated(() => stop.abort());
    let closed = false;
    function close() {
      if (closed) return;
      closed = true;
      lookup = undefined;
      off();
      stop.abort();
      remote?.close();
      received.stop();
      reading = false;
    }
    reading = true;
    signal.addEventListener('abort', close, { once: true });
    let retained = false;
    try {
      check();
      received.start();
      await received.refresh('manual');
      check();
      if (received.state() !== 'confirmed') return unconfirmed;
      for (const row of received.list()) {
        if (row.owner.region !== realm) refuse();
        policy.checkRow(row);
      }
      try {
        remote = await openPeerDirectory({
          region: peer, device, version, authBase, peerBase, ownerKey: owner, ownerLifetime: lifetime,
          serverApi: services.serverApi, signal, check, checkRow: policy.checkRow, createWebSocket,
        });
      } catch {
        check();
        return unconfirmed;
      }
      check();
      lookup = id => {
        try {
          check();
          if (received.state() !== 'confirmed') return null;
          return received.list().find(row => row.shareId === id && row.status === 'active')?.hostDeviceId ?? null;
        } catch { return null; }
      };
      const view = received.captureCatalog(link.createReceivedCatalogInvoke({
        signal, assertAuthorized: check, accessEpoch: received.accessEpoch,
      }));
      if (!view) return unconfirmed;
      const checks: Array<() => void> = [];
      const result = await receivedProviderCatalogs([...args], {
        ...view, running: true, ready: true, assertOwner() { check(); view.assertCurrent(); },
        registerReplyCheck: verify => checks.push(verify),
      });
      check();
      if (result.shares.length) {
        await received.refresh('manual');
        check();
        try { await remote.revalidate(); } catch { refuse(); }
      }
      const verify = () => {
        check();
        view.assertCurrent();
        for (const checkShares of checks) checkShares();
      };
      verify();
      if (scope.registerReplyCheck) {
        scope.registerReplyCheck(() => { try { verify(); return true; } catch { return false; } });
        retained = true;
      }
      return result;
    } finally {
      if (!retained) close();
    }
  };
  const invokeReceivedCatalogs = controlledCatalogReader(read);
  return {
    read,
    devicePorts: {
      authRealm: () => realm,
      receivedShareHost: (id: string) => lookup?.(id) ?? null,
      invokeReceivedCatalogs,
    },
  };
}
