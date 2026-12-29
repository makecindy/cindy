import { sealCatalogReply } from './receivedCatalogDeliveryCore.js';
import { addAbortListener } from 'node:events';
import {
  PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
  isScopedPeer,
  providerShareHostPeer,
  type InvokeResultPayload,
  type ProviderShareReceived,
} from '@cindy/device-link';
import {
  DeviceLinkRevocationError,
  shareHostRevocationTarget,
  type DeviceLinkReadTarget,
  type DeviceLinkRevocationCapture,
} from '@cindy/maker-shared/device-link-revocation';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import type { CatalogInvoke } from '../../../desktop/src/main/device-link/providerShareCommandsCore.js';
import {
  parseProviderShareAgentDeviceId,
  type PeerCatalog,
} from '../../../desktop/src/main/device-link/providerShareGuestCore.js';
import type { RemoteControlAccessScope } from '../../../desktop/src/main/device-link/remoteControlAccessCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createIpcError, isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { PROVIDER_SHARE_INSIGHTS_CHANNEL } from '../../../desktop/src/shared/providerShareInsights.js';
import type { GuardedDeviceRead } from './guarded-read.js';

export const RECEIVED_CATALOG_SHARE_CHANNEL = 'maker:provider:list';
export const DEFAULT_RECEIVED_CATALOG_TIMEOUT_MS = 15_000;

const MAX_CAPABILITY_ITEMS = 64;
const MAX_CAPABILITY_LENGTH = 128;
const MAX_HOST_DEVICE_ID_LENGTH = 256;

export interface ReceivedCatalogConnectionIdentity {
  readonly connection: object;
  readonly connectionEpoch: number;
  readonly peerLinkGeneration: number;
  readonly inboundLinkEpoch?: string | number;
  readonly closeEpoch: number;
}

export type ReceivedCatalogInboundCallback = (
  args: unknown[],
  assertAuthorized: () => void,
  signal: AbortSignal,
) => Promise<unknown>;

export type TimeoutScheduler = (callback: () => void, ms: number) => () => void;

export interface ReceivedCatalogInboundPorts {
  readonly invoke: ReceivedCatalogInboundCallback;
  scrubPending?(): void;
  remoteResourceContext(): { readonly controllerDeviceId: string };
  captureResourceAccess(peer: string): () => void;
  isOffline(peer: string): boolean;
  connectionIdentity(peer: string): ReceivedCatalogConnectionIdentity;
  readRegionScope(): string;
  onAccessChanged(listener: (scope: RemoteControlAccessScope) => void): () => void;
  onInboundPeerReleased(listener: (peer: string) => void): () => void;
  onLinkClosed(listener: (peer: string) => void): () => void;
  onPeerRouteOffline(listener: (peer: string) => void): () => void;
  onStatusNotOnline(listener: () => void): () => void;
  registerStop(abort: () => void): () => void;
  readonly timeoutMs?: number;
  readonly scheduleTimeout?: TimeoutScheduler;
}

export interface ReceivedCatalogOutboundOptions {
  readonly signal?: AbortSignal;
  readonly assertAuthorized?: () => void;
  readonly accessEpoch?: (shareId: string) => number;
  readonly registerDelivery?: (check: () => void) => void;
  readonly receivedShareHost?: (shareId: string) => string | null;
  readonly timeoutMs?: number;
}

export interface ShareRevocationCapture {
  readonly stamp: string;
  assertCurrent(): void;
}

export interface HostShareRevocationPorts {
  readonly committedSettings: {
    capture(target: DeviceLinkReadTarget): DeviceLinkRevocationCapture;
    assertCurrent(capture: DeviceLinkRevocationCapture): void;
  } | null;
  readDisabledControlDeviceIds(): readonly string[];
  remoteControlAccessGeneration(): number;
  deviceAccessGeneration(deviceId: string): number;
  readCloseEpoch(wirePeer: string): number;
}

