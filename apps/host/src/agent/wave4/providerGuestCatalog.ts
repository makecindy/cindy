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
import {
  borrowGuestCatalogSource, ownGuestCatalogSource, type GuestCatalogShares, type GuestCatalogSource, type ProviderGuestCatalogSharedRuntime,
} from './providerGuestCatalogSourceCore.js';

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
  shared?: ProviderGuestCatalogSharedRuntime;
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
  function own(): GuestCatalogSource {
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
    const directory = link && createHostShareDirectory({
      shares: guest,
      ownerKey: received.authorityOwnerKey,
      isBoundaryPending: received.isBoundaryPending,
      holdGeneration: () => sources.holdGeneration(),
      revocation: () => link.settingsRevocation,
      read: read => link.invokeGuardedDeviceRead(read),
    });
    return ownGuestCatalogSource({
      shares: {
        state: guest.state, list: guest.list, accessEpoch: guest.accessEpoch, snapshot: guest.snapshot,
        requests: () => guest.requests, reads: () => guest.reads, refresh: reason => guest.refresh(reason),
      },
      directory: directory || null,
      onChanged: guest.onChanged,
      start: guest.start,
      stop: guest.stop,
    });
  }
  const link = sources.shared ? undefined : sources.deviceLink?.();
  const source = sources.shared ? borrowGuestCatalogSource(sources.shared) : own();
  const view = () => source.shares();
  function currentLink() {
    if (!link || sources.deviceLink?.() !== link || !link.settingsRevocation) refused();
    return link.settingsRevocation;
  }
  function stop() {
    running = false;
    source.stop();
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
    if (!running) { running = true; source.start(); }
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
    const pinned = view() ?? refused();
    if (!running) { start(); await source.resume(pinned); check(); }
    function confirmed() {
      scope.assertCurrent();
      if (!running || pinned.state() !== 'confirmed') refused();
    }
    confirmed();
    const directory = source.directory();
    if (source.borrowed) { if (!directory) refused(); }
    else if (sources.deviceLink) currentLink();
    else if (!sources.invokeShare) refused();
    const shares = pinned.list();
    const epochs = shares.map(row => pinned.accessEpoch(row.shareId));
    function authorized() {
      confirmed();
      if (shares.some((row, i) => pinned.accessEpoch(row.shareId) !== epochs[i])) refused();
    }
    const revoked = Promise.withResolvers<never>();
    const cancel = () => revoked.reject(new Error('Provider share retired'));
    const unsubscribe = source.onChanged(() => { if (!valid(authorized)) cancel(); });
    const flight = new AbortController();
    const signal = AbortSignal.any([scope.signal, shutdown.signal, flight.signal]);
    signal.addEventListener('abort', cancel, { once: true });
    let refusedSend = false;
    try {
      const result = await Promise.race([revoked.promise, receivedProviderCatalogs([...args], {
        running, ready: true, shares, assertOwner: confirmed,
        epoch: id => pinned.accessEpoch(id), find: id => pinned.list().find(row => row.shareId === id),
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
              if (!source.borrowed) currentLink();
              preSend();
            },
            captured(access) {
              ctx.registerReplyCheck!(() => valid(() => {
                confirmed();
                if (source.borrowed) access.assertCurrent();
                else currentLink().assertCurrent(access.revocation);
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
    const bound: GuestCatalogShares | null = guestBound ? view() : null;
    const revision = bound?.snapshot().receivedChangeSequence;
    const run = async () => {
      check();
      if (isProviderSharePureNodeAction(action)) {
        return management[PROVIDER_SHARE_COMMAND_CHANNEL](args, { ...ctx, assertCallerAuthorized: scope.assertCurrent });
      }
      if ((source.borrowed || sources.deviceLink) && (action === 'received' || (action === 'received-snapshot' && raw.favoriteRecovery === undefined))) {
        const shares = bound ?? refused();
        const verify = () => {
          scope.assertCurrent();
          if (!source.borrowed) currentLink();
          if (!running || shares.state() !== 'confirmed' || shares.snapshot().receivedChangeSequence !== revision) refused();
        };
        verify();
        ctx.registerReplyCheck!(() => valid(verify));
        if (action === 'received-snapshot') return shares.snapshot();
        void shares.refresh('ui');
        return shares.list();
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
        if (guestBound && (!bound || bound.state() !== 'confirmed' || bound.snapshot().receivedChangeSequence !== revision)) refused();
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

  const requests: ReturnType<GuestCatalogShares['requests']> = {
    notifies: () => view()?.requests().notifies() ?? false,
    session() { writable(); if (!running) refused(); return (view() ?? refused()).requests().session(); },
    refresh(reason) {
      const shares = running && valid(writable) ? view() : null;
      return shares ? shares.requests().refresh(reason) : Promise.resolve();
    },
    refreshAfterCurrent(reason) {
      const shares = running && valid(writable) ? view() : null;
      return shares ? shares.requests().refreshAfterCurrent(reason) : Promise.resolve();
    },
    find(shareId) { deliver(); const shares = running ? view() : null; return shares ? shares.requests().find(shareId) : null; },
    directoryRegion: share => (view() ?? refused()).requests().directoryRegion(share),
  };

  const reads: ReturnType<GuestCatalogShares['reads']> = {
    changeSequence() { deliver(); return (view() ?? refused()).reads().changeSequence(); },
    resolveWhenReady(agentDeviceId, options) {
      writable();
      if (!running) refused();
      return (view() ?? refused()).reads().resolveWhenReady(agentDeviceId, options);
    },
  };

  return {
    receivedShares: {
      state() { deliver(); return running ? view()?.state() ?? 'unavailable' : 'unavailable'; },
      snapshot(recovery?: Parameters<GuestCatalogShares['snapshot']>[0]) {
        deliver();
        if (!running) refused();
        return (view() ?? refused()).snapshot(recovery);
      },
      reads,
      accessEpoch(id: string) { deliver(); return (view() ?? refused()).accessEpoch(id); },
      list(options?: { retainUnavailable: true }) {
        deliver();
        const shares = running ? view() : null;
        return shares ? shares.list(options) : [];
      },
      requests,
    },
    start, close, active: () => source.active(view(), running),
    refresh() { writable(); if (!running) refused(); return (view() ?? refused()).refresh('manual'); },
    'maker:provider-share:received-catalogs': catalogs,
    [PROVIDER_SHARE_COMMAND_CHANNEL]: command,
  };
}
