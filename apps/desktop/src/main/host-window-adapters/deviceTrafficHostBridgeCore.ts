import { randomUUID } from 'node:crypto';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import type {
  CaptureTrafficStreamSpec,
  CaptureTrafficWindowRole,
  HostIpcOwnerStamp,
} from '@cindy/maker-shared/host-ipc-registry';
import { createIpcError } from '../../shared/ipc-errors.js';
import type { CaptureReporter, CaptureTransport } from '../device-link/linkTrafficHourStoreCore.js';
import type { CaptureTrafficWindowInput } from '../hostWindowRoleCore.js';
import type { DesktopCaptureWindow } from '../remote-desktop/captureWindow.js';
import { bindCaptureReports, type CaptureReportFrame, type CaptureReportPort, type CaptureReports } from './m10CaptureReports.js';

export const DEVICE_TRAFFIC_HOST_CHANNELS = [
  'agent-net-rtc:host:traffic',
  'direct-link:host:traffic',
  'file-peer:host:traffic',
] as const;

export type DeviceTrafficHostChannel = (typeof DEVICE_TRAFFIC_HOST_CHANNELS)[number];

export function isDeviceTrafficHostChannel(channel: string): channel is DeviceTrafficHostChannel {
  return (DEVICE_TRAFFIC_HOST_CHANNELS as readonly string[]).includes(channel);
}

export function captureTransportHostChannel(transport: CaptureTransport): DeviceTrafficHostChannel {
  if (transport === 'agent-net-rtc') return 'agent-net-rtc:host:traffic';
  if (transport === 'direct-link') return 'direct-link:host:traffic';
  return 'file-peer:host:traffic';
}

export interface HostTrafficDocument {
  readonly id: string;
  readonly signal: AbortSignal;
}

export interface DesktopHostTrafficBridgeDeps {
  readOwner(): HostIpcOwnerStamp | null;
  registerCaptureWindow(event: IpcMainInvokeEvent, input: CaptureTrafficWindowInput): HostTrafficDocument | null;
  markCaptureRetiring(document: HostTrafficDocument): Promise<void>;
  awaitCaptureDocumentRetired?: (documentId: string) => Promise<void>;
  invoke(channel: DeviceTrafficHostChannel, frame: CaptureReportFrame, document: HostTrafficDocument): Promise<void>;
  now?: () => number;
  nextStreamId?: (transport: CaptureTransport) => string;
  onError?: (message: string) => void;
}

export interface FinalTrafficPayload {
  readonly sent?: unknown;
  readonly received?: unknown;
  readonly agentNet?: { readonly sent?: unknown; readonly received?: unknown };
}

export interface FinalTrafficFlush {
  readonly transports: readonly CaptureTransport[];
  readonly documentId: string;
  readonly documentSignal: AbortSignal;
  flush(data: FinalTrafficPayload | undefined): Promise<void>;
  confirmDocumentRevoked(): Promise<void>;
  isSameOwner(): boolean;
  isConfirmed(): boolean;
  clearIfOwnerChanged(): boolean;
}

type CaptureWindowPort = Pick<DesktopCaptureWindow, 'assertSender' | 'retiringSender'>;

interface BoundWindowTraffic {
  readonly document: HostTrafficDocument;
  readonly owner: Readonly<{ dataOwnerId: string; ownerGeneration: number }>;
  readonly deviceLinkTransport: CaptureTransport;
  readonly agentNetTransport?: 'agent-net-rtc';
  readonly reports: Map<CaptureTransport, CaptureReports>;
}

interface PendingRetirementRecord {
  readonly owner: Readonly<{ dataOwnerId: string; ownerGeneration: number }>;
  readonly transports: readonly CaptureTransport[];
  confirmed: boolean;
}

interface PendingRevokedDocumentRecord {
  readonly owner: Readonly<{ dataOwnerId: string; ownerGeneration: number }>;
  readonly transports: readonly CaptureTransport[];
  readonly documentId: string;
}

