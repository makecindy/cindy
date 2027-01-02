import { AsyncLocalStorage } from 'node:async_hooks';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import {
  captureReporterKey,
  type CaptureReporter,
  type CaptureSample,
  type CaptureTransport,
} from '../../../../desktop/src/main/device-link/linkTrafficHourStoreCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../assembly/domain-admission.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { bindCaptureTrafficSettlement } from '../m10/captureTrafficSettlement.js';
import { assertHostTaskOwner } from '../provisional-session-commit.js';
import type { Wave4Scope } from './runtimeOwners.js';

export const DEVICE_TRAFFIC_CHANNELS = [
  'agent-net-rtc:host:traffic',
  'direct-link:host:traffic',
  'file-peer:host:traffic',
] as const;

export type DeviceTrafficChannel = (typeof DEVICE_TRAFFIC_CHANNELS)[number];
export type CaptureWindowMode = 'direct' | 'files';

export interface AuthenticatedCaptureReporter extends CaptureReporter {
  readonly windowMode: CaptureWindowMode;
  readonly windowKey?: string;
  readonly retiring?: boolean;
  readonly connectionGeneration?: number;
  readonly wasStreamDisconnectOnly?: () => boolean;
  assertCurrent(): void;
}

export interface DeviceTrafficPorts {
  readonly profileDir: string;
  admission(): (DomainAdmissionLease & { assertDeliveryCurrent?(): void }) | null;
  profileHoldGeneration(): number;
  assertWritable(): void;
  readOwnerStamp(): HostIpcOwnerStamp;
  isOwnerBoundaryPending(): boolean;
  heldReason(): unknown;
  captureReporter(request: HostIpcHandlerContext, transport: CaptureTransport): AuthenticatedCaptureReporter | null;
  log: { warn(message: string): void };
}

type SettlementEndpoint = ReturnType<typeof bindCaptureTrafficSettlement>;

interface FinalizingState {
  readonly signature: string;
  readonly documentId: string;
  readonly promise: Promise<void>;
}

interface ActiveReporterSlot {
  readonly key: string;
  readonly transport: CaptureTransport;
  readonly windowMode: CaptureWindowMode;
  readonly windowKey: string;
  readonly documentId: string;
  readonly documentSignal: AbortSignal;
  readonly owner: string;
  readonly ownerGeneration: number;
  readonly generation: number;
  readonly stream: string;
  readonly connectionGeneration: number;
  readonly isStreamDisconnectOnly: () => boolean;
  readonly lease: DomainAdmissionLease & { assertDeliveryCurrent?(): void };
  readonly endpoint: SettlementEndpoint;
  readonly inFlight: Set<Promise<void>>;
  readonly disposeRevocationListener: () => void;
  wasExplicitlyRetiring: boolean;
  retiring: boolean;
  revoked: boolean;
  revocationDrain: Promise<void> | null;
  finalizing: FinalizingState | null;
  retired: boolean;
  retirementConfirmed: boolean;
}

interface DetachedReporterRecord {
  readonly key: string;
  readonly windowKey: string;
  readonly owner: string;
  readonly ownerGeneration: number;
  readonly generation: number;
  readonly lease: DomainAdmissionLease & { assertDeliveryCurrent?(): void };
  readonly connectionGeneration: number;
  readonly wasRetiring: boolean;
}

type ParsedTrafficPayload =
  | { readonly final: false; readonly frame: CaptureSample & { source: string } }
  | { readonly final: true; readonly source: string; readonly frame: (CaptureSample & { source: string }) | null };

type CallMode = 'active' | 'retiring-drain' | 'final';

const ALLOWED_KEYS = new Set(['source', 'time', 'sequence', 'sent', 'received', 'final']);

export function isDeviceTrafficChannel(channel: string): channel is DeviceTrafficChannel {
  return (DEVICE_TRAFFIC_CHANNELS as readonly string[]).includes(channel);
}

export function deviceTrafficChannelTransport(channel: DeviceTrafficChannel): CaptureTransport {
  if (channel === 'agent-net-rtc:host:traffic') return 'agent-net-rtc';
  if (channel === 'direct-link:host:traffic') return 'direct-link';
  return 'file-peer';
}

