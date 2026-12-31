import {
  DL_REMOTE_TERMINAL_CHANNEL, DL_REMOTE_TERMINAL_EVENT_CHANNEL,
  DeviceLinkError, DeviceLinkUnsentInvokeError, OutboundOpenings, REMOTE_AGENT_CHANNEL, REMOTE_DESKTOP_CHANNEL, REMOTE_RESOURCE_GET_CHANNEL,
  REMOTE_RESOURCE_LIST_CHANNEL, REMOTE_RESOURCE_MANIFEST_CHANNEL, isCompletedInvokeRetryableReadChannel, isLatestHistoryRead, isScopedPeer,
  type CloseLinkOptions, type DeviceLinkClient, type DeviceLinkPeerRouteStateChanged, type DeviceLinkPeerTransportReset, type Envelope, type InvokePayload, type LinkClosePayload,
} from '@cindy/device-link';
import { readWithLinkRecovery, readWithSessionRecovery } from './focusedHistoryRead.js';
import { isSessionUnlinkedPushChannel, type AgentNetSessionLinks } from './sessionLinks.js';
import {
  PEER_LINK_CONNECTION_METHODS, PEER_LINK_DEVICE_LINK_TRANSPORT_METHODS,
  type PeerLinkConnectionMethod, type PeerLinkDeviceLinkTransportMethod, type PeerLinkMergedMethod, type PeerLinkRoutedMethod, type PeerLinks,
} from './peerLinks.js';

type Routed = Pick<PeerLinks, PeerLinkRoutedMethod | 'getInboundSessionToken' | 'hasDetachedInboundSession' | 'hasBackgroundTransferPressure' | 'hasPendingInvokeResult' | 'hasPeerViewPackageSupport' | 'hasActiveOutboundLink' | 'canCancelInvokeBeforeWrite'>;
type Owned = Pick<PeerLinks, PeerLinkConnectionMethod | PeerLinkDeviceLinkTransportMethod>;

function delegate(connection: DeviceLinkClient, names: readonly (PeerLinkConnectionMethod | PeerLinkDeviceLinkTransportMethod)[]): Owned {
  const methods: Record<string, (...args: unknown[]) => unknown> = {};
  for (const name of names)
    methods[name] = (...args: unknown[]) => (connection[name] as (...a: unknown[]) => unknown).apply(connection, args);
  return methods as unknown as Owned;
}

const OWNED_BY_CONNECTION = [...PEER_LINK_CONNECTION_METHODS, ...PEER_LINK_DEVICE_LINK_TRANSPORT_METHODS];
const MOBILE_OPEN_ACCEPT_MIN_MS = 250;
const MOBILE_OPEN_ACCEPT_MAX_MS = 500;
const VIEW_PACKAGE_LOCAL_ONLY = 'MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY';

function sessionInvokePayload(payload: InvokePayload): InvokePayload | null {
  const operation = payload.args?.[1];
  if (payload.channel !== 'maker:mcp-apps:v1' || !operation || typeof operation !== 'object' || !('op' in operation)) return payload;
  if (operation.op === 'package-read' || operation.op === 'package-ready') return null;
  if ((operation.op === 'open' || operation.op === 'open-session') && 'viewPackage' in operation && operation.viewPackage === 1) {
    const { viewPackage: _capability, ...request } = operation;
    return { ...payload, args: [payload.args[0], request, ...payload.args.slice(2)] };
  }
  return payload;
}

function deviceLinkIdle(target: DeviceLinkClient, dst: string): boolean {
  return !target.isLinkReady(dst) && !target.needsLinkRecovery(dst) && target.getReliableSendQueueDepth(dst) === 0;
}

export function outboundOnSession(target: DeviceLinkClient, links: AgentNetSessionLinks, dst: string): boolean {
  return links.ownsOutbound(dst) || (links.available(dst) && deviceLinkIdle(target, dst));
}

export function isDeviceLinkDrainedForHandoff(target: DeviceLinkClient, dst: string): boolean {
  if (target.hasPendingRequestsTo(dst)) return false;
  if (target.getReliableSendQueueDepth(dst) === 0) return true;
  return !isScopedPeer(dst) && target.needsLinkRecovery(dst) && !target.isLinkReady(dst)
    && !target.isOutboundExplicitlyClosed(dst) && target.hasOnlyUnwrittenInvokeSkips(dst);
}

export interface RouteSessionPeersOptions {
  isHandoffBlocked?: (dst: string) => boolean;
  legacyForHandoff?: () => DeviceLinkClient | null;
  canRecoverPendingOpen?: (dst: string) => boolean;
  onForeground?: (check: () => void) => () => void;
  isFocusedHistory?: (dst: string, sessionId: string) => boolean;
  historyFocusToken?: () => object | undefined;
  recoverHistoryLink?: (deviceId: string, check: () => void) => Promise<void>;
  onSessionHandoff?: (dst: string) => void;
}

