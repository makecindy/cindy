import { realpathSync, statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { createProviderShareApi, type DeviceLinkClientOptions, type ProviderShareReceived } from '@cindy/device-link';
import {
  activeOwnerScopeKey, getActiveAppSession, getDataOwnerLifetime,
  isAppSessionBoundaryPending, onAppSessionInvalidated,
} from '../../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { captureProfileReadLease } from '../session-control-admission.js';
import { controlledCatalogReader, type CatalogReadScope } from './providerCatalogReadCore.js';
import { captureCatalogPolicy } from './providerCatalogPolicyCore.js';
import { openPeerDirectory } from './providerRegionCore.js';
import { createReceivedShareHostLookup, type ReceivedShareHostSession } from './receivedShareHostLookupCore.js';
import { readAuthEndpoints } from '../../auth/endpoints.mjs';
import { receivedProviderCatalogs } from '../../../../desktop/src/main/device-link/providerShareCommandsCore.js';
import { parseProviderShareAgentDeviceId } from '../../../../desktop/src/main/device-link/providerShareGuestCore.js';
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
const CONCURRENT_READ_WAIT_MS = 8_000;

function refuse(): never {
  throwIpcError('PERMISSION_DENIED', 'Provider catalog session changed');
}

function origin(value?: string) {
  if (!value) refuse();
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) refuse();
  return url.origin;
}

export type { ReceivedShareHostSession };

