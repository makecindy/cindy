import {
  parseProviderSharePeer,
  type ProviderShareLinkPreview,
  type ProviderShareRequestState,
} from '@cindy/device-link';
import type { DataOwnerPushStamp } from '../../../../desktop/src/shared/dataOwnerPush.js';
import { MAKER_PUSH } from '../../../../desktop/src/main/maker-ipc/channels.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostShareAccess } from './providerShareAccessCore.js';

export interface ShareCatalogWiringRosterOwner {
  running(): boolean;
  refresh(reason: string): Promise<void>;
  complete(): ReturnType<HostShareAccess['ownedShares']>;
}

export interface ShareCatalogWiringTarget {
  access: Pick<HostShareAccess, 'ownedShares' | 'onOwnedChanged' | 'receivedShares' | 'onReceivedChanged'>;
  lifecycle: {
    runtimeKey(): string | null;
    owner(): ShareCatalogWiringRosterOwner | null;
    onRuntimeChanged?(listener: () => void): () => void;
  };
  owner: { capture(): () => void };
  authority: { current(): boolean };
  notifyReceivedCatalogChanged?(agentDeviceId: string): void;
}

export interface ShareEventsPort<TTarget extends ShareCatalogWiringTarget = ShareCatalogWiringTarget> {
  attach(target: TTarget): () => void;
  guestEventsFor(current: () => boolean): {
    settled(state: ProviderShareRequestState, preview: ProviderShareLinkPreview | null): void;
  };
}

export interface ShareCatalogPushPort<TTarget extends ShareCatalogWiringTarget = ShareCatalogWiringTarget> {
  attach(target: TTarget): () => void;
  guestCatalogChangedFor(current: () => boolean): (agentDeviceId: string) => boolean | void;
  receivePeerPush(srcPeer: string, channel: string): boolean;
}

export interface ShareCatalogWiringCoreDeps<
  TTarget extends ShareCatalogWiringTarget = ShareCatalogWiringTarget,
  TEvents extends ShareEventsPort<TTarget> = ShareEventsPort<TTarget>,
  TCatalog extends ShareCatalogPushPort<TTarget> = ShareCatalogPushPort<TTarget>,
> {
  createEvents(): TEvents;
  createCatalogPush(): TCatalog;
  ownerStamp(): DataOwnerPushStamp | null;
  authRealm?(): 'cn' | 'global' | null;
  isHeld?(): boolean;
  isWritable?(): boolean;
  isPeerAllowed?(srcPeer: string): boolean;
  onInvalidated?(listener: () => void): () => void;
  dedupeLimit?: number;
}

export interface ShareSameRegionPeerPushOptions {
  deliveryId?: string;
  current?: () => boolean;
}

type Unsubscribe = () => void;

interface ActiveSubscription {
  readonly id: number;
  detached: boolean;
  readonly cleanups: Unsubscribe[];
}

interface ActiveSession<TTarget extends ShareCatalogWiringTarget> {
  readonly id: number;
  readonly command: TTarget;
  readonly ownerKey: string;
  closed: boolean;
  sub: ActiveSubscription | null;
  readonly sessionCleanups: Unsubscribe[];
  readonly seenDeliveries: Set<string>;
}

const DEFAULT_DEDUPE_LIMIT = 512;

function ownerKeyOf(owner: DataOwnerPushStamp | null): string | null {
  return owner?.dataOwnerId ? JSON.stringify([owner.dataOwnerId, owner.ownerGeneration]) : null;
}

function runReverseCleanups(cleanups: Unsubscribe[]): void {
  const pending = cleanups.splice(0).reverse();
  let firstError: unknown = undefined;
  let hasError = false;
  for (const cleanup of pending) {
    try {
      cleanup();
    } catch (error) {
      if (!hasError) {
        firstError = error;
        hasError = true;
      }
    }
  }
  if (hasError) throw firstError;
}

function rememberBounded(set: Set<string>, key: string, limit: number): void {
  set.add(key);
  while (set.size > limit) {
    set.delete(set.values().next().value!);
  }
}

export function createShareCatalogWiringCore<
  TTarget extends ShareCatalogWiringTarget,
  TEvents extends ShareEventsPort<TTarget>,
  TCatalog extends ShareCatalogPushPort<TTarget>,