export function captureHostShareRevocation(
  ports: HostShareRevocationPorts,
  shareId: string,
  hostDeviceId: string,
  wirePeer: string,
): ShareRevocationCapture {
  if (ports.committedSettings) {
    const target = shareHostRevocationTarget({ shareId, hostDeviceId });
    const captured = ports.committedSettings.capture(target);
    if (captured.state !== 'current') throw new DeviceLinkRevocationError(captured);
    return {
      stamp: captured.stamp,
      assertCurrent: () => ports.committedSettings!.assertCurrent(captured),
    };
  }
  const shareSettingId = `share:${shareId}`;
  const assertTargetEnabled = () => {
    const disabled = ports.readDisabledControlDeviceIds();
    if (disabled.includes(hostDeviceId) || disabled.includes(shareSettingId)) {
      throwIpcError('PERMISSION_DENIED', 'Shared provider peer is disabled');
    }
  };
  assertTargetEnabled();
  const controlGeneration = ports.remoteControlAccessGeneration();
  const hostAccessGen = ports.deviceAccessGeneration(hostDeviceId);
  const shareAccessGen = ports.deviceAccessGeneration(shareSettingId);
  const closeEpoch = ports.readCloseEpoch(wirePeer);
  return {
    stamp: JSON.stringify(['host', controlGeneration, hostAccessGen, shareAccessGen, closeEpoch]),
    assertCurrent() {
      assertTargetEnabled();
      if (
        ports.remoteControlAccessGeneration() !== controlGeneration
        || ports.deviceAccessGeneration(hostDeviceId) !== hostAccessGen
        || ports.deviceAccessGeneration(shareSettingId) !== shareAccessGen
        || ports.readCloseEpoch(wirePeer) !== closeEpoch
      ) {
        throwIpcError('PERMISSION_DENIED', 'Shared provider peer authorization changed');
      }
    },
  };
}

export interface ReceivedCatalogOutboundPorts {
  current(): boolean;
  canRegister(): boolean;
  ownerScopeKey(): string;
  ownerLifetime(): number;
  authRealm(): 'cn' | 'global' | undefined;
  readRegionScope(): string;
  profileHoldGeneration(): number | undefined;
  receivedShareHost(shareId: string): string | null;
  isLinkReady(wirePeer: string): boolean;
  isOutboundExplicitlyClosed(wirePeer: string): boolean;
  connectionIdentity(wirePeer: string): ReceivedCatalogConnectionIdentity;
  readCloseEpoch(wirePeer: string): number;
  captureShareRevocation(shareId: string, hostDeviceId: string, wirePeer: string): ShareRevocationCapture;
  invokeGuardedDeviceRead(read: GuardedDeviceRead, requireLink?: () => void): Promise<InvokeResultPayload>;
  onAccessChanged(listener: (scope: RemoteControlAccessScope) => void): () => void;
  onSharePeerClosed(listener: (wirePeer: string) => void): () => void;
  registerStop(abort: () => void): () => void;
  readonly scheduleTimeout?: TimeoutScheduler;
}

export interface ReceivedPeerCatalogAdapterPorts {
  current(): boolean;
  canRegister(): boolean;
  ownerScopeKey(): string;
  ownerLifetime(): number;
  authRealm(): 'cn' | 'global' | undefined;
  readRegionScope(): string;
  profileHoldGeneration(): number | undefined;
  registerStop(abort: () => void): () => void;
  readonly signal?: AbortSignal;
  readonly assertAuthorized?: () => void;
  readonly timeoutMs?: number;
  readonly scheduleTimeout?: TimeoutScheduler;
}

function defaultScheduleTimeout(callback: () => void, ms: number): () => void {
  const timer = setTimeout(callback, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
}

function sameConnectionIdentity(
  pinned: ReceivedCatalogConnectionIdentity,
  live: ReceivedCatalogConnectionIdentity,
): boolean {
  return pinned.connection === live.connection
    && pinned.connectionEpoch === live.connectionEpoch
    && pinned.peerLinkGeneration === live.peerLinkGeneration
    && pinned.inboundLinkEpoch === live.inboundLinkEpoch
    && pinned.closeEpoch === live.closeEpoch;
}

function toAbortError(reason: unknown, fallbackMessage: string): Error {
  if (isIpcError(reason)) return reason;
  if (reason instanceof Error) return reason;
  return createIpcError('PERMISSION_DENIED', fallbackMessage);
}

function validHostDeviceId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_HOST_DEVICE_ID_LENGTH
    && value.trim() === value
    && !isScopedPeer(value);
}

