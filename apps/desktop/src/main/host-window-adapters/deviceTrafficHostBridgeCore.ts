import { randomUUID } from 'node:crypto';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createIpcError } from '../../shared/ipc-errors.js';
import type { CaptureReporter, CaptureTransport } from '../device-link/linkTrafficHourStoreCore.js';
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

export interface HostTrafficReporterEvent {
  readonly documentId: string;
  readonly identity: Readonly<CaptureReporter>;
  readonly retiring: boolean;
}

export interface DesktopHostTrafficBridgeDeps {
  readOwner(): HostIpcOwnerStamp | null;
  trackDocument(sender: WebContents): HostTrafficDocument | null;
  invoke(channel: DeviceTrafficHostChannel, frame: CaptureReportFrame, document: HostTrafficDocument): Promise<void>;
  now?: () => number;
  nextStreamId?: (transport: CaptureTransport) => string;
  onReporterState?: (event: HostTrafficReporterEvent) => void;
  onError?: (message: string) => void;
}

export interface FinalTrafficPayload {
  readonly sent?: unknown;
  readonly received?: unknown;
  readonly agentNet?: { readonly sent?: unknown; readonly received?: unknown };
}

export interface FinalTrafficFlush {
  flush(data: FinalTrafficPayload | undefined): Promise<void>;
}

type CaptureWindowPort = Pick<DesktopCaptureWindow, 'assertSender' | 'retiringSender'>;

interface BoundWindowTraffic {
  readonly documentId: string;
  readonly deviceLinkTransport: CaptureTransport;
  readonly agentNetTransport?: 'agent-net-rtc';
  readonly reports: Map<CaptureTransport, CaptureReports>;
  readonly identities: Map<CaptureTransport, Readonly<CaptureReporter>>;
}

export function createDesktopHostTrafficBridge(deps: DesktopHostTrafficBridgeDeps) {
  const generations = new Map<CaptureTransport, number>();
  const bound = new WeakMap<WebContents, BoundWindowTraffic>();
  const now = deps.now ?? Date.now;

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
    const document = deps.trackDocument(event.sender);
    if (!document || document.signal.aborted) {
      throw createIpcError('PERMISSION_DENIED', 'Capture window document unavailable');
    }
    const pinnedOwner = Object.freeze({ dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration });
    const transports: CaptureTransport[] = agentNetTransport
      ? [deviceLinkTransport, agentNetTransport]
      : [deviceLinkTransport];
    const reports = new Map<CaptureTransport, CaptureReports>();
    const identities = new Map<CaptureTransport, Readonly<CaptureReporter>>();
    for (const transport of transports) {
      const generation = (generations.get(transport) ?? 0) + 1;
      generations.set(transport, generation);
      const stream = deps.nextStreamId ? deps.nextStreamId(transport) : randomUUID();
      const reporter = `${transport === 'file-peer' ? 'capture-files' : 'capture-direct'}:${document.id}`;
      const identity: Readonly<CaptureReporter> = Object.freeze({
        owner: pinnedOwner.dataOwnerId,
        ownerGeneration: pinnedOwner.ownerGeneration,
        transport,
        reporter,
        generation,
        stream,
      });
      const channel = captureTransportHostChannel(transport);
      const port: CaptureReportPort = {
        identity,
        report: frame => deps.invoke(channel, frame, document),
      };
      const currentPort = (): CaptureReportPort | null => {
        if (document.signal.aborted) return null;
        const live = deps.readOwner();
        if (!live || live.dataOwnerId !== pinnedOwner.dataOwnerId || live.ownerGeneration !== pinnedOwner.ownerGeneration) {
          return null;
        }
        return port;
      };
      const windows = transport === 'file-peer'
        ? { direct: { assertSender: () => { throw createIpcError('PERMISSION_DENIED', 'Wrong capture window'); }, retiringSender: () => false }, files: host }
        : { direct: host, files: { assertSender: () => { throw createIpcError('PERMISSION_DENIED', 'Wrong capture window'); }, retiringSender: () => false } };
      reports.set(transport, bindCaptureReports(event, windows, currentPort, now));
      identities.set(transport, identity);
      deps.onReporterState?.({ documentId: document.id, identity, retiring: false });
    }
    bound.set(event.sender, {
      documentId: document.id,
      deviceLinkTransport,
      agentNetTransport,
      reports,
      identities,
    });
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
    const flushers = new Map<CaptureTransport, (sent: unknown, received: unknown) => Promise<void>>();
    for (const [transport, reports] of entry.reports) {
      const identity = entry.identities.get(transport);
      if (identity) {
        deps.onReporterState?.({ documentId: entry.documentId, identity, retiring: true });
      }
      flushers.set(transport, reports.takeFinal(contents));
    }
    return {
      async flush(data) {
        const tasks: Promise<void>[] = [];
        const primary = flushers.get(entry.deviceLinkTransport);
        if (primary) {
          tasks.push(primary(data?.sent, data?.received));
        }
        if (entry.agentNetTransport) {
          const agentNet = flushers.get(entry.agentNetTransport);
          if (agentNet) {
            tasks.push(agentNet(data?.agentNet?.sent, data?.agentNet?.received));
          }
        }
        const results = await Promise.allSettled(tasks);
        const failure = results.find((item): item is PromiseRejectedResult => item.status === 'rejected');
        if (failure) {
          deps.onError?.(failure.reason instanceof Error ? failure.reason.message : String(failure.reason));
          throw failure.reason;
        }
      },
    };
  }

  return {
    register,
    sample,
    takeFinal,
  };
}

export type DesktopHostTrafficBridge = ReturnType<typeof createDesktopHostTrafficBridge>;