export function deviceTrafficWindowMode(transport: CaptureTransport): CaptureWindowMode {
  return transport === 'file-peer' ? 'files' : 'direct';
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseTrafficPayload(raw: unknown): ParsedTrafficPayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throwIpcError('INVALID_PARAMS', 'Capture traffic frame must be an object');
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_KEYS.has(key)) {
      throwIpcError('INVALID_PARAMS', `Unexpected capture traffic field: ${key}`);
    }
  }
  if (typeof record.source !== 'string' || !record.source || record.source.length > 1024) {
    throwIpcError('INVALID_PARAMS', 'Valid capture traffic source is required');
  }
  if (record.final !== undefined && typeof record.final !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'Invalid capture traffic final flag');
  }
  const isFinal = record.final === true;
  const hasSampleField = record.time !== undefined || record.sequence !== undefined
    || record.sent !== undefined || record.received !== undefined;
  if (isFinal && !hasSampleField) {
    return { final: true, source: record.source, frame: null };
  }
  if (
    !isNonNegativeSafeInt(record.time)
    || !isNonNegativeSafeInt(record.sequence)
    || record.sequence < 1
    || !isNonNegativeSafeInt(record.sent)
    || !isNonNegativeSafeInt(record.received)
  ) {
    throwIpcError('INVALID_PARAMS', 'Invalid capture traffic counters');
  }
  const frame = {
    source: record.source,
    time: record.time,
    sequence: record.sequence,
    sent: record.sent,
    received: record.received,
  };
  return isFinal ? { final: true, source: record.source, frame } : { final: false, frame };
}

function finalReceiptSignature(frame: (CaptureSample & { source: string }) | null): string {
  return frame ? JSON.stringify([frame.time, frame.sequence, frame.sent, frame.received]) : 'empty';
}

function reporterWindowKey(reporter: Pick<AuthenticatedCaptureReporter, 'windowKey'>): string {
  return reporter.windowKey ?? '';
}

function scopeTransportKey(owner: string, ownerGeneration: number, transport: CaptureTransport): string {
  return JSON.stringify([owner, ownerGeneration, transport]);
}

function ownerTransportKey(
  owner: string,
  ownerGeneration: number,
  windowKey: string,
  transport: CaptureTransport,
): string {
  return JSON.stringify([owner, ownerGeneration, windowKey, transport]);
}

function denied(message: string): never {
  throwIpcError('PERMISSION_DENIED', message);
}

function failed(message: string): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

function leaseExpired(lease: DomainAdmissionLease): boolean {
  try {
    lease.assertCurrent();
    return false;
  } catch {
    return true;
  }
}

