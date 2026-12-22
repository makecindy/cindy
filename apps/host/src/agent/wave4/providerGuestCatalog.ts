import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext as Caller, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { receivedProviderCatalogs, type CatalogInvoke } from '../../../../desktop/src/main/device-link/providerShareCommandsCore.js';
import {
  isProviderShareCommandAction, isProviderSharePureNodeAction, type ProviderShareCommandAction, type ProviderSharePureNodeCommand,
} from '../../../../desktop/src/main/device-link/providerShareManagementRuntimeCore.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import { createProviderShareManagementSource, PROVIDER_SHARE_COMMAND_CHANNEL } from '../presweep/providerShareManagement.js';
import { createHostProviderShareGuest, type HostReceivedSharesDeps } from '../provider-share-received.js';
import { createHostShareDirectory, SHARE_DIRECTORY_CHANNEL } from '../provider-share-directory.js';
import type { createHostDeviceLink } from '../../device-link.js';
import type { SessionControlAdmission } from '../session-control-admission.js';

type LocalAction = Exclude<ProviderShareCommandAction, ProviderSharePureNodeCommand['action']>;
type Lease = NonNullable<ReturnType<SessionControlAdmission['current']>> & { assertDeliveryCurrent?(): void };

interface LocalPort {
  readonly registration: DocumentRegistration;
  assertCurrent(): void;
  prepare(raw: Readonly<Record<string, unknown>>, scope: RequestDocumentScope): Promise<
    { result: unknown } | { commit(check: () => void): Promise<unknown> }
  >;
}

export interface ProviderGuestCatalogSources {
  readonly received: HostReceivedSharesDeps;
  readonly sessionControl: SessionControlAdmission;
  readonly lifetime: AbortSignal;
  holdGeneration(): number;
  invokeShare?: CatalogInvoke;
  deviceLink?(): Pick<ReturnType<typeof createHostDeviceLink>, 'settingsRevocation' | 'invokeGuardedDeviceRead'> | null;
  captureDocument(ctx: Caller, owner: () => HostIpcOwnerStamp, delivery: { assertCurrent(): void }): RequestDocumentScope | null;
  local?(registration: DocumentRegistration, action: LocalAction): LocalPort | undefined;
  changed(owner: HostIpcOwnerStamp, action: ProviderShareCommandAction): void;
}

function refused(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider sharing is no longer available');
}

function valid(check: () => void) {
  try { check(); return true; } catch { return false; }
}

