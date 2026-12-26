import type { HostIpcHandlerContext, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { DomainAdmissionLease } from './domain-admission.js';
import type { RequestDocumentScope } from './request-document.js';

const SERVICE_WINDOW_CHANNELS: ReadonlySet<string> = new Set([
  'provider-group:command',
  'provider-share:command',
  'provider-share:export-roster',
]);

export type ServiceWindowAdmission = Pick<DomainAdmissionLease, 'assertCurrent'>;

export function isServiceWindowChannel(channel: string | undefined): boolean {
  return channel !== undefined && SERVICE_WINDOW_CHANNELS.has(channel);
}

export function createWindowDocumentCapture(ports: {
  sessionControl(): ServiceWindowAdmission | null | undefined;
  confirmations(): {
    serviceLease(context: HostIpcHandlerContext): ServiceWindowAdmission | null;
    captureDocument(context: HostIpcHandlerContext, readOwner: () => HostIpcOwnerStamp | null,
      lease: ServiceWindowAdmission): RequestDocumentScope | null;
  } | null | undefined;
  heldReason(): unknown;
  readOwnerStamp(): HostIpcOwnerStamp | null;
}) {
  return (context: HostIpcHandlerContext): RequestDocumentScope | null => {
    const confirmations = ports.confirmations();
    const lease = ports.sessionControl() ?? confirmations?.serviceLease(context);
    return confirmations && lease && !ports.heldReason()
      ? confirmations.captureDocument(context, ports.readOwnerStamp, lease) : null;
  };
}