>(deps: ShareCatalogWiringCoreDeps<TTarget, TEvents, TCatalog>) {
  const dedupeLimit = Math.max(1, deps.dedupeLimit ?? DEFAULT_DEDUPE_LIMIT);
  const events = deps.createEvents();
  const catalogPush = deps.createCatalogPush();

  let sessionSeq = 0;
  let subSeq = 0;
  let activeSession: ActiveSession<TTarget> | null = null;
  const emittingShares = new Set<string>();

  function revokeSubscription(session: ActiveSession<TTarget>, sub: ActiveSubscription | null): void {
    if (!sub || sub.detached) return;
    sub.detached = true;
    if (session.sub === sub) {
      session.sub = null;
    }
    runReverseCleanups(sub.cleanups);
  }

  function closeSession(session: ActiveSession<TTarget>): void {
    if (session.closed) return;
    session.closed = true;
    if (activeSession === session) {
      activeSession = null;
    }
    session.seenDeliveries.clear();
    const sub = session.sub;
    session.sub = null;
    let firstError: unknown = undefined;
    let hasError = false;
    try {
      runReverseCleanups(session.sessionCleanups);
    } catch (error) {
      firstError = error;
      hasError = true;
    }
    try {
      revokeSubscription(session, sub);
    } catch (error) {
      if (!hasError) {
        firstError = error;
        hasError = true;
      }
    }
    if (hasError) throw firstError;
  }

  function evaluateSession(session: ActiveSession<TTarget>): 'live' | 'held' | 'dead' {
    if (activeSession !== session || session.closed) return 'dead';
    if (ownerKeyOf(deps.ownerStamp()) !== session.ownerKey) return 'dead';
    if (deps.isWritable && !deps.isWritable()) return 'dead';
    if (deps.isHeld?.()) return 'held';
    const runtimeKey = session.command.lifecycle.runtimeKey();
    if (runtimeKey !== null && !session.command.authority.current()) return 'dead';
    return 'live';
  }

  function subscribe(session: ActiveSession<TTarget>): ActiveSubscription {
    const sub: ActiveSubscription = { id: ++subSeq, detached: false, cleanups: [] };
    const command = session.command;

    const isSubLive = (): boolean => {
      if (activeSession !== session || session.closed || session.sub !== sub || sub.detached) return false;
      const status = evaluateSession(session);
      if (status === 'dead') {
        try { closeSession(session); } catch { }
        return false;
      }
      if (status === 'held') {
        try { revokeSubscription(session, sub); } catch { }
        return false;
      }
      return true;
    };

    const gatedTarget = {
      ...command,
      access: {
        ownedShares: () => (isSubLive() ? command.access.ownedShares() : null),
        receivedShares: () => (isSubLive() ? command.access.receivedShares() : null),
        onOwnedChanged: (listener: () => void) => command.access.onOwnedChanged(() => {
          if (isSubLive()) listener();
        }),
        onReceivedChanged: (listener: () => void) => command.access.onReceivedChanged(() => {
          if (isSubLive()) listener();
        }),
      },
      lifecycle: {
        ...command.lifecycle,
        runtimeKey: () => (isSubLive() ? command.lifecycle.runtimeKey() : null),
        owner: () => (isSubLive() ? command.lifecycle.owner() : null),
      },
      owner: {
        capture() {
          if (!isSubLive()) throwIpcError('PRECONDITION_FAILED', 'Provider share scope changed');
          const guard = command.owner.capture();
          return () => {
            if (!isSubLive()) throwIpcError('PRECONDITION_FAILED', 'Provider share scope changed');
            guard();
          };
        },
      },
    } as TTarget;

    session.sub = sub;
    try {
      const detachEvents = events.attach(gatedTarget);
      if (sub.detached || session.closed || activeSession !== session) {
        detachEvents();
        return sub;
      }
      sub.cleanups.push(detachEvents);
      const detachCatalog = catalogPush.attach(gatedTarget);
      if (sub.detached || session.closed || activeSession !== session) {
        try {
          detachCatalog();
        } finally {
          revokeSubscription(session, sub);
        }
        return sub;
      }
      sub.cleanups.push(detachCatalog);
      return sub;
    } catch (error) {
      try { revokeSubscription(session, sub); } catch { }
      throw error;
    }
  }

  function reconcile(session: ActiveSession<TTarget>): boolean {
    if (activeSession !== session || session.closed) return false;
    const status = evaluateSession(session);
    if (status === 'dead') {
      closeSession(session);
      return false;
    }
    if (status === 'held') {
      revokeSubscription(session, session.sub);
      return false;
    }
    if (!session.sub) {
      subscribe(session);
    }
    return !!session.sub && !session.sub.detached;
  }

  function attach(command: TTarget): Unsubscribe {
    if (activeSession) {
      try { reconcile(activeSession); } catch { }
    }
    if (activeSession) {
      throw new Error('Provider share catalog wiring is already attached');
    }
    const key = ownerKeyOf(deps.ownerStamp());
    if (!key) {
      throw new Error('Provider share owner stamp is unavailable');
    }
    if (deps.isHeld?.()) {
      throw new Error('Provider share profile is held');
    }
    if (deps.isWritable && !deps.isWritable()) {
      throw new Error('Provider share write authority is unavailable');
    }
    const initialRuntimeKey = command.lifecycle.runtimeKey();
    if (initialRuntimeKey !== null && !command.authority.current()) {
      throw new Error('Provider share write authority is unavailable');
    }

    const session: ActiveSession<TTarget> = {
      id: ++sessionSeq,
      command,
      ownerKey: key,
      closed: false,
      sub: null,
      sessionCleanups: [],
      seenDeliveries: new Set(),
    };
    activeSession = session;
    try {
      subscribe(session);
      if (session.closed || activeSession !== session) {
        return () => { closeSession(session); };
      }
      if (deps.onInvalidated) {
        const offInvalidated = deps.onInvalidated(() => {
          try { reconcile(session); } catch { }
        });
        if (session.closed || activeSession !== session) {
          offInvalidated();
          return () => { closeSession(session); };
        }
        session.sessionCleanups.push(offInvalidated);
      }
      if (command.lifecycle.onRuntimeChanged) {
        const offRuntime = command.lifecycle.onRuntimeChanged(() => {
          try { reconcile(session); } catch { }
        });
        if (session.closed || activeSession !== session) {
          offRuntime();
          return () => { closeSession(session); };
        }
        session.sessionCleanups.push(offRuntime);
      }
    } catch (error) {
      try { closeSession(session); } catch { }
      throw error;
    }

    return () => {
      closeSession(session);
    };
  }

  function guestEventsFor(current: () => boolean) {
    if (activeSession) {
      try { reconcile(activeSession); } catch { }
    }
    const session = activeSession;
    const sub = session?.sub ?? null;
    if (!session || session.closed || !sub || sub.detached) {
      return {
        settled(_state: ProviderShareRequestState, _preview: ProviderShareLinkPreview | null): void {},
        catalogChanged(_agentDeviceId: string): boolean { return false; },
      };
    }
    const guardedCurrent = (): boolean => {
      if (activeSession !== session || session.closed || session.sub !== sub || sub.detached) return false;
      if (!current()) return false;
      return evaluateSession(session) === 'live';
    };
    const baseEvents = events.guestEventsFor(guardedCurrent);
    const baseCatalogChanged = catalogPush.guestCatalogChangedFor(guardedCurrent);
    return {
      settled: baseEvents.settled,
      catalogChanged(agentDeviceId: string): boolean {
        if (!guardedCurrent()) return false;
        if (emittingShares.has(agentDeviceId)) return false;
        emittingShares.add(agentDeviceId);
        try {
          return baseCatalogChanged(agentDeviceId) === true;
        } finally {
          emittingShares.delete(agentDeviceId);
        }
      },
    };
  }

  function receivePeerPush(srcPeer: string, channel: string, options: ShareSameRegionPeerPushOptions = {}): boolean {
    if (options.current && !options.current()) return false;
    if (channel !== MAKER_PUSH.PROVIDER_CHANGED) return false;
    const peer = parseProviderSharePeer(srcPeer);
    if (peer?.role !== 'host') return false;
    const session = activeSession;
    if (!session) return false;
    try {
      if (!reconcile(session)) return false;
    } catch {
      return false;
    }
    const sub = session.sub;
    if (activeSession !== session || session.closed || !sub || sub.detached) return false;
    if (deps.isPeerAllowed && !deps.isPeerAllowed(srcPeer)) return false;
    const runtimeKey = session.command.lifecycle.runtimeKey();
    if (!runtimeKey || !session.command.authority.current()) return false;
    let shares: ReturnType<NonNullable<ReturnType<HostShareAccess['receivedShares']>>['list']> | null = null;
    try {
      shares = session.command.access.receivedShares()?.list() ?? null;
    } catch {
      return false;
    }
    const matched = shares?.find(share =>
      share.shareId === peer.shareId
      && share.hostDeviceId === peer.deviceId
      && share.status === 'active');
    if (!matched) return false;
    const realm = deps.authRealm?.() ?? null;
    if (realm && matched.owner?.region && matched.owner.region !== realm) return false;

    const deliveryKey = options.deliveryId
      ? JSON.stringify([session.ownerKey, runtimeKey, srcPeer, channel, options.deliveryId])
      : null;
    if (deliveryKey && session.seenDeliveries.has(deliveryKey)) return false;
    const guardKey = `share:${peer.shareId}`;
    if (emittingShares.has(guardKey)) return false;
    emittingShares.add(guardKey);
    try {
      const delivered = catalogPush.receivePeerPush(srcPeer, channel);
      if (delivered && deliveryKey) {
        rememberBounded(session.seenDeliveries, deliveryKey, dedupeLimit);
      }
      return delivered;
    } finally {
      emittingShares.delete(guardKey);
    }
  }

  function createInboundPeerPushHandler(current: () => boolean) {
    return (srcPeer: string, channel: string, deliveryId?: string): boolean =>
      receivePeerPush(srcPeer, channel, { current, ...(deliveryId ? { deliveryId } : {}) });
  }

  return {
    events,
    catalogPush,
    shareEvents: {
      attach,
      guestEventsFor,
    },
    receivePeerPush,
    createInboundPeerPushHandler,
    sync(): boolean {
      return activeSession ? reconcile(activeSession) : false;
    },
    isAttached: (): boolean => !!activeSession && !activeSession.closed && !!activeSession.sub && !activeSession.sub.detached,
    detach(): void {
      if (activeSession) closeSession(activeSession);
    },
  };
}

export type ShareCatalogWiringCore = ReturnType<typeof createShareCatalogWiringCore>;