export function createProviderGuestCatalog(sources: ProviderGuestCatalogSources) {
  const { received, sessionControl, lifetime } = sources;
  const lease: Lease = sessionControl.current() ?? refused();
  const db = getCurrentDbClientSnapshot() ?? refused();
  const owner = { ...received.ownerPushStamp() };
  const realm = received.authRealm(), key = received.authorityOwnerKey(), endpoint = received.endpoint();
  const documents = new Map<DocumentRegistration, () => void>();
  const shutdown = new AbortController();
  let running = false, armed = false;
  let tail = Promise.resolve();

  function deliver() {
    if (shutdown.signal.aborted || lifetime.aborted || !received.isAuthenticated() || received.isBoundaryPending() ||
        !matchesHostIpcOwnerStamp(received.ownerPushStamp(), owner) || owner.dataOwnerId !== db.userId ||
        getCurrentDbClientSnapshot() !== db || received.authRealm() !== realm || received.authorityOwnerKey() !== key ||
        received.endpoint() !== endpoint || sessionControl.current() !== lease || lease.profile !== sessionControl.profile) refused();
    (lease.assertDeliveryCurrent ?? lease.assertCurrent).call(lease);
  }
  function writable() {
    deliver();
    lease.assertCurrent();
    if (received.isProfileHeld()) refused();
  }
  const guest = createHostProviderShareGuest({
    ...received,
    serverApi(path, init) {
      writable();
      const generation = sources.holdGeneration();
      return received.serverApi(path, { ...init, beforeDispatch() {
        writable();
        if (!running || sources.holdGeneration() !== generation) refused();
        init.beforeDispatch?.();
      } });
    },
  });
  const link = sources.deviceLink?.();
  const directory = link && createHostShareDirectory({
    shares: guest,
    ownerKey: received.authorityOwnerKey,
    isBoundaryPending: received.isBoundaryPending,
    holdGeneration: () => sources.holdGeneration(),
    revocation: () => link.settingsRevocation,
    read: read => link.invokeGuardedDeviceRead(read),
  });
  function currentLink() {
    if (!link || sources.deviceLink?.() !== link || !link.settingsRevocation) refused();
    return link.settingsRevocation;
  }
  function stop() {
    running = false;
    guest.stop();
  }
  function close() {
    if (shutdown.signal.aborted) return;
    shutdown.abort();
    lifetime.removeEventListener('abort', close);
    for (const [doc, retire] of documents) doc.signal.removeEventListener('abort', retire);
    documents.clear();
    stop();
  }
  function start() {
    writable();
    armed = true;
    if (!running) { running = true; guest.start(); }
  }
  lifetime.throwIfAborted();
  lifetime.addEventListener('abort', close, { once: true });
  const management = createProviderShareManagementSource({
    sessionControl, holdGeneration: () => sources.holdGeneration(), readOwner: () => received.ownerPushStamp(),
    ownedChanged: stamp => sources.changed(stamp, 'set-visibility'),
  });

  function capture(ctx: Caller) {
    if (getDeviceLinkInvokeContext() || !ctx.callerDocument || ctx.caller !== 'local' || !ctx.registerReplyCheck)
      throwIpcError('PERMISSION_DENIED', 'Local document required');
    writable();
    const generation = sources.holdGeneration(), policy = received.sharingPolicyGeneration();
    const admission = { assertCurrent() {
      deliver();
      if (received.sharingPolicyGeneration() !== policy) refused();
    } };
    const scope = sources.captureDocument(ctx, () => received.ownerPushStamp(), admission) ?? refused();
    const doc = scope.registration;
    if (doc.document !== ctx.callerDocument || !matchesHostIpcOwnerStamp(doc.owner, owner)) refused();
    const check = () => {
      scope.assertCurrent();
      writable();
      if (generation !== sources.holdGeneration()) refused();
    };
    check();
    if (!documents.has(doc)) {
      const retire = () => {
        documents.delete(doc);
        if (!documents.size) stop();
      };
      documents.set(doc, retire);
      doc.signal.addEventListener('abort', retire, { once: true });
    }
    return { scope, check, doc };
  }

  async function catalogs(args: readonly unknown[], ctx: Caller) {
    const { scope, check } = capture(ctx);
    if (!armed) refused();
    if (!running) { start(); await guest.refresh('resume'); check(); }
    function confirmed() {
      scope.assertCurrent();
      if (!running || guest.state() !== 'confirmed') refused();
    }
    confirmed();
    if (sources.deviceLink) currentLink();
    else if (!sources.invokeShare) refused();
    const shares = guest.list();
    const epochs = shares.map(row => guest.accessEpoch(row.shareId));
    function authorized() {
      confirmed();
      if (shares.some((row, i) => guest.accessEpoch(row.shareId) !== epochs[i])) refused();
    }
    const revoked = Promise.withResolvers<never>();
    const cancel = () => revoked.reject(new Error('Provider share retired'));
    const unsubscribe = guest.onChanged(() => { if (!valid(authorized)) cancel(); });
    const flight = new AbortController();
    const signal = AbortSignal.any([scope.signal, shutdown.signal, flight.signal]);
    signal.addEventListener('abort', cancel, { once: true });
    let refusedSend = false;
    try {
      const result = await Promise.race([revoked.promise, receivedProviderCatalogs([...args], {
        running, ready: true, shares, assertOwner: confirmed,
        epoch: id => guest.accessEpoch(id), find: id => guest.list().find(row => row.shareId === id),
        registerReplyCheck: verify => ctx.registerReplyCheck!(() => valid(verify)),
        invoke(peer, channel, input, options) {
          const preSend = () => {
            try { check(); options?.preSend?.(); }
            catch (error) { refusedSend = true; throw error; }
          };
          preSend();
          if (!directory) return (sources.invokeShare ?? refused())(peer, channel, input, { preSend });
          if (channel !== SHARE_DIRECTORY_CHANNEL) refused();
          const row = shares.find(item => peer === 'share:' + item.shareId) ?? refused();
          return directory.readCatalog(row.shareId, input, {
            signal,
            assertCurrent() {
              signal.throwIfAborted();
              currentLink();
              preSend();
            },
            captured(access) {
              ctx.registerReplyCheck!(() => valid(() => {
                confirmed();
                currentLink().assertCurrent(access.revocation);
              }));
            },
          });
        },
      })]);
      if (refusedSend) refused();
      authorized();
      return result;
    } finally {
      unsubscribe();
      signal.removeEventListener('abort', cancel);
      flight.abort();
    }
  }

  async function command(args: readonly unknown[], ctx: Caller) {
    const { scope, check, doc } = capture(ctx);
    const raw = args[0] as Record<string, unknown> | undefined;
    const action = raw?.action;
    if (!raw || Array.isArray(raw) || !isProviderShareCommandAction(action)) throwIpcError('INVALID_PARAMS', 'Unknown command');
    const local = isProviderSharePureNodeAction(action) ? undefined : sources.local?.(doc, action);
    const guestBound = ['received', 'received-snapshot', 'set-credential-consent', 'leave', 'retry-model-catalog'].includes(action);
    const revision = guestBound ? guest.snapshot().receivedChangeSequence : undefined;
    const run = async () => {
      check();
      if (isProviderSharePureNodeAction(action)) {
        return management[PROVIDER_SHARE_COMMAND_CHANNEL](args, { ...ctx, assertCallerAuthorized: scope.assertCurrent });
      }
      if (sources.deviceLink && (action === 'received' || (action === 'received-snapshot' && raw.favoriteRecovery === undefined))) {
        const verify = () => {
          scope.assertCurrent();
          currentLink();
          if (!running || guest.state() !== 'confirmed' || guest.snapshot().receivedChangeSequence !== revision) refused();
        };
        verify();
        ctx.registerReplyCheck!(() => valid(verify));
        if (action === 'received-snapshot') return guest.snapshot();
        void guest.refresh('ui');
        return guest.list();
      }
      if (!local) throwIpcError('UNSUPPORTED_CAPABILITY', 'Local provider sharing action unavailable');
      const current = () => {
        scope.assertCurrent();
        if (local.registration !== doc) refused();
        local.assertCurrent();
      };
      current();
      ctx.registerReplyCheck!(() => valid(current));
      const checkGuest = () => {
        if (guestBound && (guest.state() !== 'confirmed' || guest.snapshot().receivedChangeSequence !== revision)) refused();
      };
      const beforeCommit = () => { current(); check(); checkGuest(); };
      beforeCommit();
      const prepared = await local.prepare(raw, { ...scope, assertCurrent: beforeCommit });
      if ('result' in prepared) {
        current(); checkGuest();
        ctx.registerReplyCheck!(() => valid(checkGuest));
        return prepared.result;
      }
      beforeCommit();
      const result = await prepared.commit(beforeCommit);
      current();
      sources.changed(owner, action);
      return result;
    };
    const pending = tail.then(run);
    tail = pending.then(() => undefined, () => undefined);
    return pending;
  }

  const requests: typeof guest.requests = {
    notifies: () => guest.requests.notifies(),
    session() { writable(); if (!running) refused(); return guest.requests.session(); },
    refresh(reason) { return running && valid(writable) ? guest.requests.refresh(reason) : Promise.resolve(); },
    refreshAfterCurrent(reason) { return running && valid(writable) ? guest.requests.refreshAfterCurrent(reason) : Promise.resolve(); },
    find(shareId) { deliver(); return running ? guest.requests.find(shareId) : null; },
    directoryRegion: share => guest.requests.directoryRegion(share),
  };

  const reads: typeof guest.reads = {
    changeSequence() { deliver(); return guest.reads.changeSequence(); },
    resolveWhenReady(agentDeviceId, options) {
      writable();
      if (!running) refused();
      return guest.reads.resolveWhenReady(agentDeviceId, options);
    },
  };

  return {
    receivedShares: {
      state() { deliver(); return guest.state(); },
      snapshot(recovery?: Parameters<typeof guest.snapshot>[0]) {
        deliver();
        if (!running) refused();
        return guest.snapshot(recovery);
      },
      reads,
      accessEpoch(id: string) { deliver(); return guest.accessEpoch(id); },
      list(options?: { retainUnavailable: true }) {
        deliver();
        return running ? guest.list(options) : [];
      },
      requests,
    },
    start, close, active: () => guest.snapshot().active,
    refresh() { writable(); if (!running) refused(); return guest.refresh('manual'); },
    'maker:provider-share:received-catalogs': catalogs,
    [PROVIDER_SHARE_COMMAND_CHANNEL]: command,
  };
}