export function createReceivedDirectory(services: ProviderDirectoryServices, deviceLink: () => ProviderCatalogLink | null,
  realm: Region, version: string, createWebSocket?: DeviceLinkClientOptions['createWebSocket'],
  shareSession?: () => ReceivedShareHostSession | null | undefined) {
  const profile = realpathSync.native(services.profileDir);
  const root = statSync(profile, { bigint: true });
  function verifyRoot() {
    if (!root.ino || realpathSync.native(services.profileDir) !== profile) refuse();
    const now = statSync(profile, { bigint: true });
    if (!now.isDirectory() || root.dev !== now.dev || root.ino !== now.ino) refuse();
  }
  const sessionLookup = shareSession
    ? createReceivedShareHostLookup({ services, deviceLink, realm, profile, verifyRoot, shareSession })
    : undefined;
  let sequence = 0;
  let lookup: ((id: string) => string | null) | undefined;
  let reading: PromiseWithResolvers<void> | null = null;
  let peerShareIds: ReadonlySet<string> | null = null;
  const peer = realm === 'cn' ? 'global' : 'cn';
  const read = async (args: readonly unknown[], scope: CatalogReadScope, shareDeviceId?: string) => {
    const link = deviceLink();
    const device = services.currentDeviceId;
    const checkLease = captureProfileReadLease(() => services.sessionControlAdmission, profile);
    const db = getCurrentDbClientSnapshot();
    const owner = activeOwnerScopeKey();
    const passport = services.accountUser?.passportId;
    const lifetime = getDataOwnerLifetime();
    const generation = services.taskWriteAdmission.profileHoldGeneration();
    if (!link?.createReceivedCatalogInvoke || !link.adaptReceivedPeerCatalog || !device || !db) refuse();
    const checkOwner = () => {
      scope.assertCurrent();
      checkLease();
      verifyRoot();
      if (link.getSelfDeviceId() !== device || link.state().status !== 'online' ||
          services.account.realm !== realm || !services.account.authenticated || !db.userId ||
          services.accountUser?.id !== db.userId || services.accountUser.passportId !== passport ||
          getActiveAppSession().mode !== 'cloud' || getActiveAppSession().dataOwnerId !== db.userId ||
          getCurrentDbClientSnapshot() !== db || deviceLink() !== link || services.currentDeviceId !== device || services.hostWriteRefusal() ||
          services.taskWriteAdmission.profileHoldGeneration() !== generation || isAppSessionBoundaryPending() ||
          activeOwnerScopeKey() !== owner || getDataOwnerLifetime() !== lifetime) refuse();
    };
    checkOwner();
    const unconfirmed = { ready: false, shares: [] };
    scope.registerReplyCheck?.(() => { try { checkOwner(); return true; } catch { return false; } });
    if (reading) {
      const waited = delay(CONCURRENT_READ_WAIT_MS, true, { signal: scope.signal, ref: false });
      let expired: boolean | void = false;
      while (reading && !expired) {
        expired = await Promise.race([reading.promise, waited]);
        checkOwner();
      }
      if (reading) return unconfirmed;
    }
    const policy = captureCatalogPolicy(profile);
    const current = readAuthEndpoints(realm);
    const authBase = origin(current.authApiBaseUrl);
    const endpoint = origin(current.deviceLinkApiBaseUrl);
    const peerBase = origin(readAuthEndpoints(peer).deviceLinkApiBaseUrl);
    if (endpoint === peerBase || authBase === peerBase) refuse();
    const stop = new AbortController();
    const signal = AbortSignal.any([scope.signal, stop.signal]);
    const check = () => { signal.throwIfAborted(); checkOwner(); policy.check(); };
    let remote: Awaited<ReturnType<typeof openPeerDirectory>> | undefined;
    const api = createProviderShareApi({
      captureScope: () => ({ isCurrent() {
        try { check(); return true; } catch { return false; }
      } }),
      request: (path, { method }) => services.serverApi(path, {
        method, baseUrl: endpoint, signal, beforeDispatch: check,
        authAdmission() { check(); return true; },
        timeoutMs: 1500, transientGatewayRetries: 1, cache: 'no-store', redactErrorDetails: true,
      }),
    });
    async function localShares() {
      const rows = await api.listReceived();
      check();
      if (rows.authorityIncomplete || rows.unavailableShareIds?.length || rows.retainedShareIds?.length ||
          rows.some(row => row.owner.region !== realm) || new Set(rows.map(row => row.shareId)).size !== rows.length) refuse();
      return rows.filter(policy.enabled);
    }
    const off = onAppSessionInvalidated(() => stop.abort());
    let closed = false;
    function close() {
      if (closed) return;
      closed = true;
      lookup = undefined;
      off();
      stop.abort();
      remote?.close();
      if (reading === flight) reading = null;
      flight.resolve();
    }
    const flight = Promise.withResolvers<void>();
    reading = flight;
    signal.addEventListener('abort', close, { once: true });
    let retained = false;
    try {
      check();
      let local: ProviderShareReceived[];
      try {
        local = await localShares();
      } catch {
        check();
        return unconfirmed;
      }
      check();
      try {
        remote = await openPeerDirectory({
          region: peer, device, version, authBase, peerBase, ownerKey: owner, ownerLifetime: lifetime,
          serverApi: services.serverApi, signal, check, enabled: policy.enabled, checkRow: policy.checkRow, createWebSocket,
        });
      } catch {
        check();
        remote = undefined;
      }
      check();
      const peerDirectory = remote;
      const snapshot = peerDirectory?.capturePeerCatalog();
      const view = snapshot && link.adaptReceivedPeerCatalog(snapshot, { signal, assertAuthorized: check });
      if (peerDirectory && (!snapshot || !view || view.shares.length !== snapshot.shares.length ||
          view.shares.some((row, index) => row !== snapshot.shares[index]))) return unconfirmed;
      if (view) peerShareIds = new Set(view.shares.map(row => row.shareId));
      const shares = [...local, ...(view?.shares ?? [])];
      const entries = new Map(shares.map(row => [row.shareId, { row, epoch: ++sequence }]));
      if (entries.size !== shares.length || shares.some(row =>
        parseProviderShareAgentDeviceId('share:' + row.shareId) !== row.shareId)) refuse();
      const find = (id: string) => entries.get(id)?.row;
      const epoch = (id: string) => entries.get(id)?.epoch ?? refuse();
      lookup = id => {
        try {
          check();
          const row = find(id);
          return row?.owner.region === realm && row.status === 'active' ? row.hostDeviceId : null;
        } catch { return null; }
      };
      const checks: Array<() => void> = [];
      const invoke = link.createReceivedCatalogInvoke({
        signal, assertAuthorized: check, accessEpoch: epoch, registerDelivery: verify => checks.push(verify),
        receivedShareHost: lookup,
      });
      const result = await receivedProviderCatalogs([...args], {
        shares: shareDeviceId ? shares.filter(row => `share:${row.shareId}` === shareDeviceId) : shares,
        find, epoch, running: true, ready: peerDirectory !== undefined,
        invoke(target, channel, params, options) {
          const member = find(parseProviderShareAgentDeviceId(target) ?? refuse()) ?? refuse();
          if (member.status !== 'active' || channel !== 'maker:provider:list') refuse();
          policy.checkRow(member);
          const send = member.owner.region === realm ? invoke : view?.invoke;
          if (!send) refuse();
          return send(target, channel, params, options);
        },
        assertOwner() { check(); view?.assertCurrent(); },
        registerReplyCheck: verify => checks.push(verify),
      });
      check();
      if (result.shares.length) {
        try {
          if (!isDeepStrictEqual(local, await localShares())) refuse();
          await peerDirectory?.revalidate();
        } catch { refuse(); }
      }
      const verify = () => {
        check();
        view?.assertCurrent();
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
      receivedShareHost: (id: string) => (sessionLookup ? sessionLookup(id) : lookup?.(id) ?? null),
      activeDirectoryShareHost: (id: string) => lookup?.(id) ?? null,
      peerRegionShare: (id: string) => peerShareIds && peerShareIds.has(id),
      receivedSharesAllowed() {
        try { captureCatalogPolicy(profile); return true; } catch { return false; }
      },
      invokeReceivedCatalogs,
    },
  };
}