export function parseReceivedCatalogReadArgs(args: unknown): unknown[] {
  if (!Array.isArray(args) || args.length > 1) {
    throwIpcError('INVALID_PARAMS', 'Invalid received share catalog query arguments');
  }
  if (args.length === 0) return [];
  const raw = args[0];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throwIpcError('INVALID_PARAMS', 'Invalid received share catalog query options');
  }
  const record = raw as Record<string, unknown>;
  const cleaned: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    if (key === 'includeCatalog') {
      if (typeof record.includeCatalog !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'Invalid includeCatalog option');
      }
      cleaned.includeCatalog = record.includeCatalog;
      continue;
    }
    if (key === 'capabilities') {
      const caps = record.capabilities;
      if (
        !Array.isArray(caps)
        || caps.length > MAX_CAPABILITY_ITEMS
        || !caps.every(item => typeof item === 'string' && item.length > 0 && item.length <= MAX_CAPABILITY_LENGTH)
      ) {
        throwIpcError('INVALID_PARAMS', 'Invalid capabilities option');
      }
      cleaned.capabilities = [...caps];
      continue;
    }
    throwIpcError('INVALID_PARAMS', `Unsupported catalog query option: ${key}`);
  }
  return [cleaned];
}

export function isValidReceivedCatalogReply(result: InvokeResultPayload): boolean {
  if (!result || typeof result !== 'object') return false;
  if (!result.ok) {
    return typeof result.error?.code === 'string' && typeof result.error.message === 'string';
  }
  const value = result.result as { providers?: unknown } | null;
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.providers));
}

function parseReceivedInsightsReadArgs(args: unknown): unknown[] {
  const request = Array.isArray(args) && args.length === 1 ? args[0] as { version?: unknown; includeUsage?: unknown } | null : null;
  if (!request || typeof request !== 'object' || Object.keys(request).length !== 2
    || request.version !== 1 || typeof request.includeUsage !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'Invalid received share insights query');
  }
  return [{ version: 1, includeUsage: request.includeUsage }];
}

export type ReceivedShareReadKind = 'catalog' | 'insights';

const RECEIVED_SHARE_READS: Readonly<Record<ReceivedShareReadKind, {
  readonly channel: string;
  parseArgs(args: unknown): unknown[];
  validReply(result: InvokeResultPayload): boolean;
}>> = {
  catalog: { channel: RECEIVED_CATALOG_SHARE_CHANNEL, parseArgs: parseReceivedCatalogReadArgs, validReply: isValidReceivedCatalogReply },
  insights: {
    channel: PROVIDER_SHARE_INSIGHTS_CHANNEL,
    parseArgs: parseReceivedInsightsReadArgs,
    validReply: result => result?.ok === true || isValidReceivedCatalogReply(result),
  },
};

function raceWithSignal<T>(work: Promise<T>, signal: AbortSignal, fallbackMessage: string): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => undefined);
    return Promise.reject(toAbortError(signal.reason, fallbackMessage));
  }
  const aborted = Promise.withResolvers<never>();
  const subscription = addAbortListener(signal, () => {
    aborted.reject(toAbortError(signal.reason, fallbackMessage));
  });
  void work.catch(() => undefined);
  return Promise.race([work, aborted.promise]).finally(() => {
    subscription[Symbol.dispose]();
  });
}

