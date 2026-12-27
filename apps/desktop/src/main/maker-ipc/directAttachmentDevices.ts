import { parsePeerAttachmentRef, type PeerAttachment } from '@cindy/device-link';
import { sanitizeQueuedMessageForPersistence, type AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';

export type DirectAttachmentDevices = NonNullable<AgentInputQueuedMessage['directAttachmentDevices']>;
export type AttachmentPeer = string | ((attachment: PeerAttachment) => string | undefined);

type DirectAttachmentSource = Pick<AgentInputQueuedMessage, 'files' | 'sourceDevice' | 'directAttachmentDevices'>;

function directTickets(item: Pick<AgentInputQueuedMessage, 'files'>): string[] {
  const files: ReadonlyArray<{ url?: unknown; path?: unknown } | null> = Array.isArray(item.files) ? item.files : [];
  return files.flatMap(file => [file?.url, file?.path]
    .flatMap(ref => (typeof ref === 'string' ? parsePeerAttachmentRef(ref)?.ticket : undefined) ?? []));
}

function recordedDevice(devices: DirectAttachmentDevices | undefined, ticket: string): string | undefined {
  return devices && Object.hasOwn(devices, ticket) ? devices[ticket] : undefined;
}

export function readDirectAttachmentDevices(item: DirectAttachmentSource): DirectAttachmentDevices | undefined {
  const devices = directTickets(item).flatMap(ticket => {
    const device = recordedDevice(item.directAttachmentDevices, ticket) ?? item.sourceDevice?.deviceId;
    return device ? [[ticket, device] as const] : [];
  });
  return devices.length > 0 ? Object.fromEntries(devices) : undefined;
}

export function usedDirectAttachmentDevices(
  item: Pick<AgentInputQueuedMessage, 'files'>,
  devices: DirectAttachmentDevices | undefined,
): DirectAttachmentDevices | undefined {
  const used = directTickets(item).flatMap(ticket => {
    const device = recordedDevice(devices, ticket);
    return device ? [[ticket, device] as const] : [];
  });
  return used.length > 0 ? Object.fromEntries(used) : undefined;
}

export function keptDirectAttachmentDevices(
  item: Pick<AgentInputQueuedMessage, 'files'>,
  previous: DirectAttachmentSource | undefined,
): DirectAttachmentDevices | undefined {
  return usedDirectAttachmentDevices(item, previous && readDirectAttachmentDevices(previous));
}

export function isDirectAttachmentDevices(value: unknown): value is DirectAttachmentDevices {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const devices = Object.values(value);
  return devices.length > 0
    && devices.every(device => typeof device === 'string' && device.length > 0 && device.length <= 256);
}

export function savedRecoveryItem(item: AgentInputQueuedMessage): AgentInputQueuedMessage {
  const { directAttachmentDevices: _devices, ...saved } = sanitizeQueuedMessageForPersistence(item);
  return saved;
}

export function mergeDirectAttachmentDevices(items: readonly DirectAttachmentSource[]): DirectAttachmentDevices | undefined {
  const merged = Object.assign({}, ...items.map(readDirectAttachmentDevices)) as DirectAttachmentDevices;
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function attachmentPeer(devices: DirectAttachmentDevices | undefined, sender: string | undefined): AttachmentPeer | undefined {
  return devices ? ({ ticket }) => recordedDevice(devices, ticket) ?? sender : sender;
}

export function resolveAttachmentPeer(peer: AttachmentPeer | undefined, attachment: PeerAttachment | undefined): string | undefined {
  if (typeof peer !== 'function') return peer;
  return attachment && peer(attachment);
}
