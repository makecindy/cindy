import { CindyAuthClient, type AuthClientOptions, type AuthMe, type AuthRegion } from '@cindy/auth-client';
import { isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import { readAuthEndpoints, trustedServiceUrl } from '../../auth/endpoints.mjs';
import { assertHostSessionRegion } from '../../auth/region-policy.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { createDeletionReceiptSource } from '../m4/deletionReceiptSource.js';
import { createAccountMarketOwnerBridge, type AccountMarketOwnerPorts } from './accountMarketOwnerBridge.js';
import { beginDeletionWrite } from './accountDeletionFlightCore.js';

type Account = Parameters<AccountMarketOwnerPorts['accessToken']>[0];
type ReceiptPorts = Parameters<typeof createDeletionReceiptSource>[0];
type Bridge = ReturnType<typeof createAccountMarketOwnerBridge>;
type Registration = (ctx: HostIpcHandlerContext) => DocumentRegistration | null;

export interface AccountRuntimePorts extends Omit<AccountMarketOwnerPorts,
  'document' | 'clientOptions' | 'qrBaseUrl' | 'commitSignOut' | 'reloadProfile' | 'store' | 'withRefreshFlight'> {
  store: AccountMarketOwnerPorts['store'] & ReceiptPorts['store'];
  nativeInstance: string;
  registeredDocument: Registration;
  signedOutDocument?: Registration;
  deviceId(): string;
  authFetch: AuthClientOptions['fetch'];
  configDir?: string;
  withRefreshFlight: NonNullable<AccountMarketOwnerPorts['withRefreshFlight']>;
  commitSignedOut?(account: Account): void;
  profile?: {
    dispatchProjection(): number;
    publish(account: Account, me: AuthMe, sequence: number): boolean;
  };
}

function unavailable(): never {
  throw new Error('[PRECONDITION_FAILED] Account runtime unavailable');
}

export function createAccountRuntime(ports: AccountRuntimePorts) {
  const { nativeInstance, store, profileDir } = ports;
  const retired = new AbortController();
  const documents = new WeakMap<DocumentRegistration, NonNullable<ReturnType<ReceiptPorts['document']>>>();
  let generation = 0;
  function current() {
    if (retired.signal.aborted || ports.store !== store || ports.nativeInstance !== nativeInstance ||
        ports.profileDir !== profileDir || isAppSessionBoundaryPending()) unavailable();
  }
  function document(ctx: HostIpcHandlerContext) {
    current();
    if (!nativeInstance || ctx.nativeHostInstance !== nativeInstance || ctx.caller !== 'local' ||
        !ctx.assertCallerAuthorized || !ctx.registerReplyCheck || !ctx.callerDocument) unavailable();
    const { dataOwnerId, ownerGeneration } = ctx.owner;
    const registration = dataOwnerId === null ? ports.signedOutDocument?.(ctx) : ports.registeredDocument(ctx);
    if (!registration || !registration.connection || registration.signal.aborted ||
        registration.document !== ctx.callerDocument || registration.owner.dataOwnerId !== dataOwnerId ||
        registration.owner.ownerGeneration !== ownerGeneration) unavailable();
    let doc = documents.get(registration);
    if (!doc) {
      const signal = AbortSignal.any([registration.signal, retired.signal]);
      const id = ++generation;
      doc = { signal, connection: registration, generation: id, currentGeneration: () => signal.aborted ? -1 : id };
      documents.set(registration, doc);
    }
    return doc;
  }
  function endpoints(realm: AuthRegion) {
    current();
    if (realm !== 'cn' && realm !== 'global') unavailable();
    return readAuthEndpoints(realm, ports.configDir);
  }
  function clientOptions(region: AuthRegion): AuthClientOptions {
    const baseUrl = trustedServiceUrl(endpoints(region).authApiBaseUrl) ?? unavailable();
    const deviceId = ports.deviceId();
    if (!deviceId) unavailable();
    return {
      region, baseUrl, deviceId, clientType: 'desktop',
      fetch(url, init) {
        if (ports.deviceId() !== deviceId || trustedServiceUrl(endpoints(region).authApiBaseUrl) !== baseUrl ||
            new URL(url).origin !== new URL(baseUrl).origin) unavailable();
        return ports.authFetch(url, init);
      },
    };
  }
  const projection = ports.profile;
  const signOut = ports.commitSignedOut;
  const bridge = createAccountMarketOwnerBridge({
    ...ports, document, clientOptions,
    admission() { current(); return ports.admission(); },
    qrBaseUrl(realm) { return new URL('/download/', endpoints(realm).websiteUrl ?? unavailable()).href; },
    reloadProfile: projection && (async (account, check) => {
      const sequence = projection.dispatchProjection();
      const token = ports.accessToken(account);
      const options = clientOptions(account.realm);
      if (!token) unavailable();
      check();
      const me = await new CindyAuthClient(options).getMe(token);
      assertHostSessionRegion({ packageRegion: ports.buildRegion, sessionRealm: account.realm, membershipKind: me.membership.kind });
      if (me.membership.id !== account.id || me.passportId !== account.passportId ||
          ports.profile !== projection || ports.accessToken(account) !== token) unavailable();
      check();
      if (!projection.publish(account, me, sequence)) unavailable();
    }),
    commitSignOut: signOut && ((account, clear) => {
      if (ports.commitSignedOut !== signOut) unavailable();
      clear();
      signOut(account);
      const next = ports.owner();
      if (next.id !== null || next.passportId !== null || next.realm !== account.realm || next.epoch !== account.epoch + 1) unavailable();
    }),
  });
  const receipts = createDeletionReceiptSource({
    ...ports, document, clientOptions, legacyRealm: ports.buildRegion,
    currentLease() { current(); return ports.admission(); },
  });
  return {
    ...bridge,
    invoke(channel: Parameters<Bridge['invokeLifecycle']>[0] | keyof typeof receipts,
      args: readonly unknown[], ctx: HostIpcHandlerContext) {
      if (channel === 'auth:account-deletion:get-status') return receipts[channel](ctx);
      if (channel === 'auth:account-deletion:clear-receipt') {
        const release = beginDeletionWrite(profileDir);
        return receipts[channel](ctx).finally(release);
      }
      return bridge.invokeLifecycle(channel, args, ctx);
    },
    close() { retired.abort(); bridge.close(); },
  };
}