export function createReceivedCatalogInboundHandler(
  ports: ReceivedCatalogInboundPorts,
): (args: unknown[]) => Promise<unknown> {
  const schedule = ports.scheduleTimeout ?? defaultScheduleTimeout;
  return async (args: unknown[]): Promise<unknown> => {
    if (!Array.isArray(args)) {
      throwIpcError('INVALID_PARAMS', 'Received catalog arguments must be an array');
    }
    const source = getDeviceLinkInvokeContext();
    if (
      !source
      || source.channel !== PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL
      || source.sharedTask
      || !source.controllerDeviceId
      || isScopedPeer(source.controllerDeviceId)
    ) {
      throwIpcError('PERMISSION_DENIED', 'An authorized same-account controller is required');
    }
    const context = ports.remoteResourceContext();
    const controllerDeviceId = context.controllerDeviceId;
    if (!controllerDeviceId || controllerDeviceId !== source.controllerDeviceId || isScopedPeer(controllerDeviceId)) {
      throwIpcError('PERMISSION_DENIED', 'An authorized same-account controller is required');
    }
    if (ports.isOffline(controllerDeviceId)) {
      throwIpcError('PERMISSION_DENIED', 'Controller link is offline');
    }
    const baseAccess = ports.captureResourceAccess(controllerDeviceId);
    const initialConnection = ports.connectionIdentity(controllerDeviceId);
    const initialRegionScope = ports.readRegionScope();
    const abort = new AbortController();
    const invalidate = (reason: Error) => {
      if (!abort.signal.aborted) abort.abort(reason);
    };

    const assertAuthorized = (): void => {
      if (abort.signal.aborted) {
        throw toAbortError(abort.signal.reason, 'Received catalog authorization expired');
      }
      try {
        baseAccess();
      } catch (error) {
        invalidate(toAbortError(error, 'Remote control authorization changed'));
        throw error;
      }
      if (ports.readRegionScope() !== initialRegionScope) {
        const error = createIpcError('PERMISSION_DENIED', 'Received catalog region changed');
        invalidate(error);
        throw error;
      }
      if (
        ports.isOffline(controllerDeviceId)
        || !sameConnectionIdentity(initialConnection, ports.connectionIdentity(controllerDeviceId))
      ) {
        const error = createIpcError('PERMISSION_DENIED', 'Received catalog controller link changed');
        invalidate(error);
        throw error;
      }
    };

    assertAuthorized();

    const cleanups: Array<() => void> = [];
    cleanups.push(ports.onAccessChanged(scope => {
      if (scope === 'all' || scope.deviceId === controllerDeviceId) {
        invalidate(createIpcError('PERMISSION_DENIED', 'Remote control authorization revoked'));
      }
    }));
    cleanups.push(ports.onInboundPeerReleased(peer => {
      if (peer === controllerDeviceId) {
        invalidate(createIpcError('PERMISSION_DENIED', 'Controller link released'));
      }
    }));
    cleanups.push(ports.onLinkClosed(peer => {
      if (peer === controllerDeviceId) {
        invalidate(createIpcError('PERMISSION_DENIED', 'Controller link closed'));
      }
    }));
    cleanups.push(ports.onPeerRouteOffline(peer => {
      if (peer === controllerDeviceId) {
        invalidate(createIpcError('PERMISSION_DENIED', 'Controller route offline'));
      }
    }));
    cleanups.push(ports.onStatusNotOnline(() => {
      try {
        assertAuthorized();
      } catch (error) {
        invalidate(toAbortError(error, 'Host link went offline'));
      }
    }));
    cleanups.push(ports.registerStop(() => {
      invalidate(createIpcError('PERMISSION_DENIED', 'Host device link stopped'));
    }));
    const timeoutMs = ports.timeoutMs ?? DEFAULT_RECEIVED_CATALOG_TIMEOUT_MS;
    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      cleanups.push(schedule(() => {
        invalidate(createIpcError('CONNECTION_TIMEOUT', 'Received catalog query timed out'));
      }, timeoutMs));
    }

    const forwardedArgs = [...args];
    try {
      assertAuthorized();
      const result = await raceWithSignal(
        Promise.resolve().then(() => ports.invoke(forwardedArgs, assertAuthorized, abort.signal)),
        abort.signal,
        'Received catalog authorization expired',
      );
      assertAuthorized();
      sealCatalogReply(result, controllerDeviceId, abort, assertAuthorized, ports.scrubPending);
      return result;
    } catch (error) {
      if (abort.signal.aborted) {
        throw toAbortError(abort.signal.reason, 'Received catalog authorization expired');
      }
      abort.abort();
      throw error;
    } finally {
      for (const cleanup of cleanups) {
        try { cleanup(); } catch { }
      }
    }
  };
}

