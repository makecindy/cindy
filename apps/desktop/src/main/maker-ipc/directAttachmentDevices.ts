import { parsePeerAttachmentRef, type PeerAttachment } from '@cindy/device-link';
import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';

export type DirectAttachmentDevices = NonNullable<AgentInputQueuedMessage['directAttachmentDevices']>;
export type AttachmentPeer = string | ((attachment: PeerAttachment) => string | undefined);

type DirectAttachmentSource = Pick<AgentInputQueuedMessage, 'files' | 'sourceDevice' | 'directAttachmentDevices'>;

function directTickets(item: Pick<AgentInputQueuedMessage, 'files'>): string[] {
  return (item.files ?? []).flatMap(file => [file.url, file.path]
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

export function keepDirectAttachmentDevices(
  edited: AgentInputQueuedMessage,
  previous: DirectAttachmentSource | undefined,
): AgentInputQueuedMessage {
  const { directAttachmentDevices: _stale, ...item } = edited;
  const uploaded = previous && readDirectAttachmentDevices(previous);
  const kept = directTickets(item).flatMap(ticket => {
    const device = recordedDevice(uploaded, ticket);
    return device ? [[ticket, device] as const] : [];
  });
  return kept.length > 0 ? { ...item, directAttachmentDevices: Object.fromEntries(kept) } : item;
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