export function createDeviceTrafficCore(ports: DeviceTrafficPorts) {
  const active = new Map<CaptureTransport, ActiveReporterSlot>();
  const detachedByStream = new Map<CaptureTransport, DetachedReporterRecord>();
  const retiredKeys = new Set<string>();
  const highWaterGenerations = new Map<string, number>();
  const activeWindowKeys = new Map<string, string>();
  const retiredWindowKeys = new Map<string, Set<string>>();
  const confirmedFinalReceipts = new Map<string, {
    readonly documentId: string;
    readonly connectionGeneration: number;
    readonly windowKey: string;
    readonly owner: string;
    readonly ownerGeneration: number;
    readonly transport: CaptureTransport;
    readonly signature: string;
  }>();
  let closed = false;

  function assertWindowKeyCurrent(scopeKey: string, windowKey: string): void {
    if (windowKey && retiredWindowKeys.get(scopeKey)?.has(windowKey)) {
      denied('Stale capture traffic window key');
    }
  }

  interface ActiveCallContext {
    readonly request: HostIpcHandlerContext;
    readonly scope: ReturnType<typeof captureScope>;
    readonly mode: CallMode;
  }

  const activeCall = new AsyncLocalStorage<ActiveCallContext>();

  function assertLocalNativeRequest(request: HostIpcHandlerContext, grant: Wave4Scope): string {
    if (closed) failed('Device traffic runtime closed');
    if (getDeviceLinkInvokeContext()) denied('Capture traffic is not callable remotely');
    if (
      request.caller !== 'local'
      || !request.callerDocument
      || !request.nativeHostInstance
      || !request.assertCallerAuthorized
    ) {
      denied('Native capture window document required');
    }
    request.signal.throwIfAborted();
    grant.signal.throwIfAborted();
    if (grant.registration.document !== request.callerDocument) {
      denied('Capture traffic document mismatch');
    }
    request.assertCallerAuthorized();
    grant.assertCurrent();
    return request.callerDocument;
  }

  function captureScope(request: HostIpcHandlerContext, grant: Wave4Scope) {
    const owner = { ...ports.readOwnerStamp() };
    const lease = ports.admission();
    const holdGeneration = ports.profileHoldGeneration();
    if (
      !owner.dataOwnerId
      || ports.isOwnerBoundaryPending()
      || owner.dataOwnerId !== request.owner.dataOwnerId
      || owner.ownerGeneration !== request.owner.ownerGeneration
      || !lease
    ) {
      failed('Capture traffic owner or admission unavailable');
    }
    const writeLease = captureDomainAdmission(ports.profileDir, lease);
    const assertDelivery = () => {
      if (closed) failed('Device traffic runtime closed');
      request.signal.throwIfAborted();
      grant.signal.throwIfAborted();
      grant.assertCurrent();
      request.assertCallerAuthorized?.();
      if (lease !== ports.admission()) failed('Capture traffic admission changed');
      assertHostTaskOwner(ports, owner);
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    };
    const assertWrite = () => {
      assertDelivery();
      grant.assertBeforeCommit();
      ports.assertWritable();
      if (ports.heldReason() || ports.profileHoldGeneration() !== holdGeneration) {
        failed('Capture traffic profile is held');
      }
      writeLease();
    };
    assertWrite();
    return { owner, dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration, lease, holdGeneration, assertDelivery, assertWrite };
  }

  function readAuthenticatedReporter(
    request: HostIpcHandlerContext,
    transport: CaptureTransport,
    expectedMode: CaptureWindowMode,
    owner: string,
    ownerGeneration: number,
    requireRetiring: boolean,
  ): { reporter: AuthenticatedCaptureReporter; key: string; isRetiring: boolean } {
    const reporter = ports.captureReporter(request, transport);
    if (!reporter) denied('Capture traffic reporter unavailable');
    if (reporter.windowMode !== expectedMode || reporter.transport !== transport) {
      denied('Wrong capture window for transport');
    }
    if (reporter.owner !== owner || reporter.ownerGeneration !== ownerGeneration) {
      denied('Capture reporter owner mismatch');
    }
    const isRetiring = reporter.retiring === true;
    if (requireRetiring && !isRetiring) {
      denied('Capture reporter is not retiring');
    }
    reporter.assertCurrent();
    return { reporter, key: captureReporterKey(reporter), isRetiring };
  }

  async function settleInSlot(
    slot: ActiveReporterSlot,
    frame: CaptureSample & { source: string },
    callContext: ActiveCallContext,
    assertAfter: () => void,
    trackInFlight: boolean,
  ): Promise<void> {
    const task = activeCall.run(callContext, () => slot.endpoint.report(frame));
    if (trackInFlight) slot.inFlight.add(task);
    try {
      await task;
      assertAfter();
    } finally {
      if (trackInFlight) slot.inFlight.delete(task);
    }
  }

  function finalizeRevokedSlot(slot: ActiveReporterSlot): Promise<void> {
    if (slot.retired || active.get(slot.transport) !== slot) return Promise.resolve();
    slot.retiring = true;
    slot.revoked = true;
    if (slot.revocationDrain) return slot.revocationDrain;
    const finishSlot = () => {
      if (slot.retired || active.get(slot.transport) !== slot || !slot.documentSignal.aborted) return;
      slot.retired = true;
      slot.disposeRevocationListener();
      if (active.get(slot.transport) === slot) active.delete(slot.transport);
      if (
        slot.isStreamDisconnectOnly()
        && slot.connectionGeneration > 0
        && !confirmedFinalReceipts.has(slot.key)
        && !retiredKeys.has(slot.key)
      ) {
        detachedByStream.set(slot.transport, {
          key: slot.key,
          windowKey: slot.windowKey,
          owner: slot.owner,
          ownerGeneration: slot.ownerGeneration,
          generation: slot.generation,
          lease: slot.lease,
          connectionGeneration: slot.connectionGeneration,
          wasRetiring: slot.wasExplicitlyRetiring,
        });
      } else {
        retiredKeys.add(slot.key);
        if (detachedByStream.get(slot.transport)?.key === slot.key) {
          detachedByStream.delete(slot.transport);
        }
      }
    };
    if (slot.inFlight.size === 0 && slot.finalizing === null) {
      finishSlot();
      return Promise.resolve();
    }
    const drain = (async () => {
      while (slot.inFlight.size > 0 || slot.finalizing !== null) {
        const pending: Promise<unknown>[] = [...slot.inFlight];
        if (slot.finalizing) pending.push(slot.finalizing.promise);
        await Promise.allSettled(pending);
      }
      finishSlot();
    })();
    slot.revocationDrain = drain;
    void drain.finally(() => {
      if (slot.revocationDrain === drain) slot.revocationDrain = null;
    });
    return drain;
  }

  function consumeDetachedForBind(
    transport: CaptureTransport,
    key: string,
    scope: ReturnType<typeof captureScope>,
    reporter: AuthenticatedCaptureReporter,
    isRetiringCall: boolean,
  ): void {
    const detached = detachedByStream.get(transport);
    if (!detached) return;
    const windowKey = reporterWindowKey(reporter);
    const sameOwner = detached.owner === scope.dataOwnerId && detached.ownerGeneration === scope.ownerGeneration;
    const sameWindowKey = detached.windowKey === windowKey;
    if (detached.key === key) {
      const nextConnectionGeneration = reporter.connectionGeneration ?? 0;
      if (!sameWindowKey) {
        denied('Capture traffic reporter cannot rebind across connection');
      }
      if (!sameOwner || detached.lease !== scope.lease) {
        retiredKeys.add(detached.key);
        detachedByStream.delete(transport);
        denied('Capture traffic reporter cannot rebind across connection');
      }
      if (nextConnectionGeneration <= detached.connectionGeneration) {
        denied('Stale capture traffic connection generation');
      }
      if (detached.wasRetiring && !isRetiringCall) {
        denied('Capture traffic reporter is retiring');
      }
      detachedByStream.delete(transport);
      return;
    }
    if (
      sameOwner
      && sameWindowKey
      && detached.lease === scope.lease
      && !leaseExpired(detached.lease)
      && reporter.generation <= detached.generation
    ) {
      denied('Stale capture traffic generation');
    }
    retiredKeys.add(detached.key);
    detachedByStream.delete(transport);
  }

  function bindSlot(
    request: HostIpcHandlerContext,
    grant: Wave4Scope,
    documentId: string,
    transport: CaptureTransport,
    expectedMode: CaptureWindowMode,
    reporter: AuthenticatedCaptureReporter,
    key: string,
    scope: ReturnType<typeof captureScope>,
    mode: CallMode,
  ): ActiveReporterSlot {
    const documentSignal = grant.registration.signal;
    if (documentSignal.aborted) denied('Capture traffic document revoked');
    const windowKey = reporterWindowKey(reporter);
    const identitySnapshot: CaptureReporter = Object.freeze({
      owner: reporter.owner,
      ownerGeneration: reporter.ownerGeneration,
      transport: reporter.transport,
      reporter: reporter.reporter,
      generation: reporter.generation,
      stream: reporter.stream,
    });
    const inFlight = new Set<Promise<void>>();
    let slotRef: ActiveReporterSlot | undefined;
    const checkSlotIdentity = (): CaptureReporter | null => {
      if (closed) return null;
      const call = activeCall.getStore();
      if (!call) return null;
      if (slotRef) {
        if (slotRef.retired || slotRef.revoked || slotRef.documentSignal.aborted || active.get(transport) !== slotRef) return null;
      } else {
        if (documentSignal.aborted) return null;
        const currentSlot = active.get(transport);
        if (currentSlot && (currentSlot.key !== key || currentSlot.retired)) return null;
      }
      const currentOwner = ports.readOwnerStamp();
      if (
        ports.isOwnerBoundaryPending()
        || currentOwner.dataOwnerId !== scope.dataOwnerId
        || currentOwner.ownerGeneration !== scope.ownerGeneration
      ) {
        return null;
      }
      const live = ports.captureReporter(call.request, transport);
      if (!live || live.windowMode !== expectedMode || live.transport !== transport) return null;
      if (live.owner !== scope.dataOwnerId || live.ownerGeneration !== scope.ownerGeneration) return null;
      if (reporterWindowKey(live) !== windowKey) return null;
      if (captureReporterKey(live) !== key) return null;
      if ((call.mode === 'final' || call.mode === 'retiring-drain') && live.retiring !== true) return null;
      try {
        live.assertCurrent();
      } catch {
        return null;
      }
      return identitySnapshot;
    };
    const slotLease: DomainAdmissionLease = {
      profile: scope.lease.profile,
      assertCurrent() {
        if (closed) failed('Device traffic runtime closed');
        const call = activeCall.getStore();
        if (!call) failed('Capture traffic call context missing');
        if (slotRef) {
          if (slotRef.retired || slotRef.revoked || slotRef.documentSignal.aborted || active.get(transport) !== slotRef) {
            denied('Capture traffic reporter retired');
          }
        } else if (documentSignal.aborted) {
          denied('Capture traffic reporter retired');
        }
        call.scope.assertWrite();
      },
    };
    const endpoint = activeCall.run(
      { request, scope, mode },
      () => bindCaptureTrafficSettlement(ports.profileDir, checkSlotIdentity, slotLease, ports.log),
    );
    const onDocumentAbort = () => {
      if (slotRef) void finalizeRevokedSlot(slotRef);
    };
    const connectionGeneration = typeof reporter.connectionGeneration === 'number'
      && Number.isSafeInteger(reporter.connectionGeneration) && reporter.connectionGeneration > 0
      ? reporter.connectionGeneration
      : 0;
    const wasStreamDisconnectOnly = reporter.wasStreamDisconnectOnly;
    const slot: ActiveReporterSlot = {
      key,
      transport,
      windowMode: expectedMode,
      windowKey,
      documentId,
      documentSignal,
      owner: scope.dataOwnerId,
      ownerGeneration: scope.ownerGeneration,
      generation: reporter.generation,
      stream: reporter.stream,
      connectionGeneration,
      isStreamDisconnectOnly: () => wasStreamDisconnectOnly?.() === true,
      lease: scope.lease,
      endpoint,
      inFlight,
      disposeRevocationListener() {
        documentSignal.removeEventListener('abort', onDocumentAbort);
      },
      wasExplicitlyRetiring: mode !== 'active',
      retiring: mode !== 'active',
      revoked: false,
      revocationDrain: null,
      finalizing: null,
      retired: false,
      retirementConfirmed: false,
    };
    slotRef = slot;
    documentSignal.addEventListener('abort', onDocumentAbort, { once: true });
    active.set(transport, slot);
    const scopeKey = scopeTransportKey(scope.dataOwnerId, scope.ownerGeneration, transport);
    if (windowKey) {
      const priorWindowKey = activeWindowKeys.get(scopeKey);
      if (priorWindowKey && priorWindowKey !== windowKey) {
        let retired = retiredWindowKeys.get(scopeKey);
        if (!retired) {
          retired = new Set<string>();
          retiredWindowKeys.set(scopeKey, retired);
        }
        retired.add(priorWindowKey);
        highWaterGenerations.delete(ownerTransportKey(scope.dataOwnerId, scope.ownerGeneration, priorWindowKey, transport));
      }
      activeWindowKeys.set(scopeKey, windowKey);
    }
    const highKey = ownerTransportKey(scope.dataOwnerId, scope.ownerGeneration, windowKey, transport);
    const priorHigh = highWaterGenerations.get(highKey) ?? 0;
    if (reporter.generation > priorHigh) highWaterGenerations.set(highKey, reporter.generation);
    if (documentSignal.aborted) {
      void finalizeRevokedSlot(slot);
      denied('Capture traffic document revoked');
    }
    return slot;
  }

  async function report(
    request: HostIpcHandlerContext,
    grant: Wave4Scope,
    channel: DeviceTrafficChannel,
    rawPayload: unknown,
  ): Promise<void> {
    const documentId = assertLocalNativeRequest(request, grant);
    const transport = deviceTrafficChannelTransport(channel);
    const expectedMode = deviceTrafficWindowMode(transport);
    const parsed = parseTrafficPayload(rawPayload);
    if (parsed.final) {
      return retireReporter(request, grant, channel, parsed.source, parsed.frame);
    }
    const scope = captureScope(request, grant);
    const { reporter, key, isRetiring } = readAuthenticatedReporter(
      request,
      transport,
      expectedMode,
      scope.dataOwnerId,
      scope.ownerGeneration,
      false,
    );
    if (parsed.frame.source !== key) denied('Capture traffic source mismatch');
    if (retiredKeys.has(key) || confirmedFinalReceipts.has(key)) denied('Capture traffic reporter already retired');
    const windowKey = reporterWindowKey(reporter);
    const scopeKey = scopeTransportKey(scope.dataOwnerId, scope.ownerGeneration, transport);
    assertWindowKeyCurrent(scopeKey, windowKey);
    const highKey = ownerTransportKey(scope.dataOwnerId, scope.ownerGeneration, windowKey, transport);
    const highWater = highWaterGenerations.get(highKey) ?? 0;
    if (reporter.generation < highWater) denied('Stale capture traffic generation');

    let slot = active.get(transport);
    if (slot) {
      const sameOwner = slot.owner === scope.dataOwnerId && slot.ownerGeneration === scope.ownerGeneration;
      const leaseReplaced = slot.lease !== scope.lease;
      if (!sameOwner || (leaseReplaced && slot.key !== key && leaseExpired(slot.lease))) {
        if (slot.inFlight.size > 0 || slot.finalizing !== null) {
          failed('Previous owner capture traffic reporter is still draining');
        }
        slot.retiring = true;
        slot.retired = true;
        slot.disposeRevocationListener();
        retiredKeys.add(slot.key);
        active.delete(transport);
        slot = undefined;
      } else if (slot.key !== key) {
        if (slot.documentSignal.aborted) {
          if (slot.inFlight.size > 0 || slot.finalizing !== null) {
            void finalizeRevokedSlot(slot);
            failed('Previous capture traffic reporter is still draining');
          }
          void finalizeRevokedSlot(slot);
          slot = undefined;
        } else {
          failed('Previous capture traffic reporter retirement is not confirmed');
        }
      } else {
        if (slot.documentId !== documentId) {
          if (slot.documentSignal.aborted) {
            if (slot.inFlight.size > 0 || slot.finalizing !== null) {
              void finalizeRevokedSlot(slot);
              failed('Previous capture traffic reporter is still draining');
            }
            void finalizeRevokedSlot(slot);
            slot = undefined;
          } else {
            denied('Cross-window capture traffic delivery rejected');
          }
        } else {
          if (slot.retired || slot.revoked || slot.documentSignal.aborted || slot.finalizing !== null) denied('Capture traffic reporter is retiring');
          if (slot.retiring && !isRetiring) denied('Capture traffic reporter is retiring');
          if (leaseReplaced) failed('Capture traffic admission changed');
          if (isRetiring) {
            slot.retiring = true;
            slot.wasExplicitlyRetiring = true;
          }
        }
      }
    }
    const callMode: CallMode = isRetiring ? 'retiring-drain' : 'active';
    if (!slot) {
      if (retiredKeys.has(key) || confirmedFinalReceipts.has(key)) denied('Capture traffic reporter already retired');
      consumeDetachedForBind(transport, key, scope, reporter, isRetiring);
      slot = bindSlot(request, grant, documentId, transport, expectedMode, reporter, key, scope, callMode);
    }
    await settleInSlot(slot, parsed.frame, { request, scope, mode: callMode }, () => {
      if (slot!.retired || slot!.revoked || slot!.documentSignal.aborted) denied('Capture traffic reporter retired');
      scope.assertDelivery();
    }, true);
  }

  async function retireReporter(
    request: HostIpcHandlerContext,
    grant: Wave4Scope,
    channel: DeviceTrafficChannel,
    source: string,
    finalFrame: (CaptureSample & { source: string }) | null,
  ): Promise<void> {
    const documentId = assertLocalNativeRequest(request, grant);
    const transport = deviceTrafficChannelTransport(channel);
    const expectedMode = deviceTrafficWindowMode(transport);
    const scope = captureScope(request, grant);
    const { reporter, key } = readAuthenticatedReporter(
      request,
      transport,
      expectedMode,
      scope.dataOwnerId,
      scope.ownerGeneration,
      true,
    );
    if (source !== key) denied('Capture traffic retirement source mismatch');
    if (finalFrame && finalFrame.source !== key) denied('Capture traffic final sample source mismatch');
    const windowKey = reporterWindowKey(reporter);
    const scopeKey = scopeTransportKey(scope.dataOwnerId, scope.ownerGeneration, transport);
    assertWindowKeyCurrent(scopeKey, windowKey);
    const signature = finalReceiptSignature(finalFrame);

    const receipt = confirmedFinalReceipts.get(key);
    if (receipt) {
      const nextConnectionGeneration = reporter.connectionGeneration ?? 0;
      const sameDocument = receipt.documentId === documentId;
      const reconnectedStream = receipt.connectionGeneration > 0 && nextConnectionGeneration > receipt.connectionGeneration;
      if (
        (sameDocument || reconnectedStream)
        && receipt.windowKey === windowKey
        && receipt.owner === scope.dataOwnerId
        && receipt.ownerGeneration === scope.ownerGeneration
        && receipt.transport === transport
        && receipt.signature === signature
      ) {
        scope.assertDelivery();
        return;
      }
      denied('Capture traffic reporter already retired');
    }

    let slot = active.get(transport);
    if (slot) {
      const sameOwner = slot.owner === scope.dataOwnerId && slot.ownerGeneration === scope.ownerGeneration;
      const leaseReplaced = slot.lease !== scope.lease;
      if (slot.key !== key) {
        if (!sameOwner || (leaseReplaced && leaseExpired(slot.lease))) {
          if (slot.inFlight.size > 0 || slot.finalizing !== null) {
            failed('Previous owner capture traffic reporter is still draining');
          }
          slot.retiring = true;
          slot.retired = true;
          slot.disposeRevocationListener();
          retiredKeys.add(slot.key);
          active.delete(transport);
          slot = undefined;
        } else if (slot.documentSignal.aborted) {
          if (slot.inFlight.size > 0 || slot.finalizing !== null) {
            void finalizeRevokedSlot(slot);
            failed('Previous capture traffic reporter is still draining');
          }
          void finalizeRevokedSlot(slot);
          slot = undefined;
        } else {
          denied('Cannot retire another capture traffic reporter');
        }
      } else {
        if (slot.documentId !== documentId) {
          if (slot.documentSignal.aborted) {
            if (slot.inFlight.size > 0 || slot.finalizing !== null) {
              void finalizeRevokedSlot(slot);
              failed('Previous capture traffic reporter is still draining');
            }
            void finalizeRevokedSlot(slot);
            slot = undefined;
          } else {
            denied('Cannot retire another capture traffic reporter');
          }
        } else {
          if (!sameOwner) {
            denied('Capture traffic retirement owner mismatch');
          }
          if (leaseReplaced) {
            failed('Capture traffic admission changed');
          }
          if (slot.retired || slot.revoked || slot.documentSignal.aborted) {
            denied('Capture traffic reporter already retired');
          }
        }
      }
    }
    if (!slot) {
      if (retiredKeys.has(key)) denied('Capture traffic reporter already retired');
      const highKey = ownerTransportKey(scope.dataOwnerId, scope.ownerGeneration, windowKey, transport);
      if (reporter.generation < (highWaterGenerations.get(highKey) ?? 0)) {
        denied('Stale capture traffic generation');
      }
      consumeDetachedForBind(transport, key, scope, reporter, true);
      slot = bindSlot(request, grant, documentId, transport, expectedMode, reporter, key, scope, 'final');
    }

    if (slot.finalizing) {
      if (slot.finalizing.signature !== signature || slot.finalizing.documentId !== documentId) {
        denied('Conflicting concurrent final traffic frame');
      }
      await slot.finalizing.promise;
      const confirmed = confirmedFinalReceipts.get(key);
      if (
        !confirmed
        || confirmed.documentId !== documentId
        || confirmed.windowKey !== windowKey
        || confirmed.owner !== scope.dataOwnerId
        || confirmed.ownerGeneration !== scope.ownerGeneration
        || confirmed.transport !== transport
        || confirmed.signature !== signature
      ) {
        failed('Capture traffic retirement was not confirmed');
      }
      scope.assertDelivery();
      return;
    }

    const boundSlot = slot;
    boundSlot.retiring = true;
    boundSlot.wasExplicitlyRetiring = true;
    const work = (async () => {
      while (boundSlot.inFlight.size > 0) {
        const settled = await Promise.allSettled([...boundSlot.inFlight]);
        const failedDrain = settled.find((item): item is PromiseRejectedResult => item.status === 'rejected');
        if (failedDrain) throw failedDrain.reason;
      }
      if (boundSlot.retired || boundSlot.revoked || boundSlot.documentSignal.aborted || active.get(transport) !== boundSlot || confirmedFinalReceipts.has(key)) {
        denied('Capture traffic reporter already retired');
      }
      scope.assertWrite();
      const beforeFinal = readAuthenticatedReporter(
        request,
        transport,
        expectedMode,
        scope.dataOwnerId,
        scope.ownerGeneration,
        true,
      );
      if (beforeFinal.key !== key) denied('Capture traffic retirement source mismatch');
      if (finalFrame) {
        await settleInSlot(boundSlot, finalFrame, { request, scope, mode: 'final' }, () => {
          scope.assertDelivery();
        }, false);
      }
      const afterFinal = readAuthenticatedReporter(
        request,
        transport,
        expectedMode,
        scope.dataOwnerId,
        scope.ownerGeneration,
        true,
      );
      if (afterFinal.key !== key) denied('Capture traffic retirement source mismatch');
      scope.assertDelivery();
      boundSlot.retired = true;
      boundSlot.retirementConfirmed = true;
      boundSlot.disposeRevocationListener();
      retiredKeys.add(boundSlot.key);
      if (detachedByStream.get(transport)?.key === boundSlot.key) detachedByStream.delete(transport);
      confirmedFinalReceipts.set(boundSlot.key, {
        documentId,
        connectionGeneration: boundSlot.connectionGeneration,
        windowKey: boundSlot.windowKey,
        owner: scope.dataOwnerId,
        ownerGeneration: scope.ownerGeneration,
        transport,
        signature,
      });
      if (active.get(transport) === boundSlot) active.delete(transport);
    })();
    boundSlot.finalizing = { signature, documentId, promise: work };
    try {
      await work;
    } finally {
      if (boundSlot.finalizing?.promise === work) {
        boundSlot.finalizing = null;
      }
    }
  }

  function hasActiveReporter(transport?: CaptureTransport): boolean {
    if (transport) return active.has(transport);
    return active.size > 0;
  }

  async function close(): Promise<void> {
    closed = true;
    const draining: Promise<void>[] = [];
    for (const slot of active.values()) {
      slot.retiring = true;
      for (const task of slot.inFlight) draining.push(task);
      if (slot.finalizing) draining.push(slot.finalizing.promise);
      if (slot.revocationDrain) draining.push(slot.revocationDrain);
    }
    if (draining.length > 0) await Promise.allSettled(draining);
    for (const slot of active.values()) {
      slot.retired = true;
      slot.disposeRevocationListener();
      retiredKeys.add(slot.key);
    }
    active.clear();
    for (const detached of detachedByStream.values()) {
      retiredKeys.add(detached.key);
    }
    detachedByStream.clear();
  }

  return {
    report,
    retireReporter,
    hasActiveReporter,
    close,
  };
}

export type DeviceTrafficCore = ReturnType<typeof createDeviceTrafficCore>;
