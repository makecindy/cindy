import type { HostIpcEntry, HostIpcOwnerStamp, HostIpcSchema } from '../hostIpcRegistry.js';

const nonNegativeInt: HostIpcSchema = { type: 'number', integer: true };
const nonBlankSource: HostIpcSchema = { type: 'string', nonBlank: true, maxLength: 1024 };

const trafficFrame: HostIpcSchema = {
  type: 'object',
  properties: {
    source: nonBlankSource,
    time: { ...nonNegativeInt, optional: true },
    sequence: { ...nonNegativeInt, optional: true },
    sent: { ...nonNegativeInt, optional: true },
    received: { ...nonNegativeInt, optional: true },
    final: { type: 'boolean', optional: true },
  },
};

const traffic = {
  contractVersion: 1,
  audience: ['local'],
  access: 'write',
  nativeOnly: true,
  sender: 'trusted-app-renderer',
  documentScope: 'connection',
  awaitsAcceptedWork: true,
  params: [trafficFrame],
  result: { type: 'void' },
} as const;

export const WAVE4_DEVICE_TRAFFIC_IPC = [
  { ...traffic, channel: 'agent-net-rtc:host:traffic' },
  { ...traffic, channel: 'direct-link:host:traffic' },
  { ...traffic, channel: 'file-peer:host:traffic' },
] as const satisfies readonly HostIpcEntry[];

export const CAPTURE_TRAFFIC_WINDOW_ROLES = ['capture-direct', 'capture-files'] as const;
export type CaptureTrafficWindowRole = (typeof CAPTURE_TRAFFIC_WINDOW_ROLES)[number];
export type CaptureTrafficTransport = 'direct-link' | 'agent-net-rtc' | 'file-peer';

export interface CaptureTrafficStreamSpec {
  readonly transport: CaptureTrafficTransport;
  readonly reporter: string;
  readonly generation: number;
  readonly stream: string;
}

const DIRECT_TRANSPORTS = new Set<string>(['direct-link', 'agent-net-rtc']);
const FILES_TRANSPORTS = new Set<string>(['file-peer']);
const DIRECT_CHANNELS = new Set<string>(['direct-link:host:traffic', 'agent-net-rtc:host:traffic']);
const FILES_CHANNELS = new Set<string>(['file-peer:host:traffic']);
const ALL_TRAFFIC_CHANNELS = new Set<string>([
  'agent-net-rtc:host:traffic',
  'direct-link:host:traffic',
  'file-peer:host:traffic',
]);

export function isCaptureTrafficWindowRole(value: unknown): value is CaptureTrafficWindowRole {
  return value === 'capture-direct' || value === 'capture-files';
}

export function isCaptureTrafficChannel(channel: unknown): boolean {
  return typeof channel === 'string' && ALL_TRAFFIC_CHANNELS.has(channel);
}

export function isCaptureChannelAllowedForRole(role: CaptureTrafficWindowRole, channel: string): boolean {
  return role === 'capture-files' ? FILES_CHANNELS.has(channel) : DIRECT_CHANNELS.has(channel);
}

function isNonBlankIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 256;
}

export function validateCaptureTrafficStreams(
  role: CaptureTrafficWindowRole,
  raw: unknown,
): readonly CaptureTrafficStreamSpec[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 2) return null;
  const allowed = role === 'capture-files' ? FILES_TRANSPORTS : DIRECT_TRANSPORTS;
  const seen = new Set<string>();
  const normalized: CaptureTrafficStreamSpec[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length !== 4) return null;
    const { transport, reporter, generation, stream } = record;
    if (typeof transport !== 'string' || !allowed.has(transport) || seen.has(transport)) return null;
    if (!isNonBlankIdentifier(reporter) || !isNonBlankIdentifier(stream)) return null;
    if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) return null;
    seen.add(transport);
    normalized.push(Object.freeze({
      transport: transport as CaptureTrafficTransport,
      reporter,
      generation,
      stream,
    }));
  }
  normalized.sort((a, b) => a.transport.localeCompare(b.transport));
  return Object.freeze(normalized);
}

export function captureTrafficOpenSigningMessage(input: {
  readonly instanceId: string;
  readonly streamId: string;
  readonly challenge: string;
  readonly connectionGeneration: number;
  readonly documentId: string;
  readonly born: number;
  readonly owner: HostIpcOwnerStamp;
  readonly windowRole: CaptureTrafficWindowRole;
  readonly streams: readonly CaptureTrafficStreamSpec[];
}): string {
  const canonicalStreams = [...input.streams]
    .sort((a, b) => a.transport.localeCompare(b.transport))
    .map(item => [item.transport, item.reporter, item.generation, item.stream]);
  return JSON.stringify([
    'cindy-capture-traffic-open',
    1,
    1,
    input.instanceId,
    input.streamId,
    input.challenge,
    input.connectionGeneration,
    input.documentId,
    input.born,
    input.owner.dataOwnerId,
    input.owner.ownerGeneration,
    input.windowRole,
    canonicalStreams,
  ]);
}

export function captureTrafficRetireSigningMessage(input: {
  readonly instanceId: string;
  readonly streamId: string;
  readonly challenge: string;
  readonly connectionGeneration: number;
  readonly documentId: string;
  readonly ticket: string;
  readonly owner: HostIpcOwnerStamp;
  readonly windowRole: CaptureTrafficWindowRole;
}): string {
  return JSON.stringify([
    'cindy-capture-traffic-retire',
    1,
    1,
    input.instanceId,
    input.streamId,
    input.challenge,
    input.connectionGeneration,
    input.documentId,
    input.ticket,
    input.owner.dataOwnerId,
    input.owner.ownerGeneration,
    input.windowRole,
  ]);
}