export function createReceivedCatalogOutboundInvoker(
  ports: ReceivedCatalogOutboundPorts,
  options?: ReceivedCatalogOutboundOptions,
  kind: ReceivedShareReadKind = 'catalog',
): CatalogInvoke {
  const read = RECEIVED_SHARE_READS[kind];
  const schedule = ports.scheduleTimeout ?? defaultScheduleTimeout;
  const directoryShareHost = kind === 'catalog' ? options?.receivedShareHost : undefined;
  const resolveShareHost = directoryShareHost ?? ports.receivedShareHost;
  return async (peer, channel, args, callOptions): Promise<InvokeResultPayload> => {
    if (channel !== read.channel) {
      throwIpcError('PERMISSION_DENIED', 'Only the approved received share read is permitted');
    }
    const shareId = parseProviderShareAgentDeviceId(peer);
    if (!shareId) {
      throwIpcError('PERMISSION_DENIED', 'Approved received share peer is required');
    }
    const safeArgs = read.parseArgs(args);
    if (options?.signal?.aborted) {
      throw toAbortError(options.signal.reason, 'Received catalog request aborted');
    }
    options?.assertAuthorized?.();
    callOptions?.preSend?.();
    if (!ports.current() || !ports.canRegister()) {
      throwIpcError('PRECONDITION_FAILED', 'Host device link is unavailable');
    }
    const hostDeviceId = resolveShareHost(shareId);
    if (!validHostDeviceId(hostDeviceId)) {
      throwIpcError('PERMISSION_DENIED', 'Approved received share host is required');
    }
    const wirePeer = providerShareHostPeer(shareId, hostDeviceId);
    const initialOwner = ports.ownerScopeKey();
    const initialOwnerLifetime = ports.ownerLifetime();
    const initialRegionScope = ports.readRegionScope();
    const initialHold = ports.profileHoldGeneration();
    const initialShareEpoch = options?.accessEpoch?.(shareId);
    if (options?.accessEpoch !== undefined && (typeof initialShareEpoch !== 'number' || !Number.isSafeInteger(initialShareEpoch) || initialShareEpoch <= 0)) {
      throwIpcError('PERMISSION_DENIED', 'Approved received share epoch is unavailable');
    }
    const revocation = ports.captureShareRevocation(shareId, hostDeviceId, wirePeer);
    let pinnedLink: ReceivedCatalogConnectionIdentity | null = ports.isLinkReady(wirePeer)
      ? ports.connectionIdentity(wirePeer)
      : null;

    const callAbort = new AbortController();
    const invalidate = (reason: Error) => {
      if (!callAbort.signal.aborted) callAbort.abort(reason);
    };

    const cleanups: Array<() => void> = [];
    if (options?.signal) {
      const sub = addAbortListener(options.signal, () => {
        invalidate(toAbortError(options.signal!.reason, 'Received catalog request aborted'));
      });
      cleanups.push(() => sub[Symbol.dispose]());
    }
    cleanups.push(ports.onAccessChanged(scope => {
      if (scope === 'all' || scope.deviceId === hostDeviceId || scope.deviceId === peer) {
        invalidate(createIpcError('PERMISSION_DENIED', 'Shared provider peer authorization revoked'));
      }
    }));
    cleanups.push(ports.onSharePeerClosed(closedPeer => {
      if (closedPeer === wirePeer) {
        invalidate(createIpcError('PERMISSION_DENIED', 'Shared provider peer connection closed'));
      }
    }));
    cleanups.push(ports.registerStop(() => {
      invalidate(createIpcError('PERMISSION_DENIED', 'Host device link stopped'));
    }));
    if (typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
      cleanups.push(schedule(() => {
        invalidate(createIpcError('CONNECTION_TIMEOUT', 'Shared provider catalog read timed out'));
      }, options.timeoutMs));
    }

    const assertCurrent = (): void => {
      if (callAbort.signal.aborted) {
        throw toAbortError(callAbort.signal.reason, 'Shared provider catalog read aborted');
      }
      if (options?.signal?.aborted) {
        const error = toAbortError(options.signal.reason, 'Received catalog request aborted');
        invalidate(error);
        throw error;
      }
      try {
        options?.assertAuthorized?.();
        callOptions?.preSend?.();
      } catch (error) {
        invalidate(toAbortError(error, 'Shared provider catalog pre-send check failed'));
        throw error;
      }
      if (
        !ports.current()
        || !ports.canRegister()
        || ports.ownerScopeKey() !== initialOwner
        || ports.ownerLifetime() !== initialOwnerLifetime
        || ports.readRegionScope() !== initialRegionScope
        || ports.profileHoldGeneration() !== initialHold
      ) {
        const error = createIpcError('PERMISSION_DENIED', 'Shared provider catalog scope changed');
        invalidate(error);
        throw error;
      }
      if (
        resolveShareHost(shareId) !== hostDeviceId
        || options?.accessEpoch?.(shareId) !== initialShareEpoch
      ) {
        const error = createIpcError('PERMISSION_DENIED', 'Approved received share host changed');
        invalidate(error);
        throw error;
      }
      try {
        revocation.assertCurrent();
      } catch (error) {
        invalidate(toAbortError(error, 'Shared provider peer revocation changed'));
        throw error;
      }
    };

    const requireLink = (): void => {
      assertCurrent();
      if (ports.isOutboundExplicitlyClosed(wirePeer)) {
        const error = createIpcError('PERMISSION_DENIED', 'Shared provider peer link closed');
        invalidate(error);
        throw error;
      }
      const live = ports.connectionIdentity(wirePeer);
      if (!pinnedLink) {
        pinnedLink = live;
      } else if (!sameConnectionIdentity(pinnedLink, live)) {
        const error = createIpcError('PERMISSION_DENIED', 'Shared provider peer connection changed');
        invalidate(error);
        throw error;
      }
    };

    try {
      assertCurrent();
      const result = await raceWithSignal(
        ports.invokeGuardedDeviceRead({
          peer: wirePeer,
          channel: read.channel,
          args: safeArgs,
          flightKey: JSON.stringify([directoryShareHost ? 'catalog' : 'session', shareId, hostDeviceId, initialShareEpoch ?? 0, initialRegionScope]),
          revocationStamp: revocation.stamp,
          signal: callAbort.signal,
          ...(directoryShareHost ? { shareHostLookup: directoryShareHost } : {}),
          assertCurrent,
        }, requireLink),
        callAbort.signal,
        'Shared provider catalog read aborted',
      );
      requireLink();
      options?.registerDelivery?.(() => {
        options.signal?.throwIfAborted();
        options.assertAuthorized?.();
        revocation.assertCurrent();
        if (!ports.current() || !ports.canRegister() || !pinnedLink || !ports.isLinkReady(wirePeer) ||
            !sameConnectionIdentity(pinnedLink, ports.connectionIdentity(wirePeer)) ||
            ports.readRegionScope() !== initialRegionScope || resolveShareHost(shareId) !== hostDeviceId ||
            ports.profileHoldGeneration() !== initialHold || options.accessEpoch?.(shareId) !== initialShareEpoch)
          throwIpcError('PERMISSION_DENIED', 'Received share delivery changed');
      });
      if (!read.validReply(result)) {
        throwIpcError('INTERNAL', 'Unexpected received share reply');
      }
      return result;
    } catch (error) {
      if (callAbort.signal.aborted && !isIpcError(error) && !(error instanceof Error && error.name === 'DeviceLinkRevocationError')) {
        throw toAbortError(callAbort.signal.reason, 'Shared provider catalog read aborted');
      }
      throw error;
    } finally {
      for (const cleanup of cleanups) {
        try { cleanup(); } catch { }
      }
    }
  };
}