export function createDesktopHostTrafficBridge(deps: DesktopHostTrafficBridgeDeps) {
  const generations = new Map<CaptureTransport, number>();
  const bound = new WeakMap<WebContents, BoundWindowTraffic>();
  const pendingRetirements = new Map<CaptureTransport, PendingRetirementRecord>();
  const revokedDocuments = new Map<CaptureTransport, PendingRevokedDocumentRecord>();
  const now = deps.now ?? Date.now;

  function matchesOwner(pinned: Readonly<{ dataOwnerId: string; ownerGeneration: number }>): boolean {
    const live = deps.readOwner();
    return Boolean(live && live.dataOwnerId === pinned.dataOwnerId && live.ownerGeneration === pinned.ownerGeneration);
  }

  function releasePendingRecord(record: PendingRetirementRecord): void {
    for (const transport of record.transports) {
      if (pendingRetirements.get(transport) === record) {
        pendingRetirements.delete(transport);
      }
    }
  }

  function releaseRevokedRecord(record: PendingRevokedDocumentRecord): void {
    for (const transport of record.transports) {
      if (revokedDocuments.get(transport) === record) {
        revokedDocuments.delete(transport);
      }
    }
  }

  function hasPendingRevocation(transports: readonly CaptureTransport[]): boolean {
    for (const transport of transports) {
      const record = revokedDocuments.get(transport);
      if (!record) continue;
      if (matchesOwner(record.owner)) return true;
      releaseRevokedRecord(record);
    }
    return false;
  }

  async function drainRevokedTransports(transports: readonly CaptureTransport[]): Promise<void> {
    const unique = new Set<PendingRevokedDocumentRecord>();
    for (const transport of transports) {
      const record = revokedDocuments.get(transport);
      if (!record) continue;
      if (!matchesOwner(record.owner)) {
        releaseRevokedRecord(record);
        continue;
      }
      unique.add(record);
    }
    if (unique.size === 0) return;
    const records = [...unique];
    const results = await Promise.allSettled(records.map(async record => {
      await deps.awaitCaptureDocumentRetired?.(record.documentId);
      releaseRevokedRecord(record);
    }));
    const failed = results.find((item): item is PromiseRejectedResult => item.status === 'rejected');
    if (failed) throw failed.reason;
  }

  function register(
    host: CaptureWindowPort,
    event: IpcMainInvokeEvent,
    deviceLinkTransport: CaptureTransport,
    agentNetTransport?: 'agent-net-rtc',
  ): void {
    host.assertSender(event);
    const existing = bound.get(event.sender);
    if (existing) {
      if (existing.deviceLinkTransport !== deviceLinkTransport || existing.agentNetTransport !== agentNetTransport) {
        throw createIpcError('PERMISSION_DENIED', 'Capture window transport mismatch');
      }
      return;
    }
    const owner = deps.readOwner();
    if (!owner?.dataOwnerId) {
      throw createIpcError('PRECONDITION_FAILED', 'Capture traffic owner unavailable');
    }
    const pinnedOwner = Object.freeze({ dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration });
    const transports: CaptureTransport[] = agentNetTransport
      ? [deviceLinkTransport, agentNetTransport]
      : [deviceLinkTransport];
    for (const transport of transports) {
      const pending = pendingRetirements.get(transport);
      if (!pending) continue;
      if (!pending.confirmed
        && pending.owner.dataOwnerId === pinnedOwner.dataOwnerId
        && pending.owner.ownerGeneration === pinnedOwner.ownerGeneration) {
        throw createIpcError('PRECONDITION_FAILED', 'Previous capture traffic reporter retirement is not confirmed');
      }
      releasePendingRecord(pending);
    }
    for (const transport of transports) {
      const revoked = revokedDocuments.get(transport);
      if (!revoked) continue;
      if (revoked.owner.dataOwnerId === pinnedOwner.dataOwnerId
        && revoked.owner.ownerGeneration === pinnedOwner.ownerGeneration) {
        throw createIpcError('PRECONDITION_FAILED', 'Previous capture traffic document revocation is not confirmed');
      }
      releaseRevokedRecord(revoked);
    }

    const role: CaptureTrafficWindowRole = deviceLinkTransport === 'file-peer' ? 'capture-files' : 'capture-direct';
    const reporterTag = `${role}:${randomUUID()}`;
    const plannedStreams: CaptureTrafficStreamSpec[] = transports.map(transport => ({
      transport,
      reporter: reporterTag,
      generation: (generations.get(transport) ?? 0) + 1,
      stream: deps.nextStreamId ? deps.nextStreamId(transport) : randomUUID(),
    }));
    const document = deps.registerCaptureWindow(event, {
      role,
      streams: plannedStreams,
      check() {
        if (!host.retiringSender(event)) host.assertSender(event);
      },
      isRetiring() {
        return host.retiringSender(event);
      },
    });
    if (!document || document.signal.aborted) {
      throw createIpcError('PERMISSION_DENIED', 'Capture window document unavailable');
    }
    const reports = new Map<CaptureTransport, CaptureReports>();
    for (const spec of plannedStreams) {
      generations.set(spec.transport, spec.generation);
      const identity: Readonly<CaptureReporter> = Object.freeze({
        owner: pinnedOwner.dataOwnerId,
        ownerGeneration: pinnedOwner.ownerGeneration,
        transport: spec.transport,
        reporter: spec.reporter,
        generation: spec.generation,
        stream: spec.stream,
      });
      const channel = captureTransportHostChannel(spec.transport);
      const port: CaptureReportPort = {
        identity,
        report: frame => deps.invoke(channel, frame, document),
      };
      const currentPort = (): CaptureReportPort | null => {
        if (document.signal.aborted || !matchesOwner(pinnedOwner)) return null;
        return port;
      };
      const windows = spec.transport === 'file-peer'
        ? { direct: { assertSender: () => { throw createIpcError('PERMISSION_DENIED', 'Wrong capture window'); }, retiringSender: () => false }, files: host }
        : { direct: host, files: { assertSender: () => { throw createIpcError('PERMISSION_DENIED', 'Wrong capture window'); }, retiringSender: () => false } };
      reports.set(spec.transport, bindCaptureReports(event, windows, currentPort, now));
    }
    const boundEntry: BoundWindowTraffic = {
      document,
      owner: pinnedOwner,
      deviceLinkTransport,
      agentNetTransport,
      reports,
    };
    bound.set(event.sender, boundEntry);
    document.signal.addEventListener('abort', () => {
      if (bound.get(event.sender) !== boundEntry) return;
      bound.delete(event.sender);
      const revokedRecord: PendingRevokedDocumentRecord = {
        owner: pinnedOwner,
        transports: [...reports.keys()],
        documentId: document.id,
      };
      for (const transport of revokedRecord.transports) {
        revokedDocuments.set(transport, revokedRecord);
      }
    }, { once: true });
  }

  async function sample(
    event: IpcMainInvokeEvent,
    transport: CaptureTransport,
    sent: unknown,
    received: unknown,
  ): Promise<void> {
    const entry = bound.get(event.sender);
    const reports = entry?.reports.get(transport);
    if (!reports) {
      throw createIpcError('PRECONDITION_FAILED', 'Capture traffic reporter is not registered');
    }
    await reports.sample(event, transport, sent, received);
  }

  function takeFinal(contents: WebContents): FinalTrafficFlush | undefined {
    const entry = bound.get(contents);
    if (!entry) return undefined;
    bound.delete(contents);
    const transports = [...entry.reports.keys()];
    const pendingRecord: PendingRetirementRecord = {
      owner: entry.owner,
      transports,
      confirmed: false,
    };
    for (const transport of transports) {
      pendingRetirements.set(transport, pendingRecord);
    }
    const flushers = new Map<CaptureTransport, (sent: unknown, received: unknown) => Promise<void>>();
    for (const [transport, reports] of entry.reports) {
      flushers.set(transport, reports.takeFinal(contents));
    }
    const confirmedTransports = new Set<CaptureTransport>();
    return {
      transports,
      documentId: entry.document.id,
      documentSignal: entry.document.signal,
      isSameOwner: () => matchesOwner(entry.owner),
      isConfirmed: () => pendingRecord.confirmed,
      clearIfOwnerChanged() {
        if (matchesOwner(entry.owner)) return false;
        releasePendingRecord(pendingRecord);
        return true;
      },
      async confirmDocumentRevoked() {
        if (pendingRecord.confirmed) return;
        if (!matchesOwner(entry.owner)) {
          releasePendingRecord(pendingRecord);
          return;
        }
        if (!entry.document.signal.aborted) {
          throw createIpcError('PRECONDITION_FAILED', 'Previous capture traffic reporter retirement is not confirmed');
        }
        await deps.awaitCaptureDocumentRetired?.(entry.document.id);
        pendingRecord.confirmed = true;
        releasePendingRecord(pendingRecord);
      },
      async flush(data) {
        if (pendingRecord.confirmed) return;
        if (!matchesOwner(entry.owner)) {
          releasePendingRecord(pendingRecord);
          throw createIpcError('OWNER_CHANGED', 'Capture traffic owner changed before settlement');
        }
        try {
          await deps.markCaptureRetiring(entry.document);
          const pendingTasks: Array<{ transport: CaptureTransport; promise: Promise<void> }> = [];
          const primary = flushers.get(entry.deviceLinkTransport);
          if (primary && !confirmedTransports.has(entry.deviceLinkTransport)) {
            pendingTasks.push({
              transport: entry.deviceLinkTransport,
              promise: primary(data?.sent, data?.received),
            });
          }
          if (entry.agentNetTransport) {
            const agentNet = flushers.get(entry.agentNetTransport);
            if (agentNet && !confirmedTransports.has(entry.agentNetTransport)) {
              pendingTasks.push({
                transport: entry.agentNetTransport,
                promise: agentNet(data?.agentNet?.sent, data?.agentNet?.received),
              });
            }
          }
          const results = await Promise.allSettled(pendingTasks.map(item => item.promise));
          let firstFailure: unknown;
          for (let index = 0; index < results.length; index += 1) {
            const outcome = results[index];
            if (outcome.status === 'fulfilled') {
              confirmedTransports.add(pendingTasks[index].transport);
            } else if (firstFailure === undefined) {
              firstFailure = outcome.reason;
            }
          }
          if (firstFailure !== undefined) throw firstFailure;
          pendingRecord.confirmed = true;
          releasePendingRecord(pendingRecord);
        } catch (error) {
          deps.onError?.(error instanceof Error ? error.message : String(error));
          throw error;
        }
      },
    };
  }

  return {
    register,
    sample,
    takeFinal,
    hasPendingRevocation,
    drainRevokedTransports,
  };
}

export type DesktopHostTrafficBridge = ReturnType<typeof createDesktopHostTrafficBridge>;