export function routeSessionPeers(target: DeviceLinkClient, links: AgentNetSessionLinks,
  log?: { debug(message: string): void }, routeOptions?: RouteSessionPeersOptions): PeerLinks {
  target.onPresenceChanged((snapshot) => links.notePresence(snapshot));
  const outboundBySession = (dst: string) => routeOptions?.isHandoffBlocked?.(dst)
    ? links.ownsOutbound(dst) : outboundOnSession(target, links, dst);
  const routed = <R>(dst: string, choose: (useSession: boolean) => Promise<R>): Promise<R> => {
    if (links.ownsOutbound(dst) || links.available(dst) || !deviceLinkIdle(target, dst)) return choose(outboundBySession(dst));
    const wait = links.sessionWait(dst);
    if (!wait) return choose(outboundBySession(dst));
    const startedAt = performance.now();
    return wait.then(() => {
      const useSession = outboundBySession(dst);
      log?.debug(`agent-net session route waited peer=${dst.slice(0, 24)} ms=${Math.round(performance.now() - startedAt)} session=${useSession}`);
      return choose(useSession);
    });
  };
  const both = (first: () => () => void, second: () => () => void) => {
    const off = [first(), second()];
    return () => { for (const unsubscribe of off) unsubscribe(); };
  };
  const desktopLeases = new Map<string, { lease: string; session: string }>();
  const openings = new OutboundOpenings();
  const targetOutboundPeers = new Map<string, { pending: number; accepted: boolean }>();
  const targetCloseDecisions = new WeakMap<Envelope, boolean>();
  const targetReturnStalled = new Map<string, { generation: number; session: string; since: number }>();
  const silentHistoryStreams = new Map<string, string>();
  const pruneStalledPeers = () => {
    for (const [peer, stream] of silentHistoryStreams) {
      if (links.sessionStreamId(peer) !== stream) silentHistoryStreams.delete(peer);
    }
    for (const [peer, entry] of targetReturnStalled) {
      if (links.sessionStreamId(peer) !== entry.session || target.getPeerLinkGeneration(peer) !== entry.generation) {
        targetReturnStalled.delete(peer);
      }
    }
  };
  const catalogHandoff = (dst: string) => !isScopedPeer(dst) && target.needsLinkRecovery(dst)
    && !target.isLinkReady(dst) && routeOptions?.canRecoverPendingOpen?.(dst) !== false
    ? target.prepareCatalogHandoff?.(dst) : undefined;
  const canHandoffOpenLink = (dst: string): boolean =>
    !routeOptions?.isHandoffBlocked?.(dst) && (isDeviceLinkDrainedForHandoff(target, dst) || !!catalogHandoff(dst));
  const needsLegacyHandoff = (dst: string): boolean => {
    if (!routeOptions?.legacyForHandoff || isScopedPeer(dst) || targetOutboundPeers.get(dst)?.pending || !links.available(dst)) return false;
    const legacy = routeOptions.legacyForHandoff();
    return !!legacy && target.connectionFor(dst) === legacy && legacy.isLinkReady(dst)
      && legacy.hasActiveOutboundLink(dst) && !legacy.isOutboundExplicitlyClosed(dst)
      && routeOptions.canRecoverPendingOpen?.(dst) !== false && canHandoffOpenLink(dst);
  };
  const canCancelInvokeBeforeWrite = (dst: string) =>
    !outboundBySession(dst) && target.isLinkReady(dst) && !target.needsLinkRecovery(dst) && !needsLegacyHandoff(dst);
  const pendingRetire = new Set<string>();
  const tryRetireSupersededTarget = (dst: string): void => {
    if (!pendingRetire.has(dst)) return;
    if (!links.ownsOutbound(dst) || !isScopedPeer(dst) || (!target.isLinkReady(dst) && !target.needsLinkRecovery(dst))) {
      pendingRetire.delete(dst);
      return;
    }
    if (!canHandoffOpenLink(dst)) return;
    pendingRetire.delete(dst);
    target.closeLink?.(dst, 'transport-timeout');
  };
  target.onPeerSendProgress?.((peer) => tryRetireSupersededTarget(peer));
  const invokeThroughSession: Routed['invoke'] = async (dst, payload, timeoutMs, options) => {
    const request = sessionInvokePayload(payload);
    return request ? links.invoke(dst, request, timeoutMs, options)
      : { ok: false, error: { code: 'IPC_ERROR', message: VIEW_PACKAGE_LOCAL_ONLY } };
  };
  const focusedHistoryAllowed = (dst: string, id: string) => !isScopedPeer(dst) && routeOptions?.isFocusedHistory?.(dst, id) === true
    && routeOptions.canRecoverPendingOpen?.(dst) === true && !routeOptions.isHandoffBlocked?.(dst)
    && !target.isOutboundExplicitlyClosed(dst) && !links.isOutboundExplicitlyClosed(dst);
  const supplemented = new WeakSet<object>();
  const sessionReads = new WeakSet<object>();
  const ackWindow = (dst: string) => Math.max(1000, 4 * (links.peerRttMs?.(dst) ?? target.getRelayRttMs?.() ?? 0));
  const historyAckStalled = (dst: string, checkSingleWrite = false) => target.getReliableSendQueueDepth(dst) >= (checkSingleWrite ? 1 : 2) && target.hasPendingRequestsTo(dst)
    && (target.getReliableAckWaitMs?.(dst) ?? 0) >= ackWindow(dst);
  const canReadFocusedHistory = (dst: string, id: string) => {
    const stream = links.sessionStreamId(dst);
    const focus = routeOptions?.historyFocusToken?.();
    return !!stream && !(focus && (supplemented.has(focus) || sessionReads.has(focus))) && silentHistoryStreams.get(dst) !== stream && focusedHistoryAllowed(dst, id)
      && (target.needsLinkRecovery(dst) || !target.isLinkReady(dst) || historyAckStalled(dst));
  };
  const invoke: Routed['invoke'] = async (dst, payload, timeoutMs, options) => {
    if (options?.cancelBeforeWrite) {
      options.cancelBeforeWrite.throwIfAborted();
      const ready = () => canCancelInvokeBeforeWrite(dst);
      const routeError = (message: string) => new DeviceLinkError('LINK_NOT_OPEN',
        outboundBySession(dst) && sessionInvokePayload(payload) === null ? VIEW_PACKAGE_LOCAL_ONLY : message);
      if (!ready()) throw routeError('guarded retry requires a ready Device Link route');
      const generation = target.getPeerLinkGeneration(dst);
      return target.invoke(dst, payload, timeoutMs, {
        ...options,
        canRerouteBeforeWrite: undefined,
        beforeDispatch: () => {
          options.beforeDispatch?.();
          if (!ready() || target.getPeerLinkGeneration(dst) !== generation) {
            throw routeError('guarded retry route changed before admission');
          }
        },
      });
    }
    if (payload.channel === DL_REMOTE_TERMINAL_CHANNEL) {
      const allowClosedTargetTransport = links.ownsOutbound(dst) && links.isLinkReady(dst);
      return target.invoke(
        dst,
        payload,
        timeoutMs,
        allowClosedTargetTransport
          ? { ...options, allowClosedTargetTransport: true }
          : options,
      );
    }
    return routed(dst, async (useSession) => {
    const desktop = !isScopedPeer(dst) && payload.channel === REMOTE_DESKTOP_CHANNEL
      ? payload.args?.[0] as { op?: string; lease?: string; action?: string; kind?: string } | undefined : undefined;
    const lease = desktop?.lease;
    const bound = desktop && typeof lease === 'string' ? desktopLeases.get(dst) : undefined;
    const pinned = !!bound && bound.lease === lease;
    const session = links.sessionStreamId(dst);
    if (pinned && session !== bound.session) throw new DeviceLinkError('LINK_NOT_OPEN', 'desktop lease session closed');
    const remoteAgentOp = payload.channel === REMOTE_AGENT_CHANNEL
      ? (payload.args?.[0] as { op?: unknown } | undefined)?.op : undefined;
    const read = isCompletedInvokeRetryableReadChannel(payload.channel)
      || remoteAgentOp === 'poll' || remoteAgentOp === 'caps';
    if (!pinned && (useSession || (session && read && target.needsLinkRecovery(dst)))) {
      return invokeThroughSession(dst, payload, timeoutMs, options);
    }
    const bootstrap = desktop?.op === 'capabilities' || desktop?.op === 'screens' || desktop?.op === 'start'
      || (desktop?.op === 'permissions' && desktop.action === 'check')
      || (desktop?.op === 'credential' && (desktop.kind === 'open' || desktop.kind === 'exchange' || desktop.kind === 'prepare' || desktop.kind === 'status'));
    const eligible = read || bootstrap || payload.channel === REMOTE_RESOURCE_MANIFEST_CHANNEL
      || payload.channel === REMOTE_RESOURCE_LIST_CHANNEL || payload.channel === REMOTE_RESOURCE_GET_CHANNEL;
    pruneStalledPeers();
    const invokeOnTarget = async (callOptions: Parameters<DeviceLinkClient['invoke']>[3], budgetMs = timeoutMs) => {
      const targetWasReady = target.isLinkReady(dst);
      const targetGeneration = targetWasReady && session ? target.getPeerLinkGeneration(dst) : 0;
      const invokeStartedAt = performance.now();
      try {
        const result = await target.invoke(dst, payload, budgetMs, callOptions);
        const activeStalled = targetReturnStalled.get(dst);
        if (activeStalled && invokeStartedAt >= activeStalled.since) {
          targetReturnStalled.delete(dst);
        }
        return result;
      } catch (error) {
        if (error instanceof DeviceLinkError && error.code === 'INVOKE_TIMEOUT'
          && targetWasReady && session && links.sessionStreamId(dst) === session
          && target.getPeerLinkGeneration(dst) === targetGeneration) {
          const existing = targetReturnStalled.get(dst);
          if (!existing || existing.generation !== targetGeneration || existing.session !== session) {
            targetReturnStalled.set(dst, { generation: targetGeneration, session, since: performance.now() });
          }
        }
        throw error;
      } finally {
        tryRetireSupersededTarget(dst);
      }
    };
    const historyId = routeOptions?.isFocusedHistory && !options?.cancelWait && isLatestHistoryRead(payload)
      && !options?.background && !options?.preSendAsync && !isScopedPeer(dst)
      && typeof payload.args?.[0] === 'string' ? payload.args[0] : undefined;
    const focus = historyId && routeOptions?.historyFocusToken?.();
    const focusedHistory = () => !!historyId && focus === routeOptions?.historyFocusToken?.() && focusedHistoryAllowed(dst, historyId);
    const free = () => !focus || (!supplemented.has(focus) && !sessionReads.has(focus));
    if (focusedHistory() && free()) {
      const claim = () => {
        if (!focus) return true;
        if (supplemented.has(focus)) return false;
        supplemented.add(focus);
        return true;
      };
      const params = { dst, payload, options, timeoutMs, links, original: invokeOnTarget, silent: silentHistoryStreams,
        checkAfterMs: () => ackWindow(dst), claim, current: focusedHistory,
        releaseUnsent: () => { if (focus) supplemented.delete(focus); } };
      const sessionFirst = async (stream: string, budgetMs: number | undefined) => {
        if (focus) sessionReads.add(focus);
        try {
          return await readWithLinkRecovery({
            ...params, stream, target, timeoutMs: budgetMs, recover: routeOptions?.recoverHistoryLink,
          });
        } finally { if (focus) sessionReads.delete(focus); }
      };
      const recovering = target.needsLinkRecovery(dst) || !target.isLinkReady(dst);
      if (session && silentHistoryStreams.get(dst) !== session
        && (recovering || targetReturnStalled.has(dst) || historyAckStalled(dst))) {
        return sessionFirst(session, timeoutMs);
      }
      if (target.isLinkReady(dst)) {
        const originalGeneration = target.getPeerLinkGeneration(dst);
        return readWithSessionRecovery({ ...params, free, sessionFirst,
          originalLink: () => target.getPeerLinkGeneration(dst) === originalGeneration,
          connectionEpoch: () => target.getConnectionEpoch?.(),
          ackStalled: single => historyAckStalled(dst, single),
        });
      }
    }
    if (!session || (!pinned && (!eligible || !target.isLinkReady(dst)))) return invokeOnTarget(options);
    const control = useSession ? links : target;
    const generation = control.getPeerLinkGeneration(dst);
    const current = () => links.sessionStreamId(dst) === session && !control.isOutboundExplicitlyClosed(dst)
      && control.getPeerLinkGeneration(dst) === generation;
    const deadline = timeoutMs === undefined ? Infinity : performance.now() + timeoutMs;
    const guarded = { ...options, beforeDispatch: () => {
      options?.beforeDispatch?.();
      if (!current()) throw new DeviceLinkError('LINK_NOT_OPEN', 'route changed before session dispatch');
      if (performance.now() >= deadline) throw new DeviceLinkError('BACKPRESSURE', 'invoke expired before session dispatch');
    } };
    const invokeOnSession = async (budgetMs: number | undefined) => {
      const result = await invokeThroughSession(dst, payload, budgetMs, guarded);
      if (desktop?.op === 'start' && result.ok) {
        const granted = (result.result as { lease?: unknown } | null)?.lease;
        if (typeof granted === 'string' && granted) desktopLeases.set(dst, { session, lease: granted });
      }
      return result;
    };
    if (pinned) {
      const result = await invokeThroughSession(dst, payload, timeoutMs, guarded);
      if (desktop?.op === 'stop' && result.ok && desktopLeases.get(dst) === bound) desktopLeases.delete(dst);
      return result;
    }
    const stalled = targetReturnStalled.get(dst);
    if (read && stalled && stalled.generation === generation && stalled.session === session) {
      log?.debug(`agent-net routing read past stalled return path to session peer=${dst.slice(0, 8)} channel=${payload.channel}`);
      return invokeOnSession(timeoutMs);
    }
    try {
      return await invokeOnTarget({ ...options, canRerouteBeforeWrite: current });
    } catch (error) {
      if (error instanceof DeviceLinkUnsentInvokeError && current() && performance.now() < deadline) {
        log?.debug(`agent-net routing unsent invoke to session peer=${dst.slice(0, 8)} channel=${payload.channel}`);
        const remaining = timeoutMs === undefined ? undefined : Math.ceil(deadline - performance.now());
        return invokeOnSession(remaining);
      }
      throw error;
    }
    });
  };
  const perPeer: Routed = {
    openLink: (dst, payload, timeoutMs, options) => openings.run(dst, async (assertCurrent) => {
      const preSend = () => { assertCurrent(); options?.preSend?.(); };
      preSend();
      if (!links.ownsOutbound(dst) && !links.available(dst) && target.getReliableSendQueueDepth(dst) === 0
        && (deviceLinkIdle(target, dst) || canHandoffOpenLink(dst))) {
        const wait = links.sessionWait(dst);
        if (wait) {
          const startedAt = performance.now();
          await wait;
          log?.debug(`agent-net session route waited peer=${dst.slice(0, 24)} ms=${Math.round(performance.now() - startedAt)} session=${outboundBySession(dst)}`);
        }
      }
      preSend();
      options?.beforeDispatch?.();
      const useSession = outboundBySession(dst);
      pruneStalledPeers();
      if (useSession || links.involves(dst)) log?.debug(`agent-net session route openLink peer=${dst.slice(0, 24)} session=${useSession} owned=${links.ownsOutbound(dst)}`
        + ` available=${links.available(dst)} deviceLinkReady=${target.isLinkReady(dst)} deviceLinkRecovery=${target.needsLinkRecovery(dst)}`
        + ` deviceLinkQueue=${target.getReliableSendQueueDepth(dst)}`);
      const handoff = !useSession && links.available(dst)
        && (target.needsLinkRecovery(dst) || target.isLinkReady(dst))
        && canHandoffOpenLink(dst);
      const openOnSession = async (switching: boolean, remainingMs?: number) => {
        if (switching) log?.debug(`agent-net control recovery switching to session peer=${dst.slice(0, 8)}`);
        targetReturnStalled.delete(dst);
        const moveReads = switching ? catalogHandoff(dst) : undefined;
        const accepted = await links.openLink(dst, payload, remainingMs, { ...options, preSend });
        assertCurrent();
        if (links.ownsOutbound(dst)) targetOutboundPeers.delete(dst);
        if (switching && links.ownsOutbound(dst)) {
          if (isScopedPeer(dst) && (target.isLinkReady(dst) || target.needsLinkRecovery(dst))) {
            pendingRetire.add(dst);
            tryRetireSupersededTarget(dst);
          }
          if (moveReads && links.isLinkReady(dst)) {
            const stream = links.sessionStreamId(dst);
            const generation = links.getPeerLinkGeneration(dst);
            moveReads((request, budget, check) => links.invoke(dst, request, budget, {
              background: true,
              preSend: () => {
                if (!links.isLinkReady(dst) || links.sessionStreamId(dst) !== stream || links.getPeerLinkGeneration(dst) !== generation
                  || routeOptions?.isHandoffBlocked?.(dst) || routeOptions?.canRecoverPendingOpen?.(dst) === false) {
                  throw new DeviceLinkError('LINK_NOT_OPEN', 'session changed before catalog handoff');
                }
                check();
              },
            }));
          }
          routeOptions?.onSessionHandoff?.(dst);
        }
        return accepted;
      };
      if (useSession || handoff) return openOnSession(handoff, timeoutMs);
      const outbound = targetOutboundPeers.get(dst) ?? { pending: 0, accepted: false };
      targetOutboundPeers.set(dst, outbound);
      outbound.pending++;
      try {
        links.noteDeviceLinkLink(dst, 'outbound');
        const watch = !isScopedPeer(dst) && target.needsLinkRecovery(dst) && !target.isLinkReady(dst)
          && target.connectionFor(dst) === target && !options?.preSendAsync;
        const accepted = await target.openLink(dst, payload, timeoutMs, watch ? {
          ...options,
          watchRecovery: resume => {
            const deadline = performance.now() + (timeoutMs ?? Infinity);
            let timer: ReturnType<typeof setTimeout> | undefined;
            let waited = false;
            const check = (peer: string) => {
              if (peer !== dst || timer !== undefined || targetOutboundPeers.get(dst) !== outbound || !links.available(dst)
                || links.ownsOutbound(dst) || target.connectionFor(dst) !== target || target.isLinkReady(dst)
                || target.isOutboundExplicitlyClosed(dst) || !canHandoffOpenLink(dst)
                || routeOptions?.canRecoverPendingOpen?.(dst) === false) return;
              if (!waited && routeOptions?.canRecoverPendingOpen) {
                const rtt = links.peerRttMs?.(dst) ?? 0;
                const grace = Math.min(Math.max(MOBILE_OPEN_ACCEPT_MIN_MS, 4 * rtt),
                  MOBILE_OPEN_ACCEPT_MAX_MS, Math.floor((deadline - performance.now()) / 4));
                if (grace > 0) {
                  waited = true;
                  timer = setTimeout(() => { timer = undefined; check(dst); }, grace);
                  return;
                }
              }
              resume(remainingMs => openOnSession(true, remainingMs));
            };
            const off = both(() => links.onPeerSendProgress(check), () => target.onPeerSendProgress(check));
            const offForeground = routeOptions?.onForeground?.(() => check(dst));
            return () => { clearTimeout(timer); off(); offForeground?.(); };
          },
        } : options);
        outbound.accepted = target.isLinkReady(dst) || target.needsLinkRecovery(dst);
        return accepted;
      } finally {
        outbound.pending--;
        if (!outbound.pending && !outbound.accepted && targetOutboundPeers.get(dst) === outbound) {
          targetOutboundPeers.delete(dst);
        }
      }
    }),
    closeLink: (dst: string, reason: LinkClosePayload['reason'], direction: 'outbound' | 'inbound' = 'outbound', requestId?: string, options?: CloseLinkOptions) => {
      if (direction !== 'inbound') {
        if (!options?.keepUnsentOpenings) {
          openings.cancel(dst, reason);
          target.cancelOpenings?.(dst, reason);
        }
        targetOutboundPeers.delete(dst);
        targetReturnStalled.delete(dst);
        silentHistoryStreams.delete(dst);
        pendingRetire.delete(dst);
      }
      const session = direction === 'inbound' ? links.ownsInbound(dst) : links.ownsOutbound(dst) || links.needsLinkRecovery(dst);
      if (session) {
        links.closeLink(dst, reason, direction);
        if (direction !== 'inbound' && (target.isLinkReady(dst) || target.needsLinkRecovery(dst)
          || (reason === 'user' && !options?.keepUnsentOpenings && target.hasOutboundControl?.(dst)))) {
          target.closeLink(dst, reason, direction, requestId, options);
        } else if (direction === 'inbound' && reason !== 'transport-timeout') {
          target.retireInboundPendingFrames?.(dst);
        }
      } else target.closeLink(dst, reason, direction, requestId, options);
    },
    invoke,
    canCancelInvokeBeforeWrite,
    isLinkReady: (dst) => (links.ownsOutbound(dst) ? links.isLinkReady(dst) : target.isLinkReady(dst)),
    hasActiveOutboundLink: (dst) => links.ownsOutbound(dst) || links.needsLinkRecovery(dst) || links.hasPendingRequestsTo(dst)
      || (target.hasActiveOutboundLink?.(dst) ?? false),
    needsLinkRecovery: (dst) => links.knowsOutbound(dst) ? links.needsLinkRecovery(dst)
      : target.needsLinkRecovery(dst) || needsLegacyHandoff(dst),
    hasPendingRequestsTo: (dst) => links.hasPendingRequestsTo(dst) || target.hasPendingRequestsTo(dst),
    isOutboundExplicitlyClosed: (dst) => (links.knowsOutbound(dst) ? links.isOutboundExplicitlyClosed(dst) : target.isOutboundExplicitlyClosed(dst)),
    getPeerLinkGeneration: (dst) => (links.ownsGeneration(dst) ? links.getPeerLinkGeneration(dst) : target.getPeerLinkGeneration(dst)),
    getInboundSessionToken: (dst) => links.getInboundSessionToken(dst) ?? target.getInboundSessionToken?.(dst),
    hasDetachedInboundSession: (dst, token) => !links.ownsInbound(dst) && target.hasDetachedInboundSession(dst, token),
    hasBackgroundTransferPressure: (dst) => links.ownsInbound(dst) ||
      (target.hasBackgroundTransferPressure?.(dst) ?? true),
    hasPendingInvokeResult: (dst, id) => !links.ownsInbound(dst) && (target.hasPendingInvokeResult?.(dst, id) ?? false),
    hasPeerViewPackageSupport: (dst) => !links.ownsOutbound(dst) && target.hasPeerViewPackageSupport(dst),
    getReliableSendQueueDepth: (dst) => (links.ownsInbound(dst) ? links.getReliableSendQueueDepth(dst) : target.getReliableSendQueueDepth(dst)),
    hasReliableSendProgress: (dst) => (links.ownsInbound(dst)
      ? links.hasReliableSendProgress(dst)
      : (target.hasReliableSendProgress?.(dst) ?? true)),
    canSendPush: (dst, hasStagedPush) => (
      links.ownsInbound(dst)
        ? links.canSendPush(dst)
        : links.hasInboundReplaceGrace(dst)
          ? false
          : target.canSendPush(dst, hasStagedPush)
    ),
    sendLinkAccept: (dst, requestId, payload) => {
      if (links.ownsLinkOpen(dst, requestId)) {
        const capabilities = payload.capabilities?.filter((capability) => capability !== 'view-package-v1');
        const accepted = links.sendLinkAccept(dst, requestId, capabilities ? { ...payload, capabilities } : payload);
        if (!targetOutboundPeers.has(dst)) target.retireSupersededInboundPeer?.(dst);
        return accepted;
      }
      const accepted = target.sendLinkAccept(dst, requestId, payload);
      links.noteDeviceLinkLink(dst, 'inbound');
      return accepted;
    },
    sendInvokeResult: (dst, requestId, payload, sendGuard, allowClosedLegacyResponse) => {
      if (links.ownsRequest(dst, requestId)) return links.sendInvokeResult(dst, requestId, payload, sendGuard);
      const allowClosed = allowClosedLegacyResponse === true || links.ownsInbound(dst);
      return allowClosed
        ? target.sendInvokeResult(dst, requestId, payload, sendGuard, true)
        : target.sendInvokeResult(dst, requestId, payload, sendGuard);
    },
    sendPush: (dst, channel, payload, ownerStamp, sendGuard, allowClosedLegacyResponse) => {
      if (
        channel !== DL_REMOTE_TERMINAL_EVENT_CHANNEL
        && (links.ownsInbound(dst) || (isSessionUnlinkedPushChannel(channel) && links.available(dst)))
      ) {
        return links.sendPush(dst, channel, payload, ownerStamp, sendGuard);
      }
      const allowClosed =
        allowClosedLegacyResponse === true
        || (channel === DL_REMOTE_TERMINAL_EVENT_CHANNEL && links.ownsInbound(dst));
      return allowClosed
        ? target.sendPush(dst, channel, payload, ownerStamp, sendGuard, true)
        : target.sendPush(dst, channel, payload, ownerStamp, sendGuard);
    },
  };
  const targetIsSuperseded = (dst: string): boolean =>
    links.ownsOutbound(dst) || (links.ownsInbound(dst) && !targetOutboundPeers.has(dst));
  const hasAcceptedTargetOutbound = (dst: string): boolean => targetOutboundPeers.get(dst)?.accepted === true;
  const shouldSuppressTargetLinkClose = (env: Envelope): boolean => {
    if (env.kind !== 'link-close' || !env.src) return false;
    const previous = targetCloseDecisions.get(env);
    if (previous !== undefined) return previous;
    const reason = (env.payload as LinkClosePayload | undefined)?.reason;
    const suppress = (isScopedPeer(env.src) && links.ownsInbound(env.src))
      || (reason === 'transport-timeout' && targetIsSuperseded(env.src))
      || (reason === 'user' && links.ownsInbound(env.src) && targetIsSuperseded(env.src));
    targetCloseDecisions.set(env, suppress);
    return suppress;
  };
  const merged: Pick<PeerLinks, PeerLinkMergedMethod> = {
    onFrame: (cb: (env: Envelope) => unknown) => both(
      () => target.onFrame((env) => {
        const suppress = shouldSuppressTargetLinkClose(env);
        if (env.kind === 'link-close' && env.src
          && (env.payload as LinkClosePayload | undefined)?.reason !== 'transport-timeout') {
          targetOutboundPeers.delete(env.src);
        }
        if (suppress) return;
        return cb(env);
      }),
      () => links.onFrame((env) => {
        if (env.kind !== 'invoke' || !env.payload) return cb(env);
        const request = sessionInvokePayload(env.payload as InvokePayload);
        return cb(request && request !== env.payload ? { ...env, payload: request } : env);
      }),
    ),
    onPeerRouteStateChanged: (cb: (change: DeviceLinkPeerRouteStateChanged) => void) =>
      both(
        () => target.onPeerRouteStateChanged((change) => {
          if (targetIsSuperseded(change.deviceId)) return;
          cb(change);
        }),
        () => links.onPeerRouteStateChanged((change) => {
          if (change.state === 'offline' && !links.ownsOutbound(change.deviceId)
            && hasAcceptedTargetOutbound(change.deviceId)) return;
          cb(change);
        }),
      ),
    onPeerStreamAccepted: (cb: (peer: string, streamId: string) => void) =>
      both(() => target.onPeerStreamAccepted(cb), () => links.onPeerStreamAccepted(cb)),
    onInboundPeerReleased: (cb: (peer: string) => void) => both(() => target.onInboundPeerReleased(cb), () => links.onInboundPeerReleased(cb)),
    onPeerSendProgress: (cb: (peer: string) => void) =>
      both(() => target.onPeerSendProgress?.(cb) ?? (() => {}), () => links.onPeerSendProgress(cb)),
    noteRemoteControlDisabled: (deviceId) => {
      targetOutboundPeers.delete(deviceId);
      targetReturnStalled.delete(deviceId);
      silentHistoryStreams.delete(deviceId);
      links.noteRemoteControlDisabled(deviceId);
      target.noteRemoteControlDisabled(deviceId);
    },
    noteRemoteControlEnabled: (deviceId) => { links.noteRemoteControlEnabled(deviceId); target.noteRemoteControlEnabled(deviceId); },
    getPeerLinkSnapshots: () => {
      const sessions = links.getPeerLinkSnapshots();
      const seen = new Set(sessions.map((snapshot) => snapshot.deviceId));
      return [...sessions, ...target.getPeerLinkSnapshots().filter((snapshot) => !seen.has(snapshot.deviceId))];
    },
    start: () => { links.start(); return target.start(); },
    stop: (options) => { desktopLeases.clear(); targetOutboundPeers.clear(); targetReturnStalled.clear(); silentHistoryStreams.clear(); links.stop(options); return target.stop(options); },
  };
  const peerLinkCounters = (dst: string) => {
    const connection = target.connectionFor(dst);
    return {
      connection,
      connectionEpoch: connection.getConnectionEpoch(),
      deviceLinkGeneration: connection.getPeerLinkGeneration(dst),
      sessionGeneration: links.getPeerLinkGeneration(dst),
    };
  };
  const own = (connection: DeviceLinkClient): PeerLinks => ((connection as unknown) === target ? router : connection);
  const router: PeerLinks = {
    ...delegate(target, OWNED_BY_CONNECTION),
    hasOfflineDirectPath: (dst) => target.connectionFor(dst).hasOfflineDirectPath(dst),
    onPeerTransportReset: (cb: (change: DeviceLinkPeerTransportReset) => void) =>
      target.onPeerTransportReset((change) => {
        if (targetIsSuperseded(change.deviceId)) return;
        cb(change);
      }),
    ...perPeer,
    ...merged,
    canReadFocusedHistory,
    connectionFor: (dst) => {
      const connection = target.connectionFor(dst);
      if ((connection as unknown) === target) return router;
      if (!links.knows(dst) && !links.ownsGeneration(dst)) return connection;
      return isScopedPeer(dst) ? scopedView(connection) : router;
    },
    crossAccountConnection: () => own(target.crossAccountConnection()),
    getPeerLinkCounters: peerLinkCounters,
  };
  const views = new WeakMap<DeviceLinkClient, PeerLinks>();
  const scopedView = (connection: DeviceLinkClient): PeerLinks => {
    let view = views.get(connection);
    if (!view) {
      view = {
        ...delegate(connection, OWNED_BY_CONNECTION),
        onPeerTransportReset: (cb: (change: DeviceLinkPeerTransportReset) => void) =>
          connection.onPeerTransportReset((change) => {
            if (targetIsSuperseded(change.deviceId)) return;
            cb(change);
          }),
        onFrame: (cb) => connection.onFrame((env) => {
          if (shouldSuppressTargetLinkClose(env)) return;
          return cb(env);
        }),
        onPeerRouteStateChanged: (cb) => connection.onPeerRouteStateChanged((change) => {
          if (targetIsSuperseded(change.deviceId)) return;
          cb(change);
        }),
        onPeerStreamAccepted: (cb) => connection.onPeerStreamAccepted(cb),
        onInboundPeerReleased: (cb) => connection.onInboundPeerReleased(cb),
        onPeerSendProgress: (cb) => connection.onPeerSendProgress?.(cb) ?? (() => {}),
        noteRemoteControlDisabled: (deviceId) => connection.noteRemoteControlDisabled(deviceId),
        noteRemoteControlEnabled: (deviceId) => connection.noteRemoteControlEnabled(deviceId),
        getPeerLinkSnapshots: () => connection.getPeerLinkSnapshots(),
        start: () => connection.start(),
        stop: (options) => connection.stop(options),
        ...perPeer,
        connectionFor: (dst) => connection.connectionFor(dst),
        crossAccountConnection: () => connection.crossAccountConnection(),
        getPeerLinkCounters: peerLinkCounters,
      };
      views.set(connection, view);
    }
    return view;
  };
  return router;
}