function validPeerShareRow(row: ProviderShareReceived, expectedRegion: 'cn' | 'global'): boolean {
  if (!row || typeof row !== 'object') return false;
  if (parseProviderShareAgentDeviceId(`share:${row.shareId}`) !== row.shareId) return false;
  if (typeof row.memberId !== 'string' || !row.memberId.trim()) return false;
  if (!validHostDeviceId(row.hostDeviceId)) return false;
  if (row.owner?.region !== expectedRegion) return false;
  return true;
}

type PeerCatalogWithAccessEpoch = PeerCatalog & { readonly accessEpoch?: (shareId: string) => number };

export function adaptReceivedPeerCatalog(
  peer: PeerCatalogWithAccessEpoch | null,
  ports: ReceivedPeerCatalogAdapterPorts,
): PeerCatalogWithAccessEpoch | null {
  if (!peer || !ports.current() || !ports.canRegister() || ports.signal?.aborted) return null;
  const hostRealm = ports.authRealm();
  if (hostRealm !== 'cn' && hostRealm !== 'global') return null;
  const expectedPeerRegion = hostRealm === 'cn' ? 'global' : 'cn';
  if (peer.region !== expectedPeerRegion) return null;
  const initialOwner = ports.ownerScopeKey();
  const initialOwnerLifetime = ports.ownerLifetime();
  if (peer.ownerKey !== initialOwner || peer.ownerLifetime !== initialOwnerLifetime) return null;
  const initialRegionScope = ports.readRegionScope();
  const initialHold = ports.profileHoldGeneration();
  try {
    ports.assertAuthorized?.();
    peer.assertCurrent();
  } catch {
    return null;
  }
  const shares = Object.freeze([...peer.shares]);
  const byId = new Map<string, ProviderShareReceived>();
  for (const row of shares) {
    if (!validPeerShareRow(row, expectedPeerRegion) || byId.has(row.shareId)) return null;
    byId.set(row.shareId, row);
  }
  const peerAccessEpoch = typeof peer.accessEpoch === 'function' ? peer.accessEpoch.bind(peer) : undefined;
  const assertCurrent = (): void => {
    if (ports.signal?.aborted) {
      throw toAbortError(ports.signal.reason, 'Peer catalog request aborted');
    }
    ports.assertAuthorized?.();
    if (
      !ports.current()
      || !ports.canRegister()
      || ports.authRealm() !== hostRealm
      || ports.ownerScopeKey() !== initialOwner
      || ports.ownerLifetime() !== initialOwnerLifetime
      || ports.readRegionScope() !== initialRegionScope
      || ports.profileHoldGeneration() !== initialHold
    ) {
      throwIpcError('PERMISSION_DENIED', 'Peer catalog scope changed');
    }
    peer.assertCurrent();
  };

  const peerInvoke = shares.length > 0 ? peer.invoke : null;
  const schedule = ports.scheduleTimeout ?? defaultScheduleTimeout;
  const invoke: CatalogInvoke | null = peerInvoke
    ? async (target, channel, args, callOptions): Promise<InvokeResultPayload> => {
        if (channel !== RECEIVED_CATALOG_SHARE_CHANNEL) {
          throwIpcError('PERMISSION_DENIED', 'Only received share provider catalog reads are permitted');
        }
        const shareId = parseProviderShareAgentDeviceId(target);
        const row = shareId ? byId.get(shareId) : undefined;
        if (!shareId || !row || row.status !== 'active') {
          throwIpcError('PERMISSION_DENIED', 'Approved cross-region received share is required');
        }
        const initialPeerEpoch = peerAccessEpoch ? peerAccessEpoch(shareId) : undefined;
        if (peerAccessEpoch && (typeof initialPeerEpoch !== 'number' || !Number.isSafeInteger(initialPeerEpoch) || initialPeerEpoch <= 0)) {
          throwIpcError('PERMISSION_DENIED', 'Cross-region received share epoch is unavailable');
        }
        const safeArgs = parseReceivedCatalogReadArgs(args);
        const callAbort = new AbortController();
        const invalidate = (reason: Error) => {
          if (!callAbort.signal.aborted) callAbort.abort(reason);
        };
        const cleanups: Array<() => void> = [];
        if (ports.signal) {
          const sub = addAbortListener(ports.signal, () => {
            invalidate(toAbortError(ports.signal!.reason, 'Peer catalog request aborted'));
          });
          cleanups.push(() => sub[Symbol.dispose]());
        }
        cleanups.push(ports.registerStop(() => {
          invalidate(createIpcError('PERMISSION_DENIED', 'Host device link stopped'));
        }));
        if (typeof ports.timeoutMs === 'number' && Number.isFinite(ports.timeoutMs) && ports.timeoutMs > 0) {
          cleanups.push(schedule(() => {
            invalidate(createIpcError('CONNECTION_TIMEOUT', 'Cross-region catalog read timed out'));
          }, ports.timeoutMs));
        }
        const verify = (): void => {
          if (callAbort.signal.aborted) {
            throw toAbortError(callAbort.signal.reason, 'Peer catalog request aborted');
          }
          try {
            assertCurrent();
            if (peerAccessEpoch && peerAccessEpoch(shareId) !== initialPeerEpoch) {
              throwIpcError('PERMISSION_DENIED', 'Cross-region received share membership changed');
            }
            callOptions?.preSend?.();
          } catch (error) {
            invalidate(toAbortError(error, 'Peer catalog authorization changed'));
            throw error;
          }
        };
        try {
          verify();
          const result = await raceWithSignal(
            peerInvoke(target, RECEIVED_CATALOG_SHARE_CHANNEL, safeArgs, { preSend: verify }),
            callAbort.signal,
            'Peer catalog request aborted',
          );
          verify();
          if (!isValidReceivedCatalogReply(result)) {
            throwIpcError('INTERNAL', 'Unexpected cross-region share catalog reply');
          }
          return result;
        } finally {
          for (const cleanup of cleanups) {
            try { cleanup(); } catch { }
          }
        }
      }
    : null;

  return {
    region: expectedPeerRegion,
    ownerKey: initialOwner,
    ownerLifetime: initialOwnerLifetime,
    shares,
    invoke,
    ...(peerAccessEpoch ? {
      accessEpoch: (shareId: string) => {
        assertCurrent();
        return peerAccessEpoch(shareId);
      },
    } : {}),
    assertCurrent,
  };
}
