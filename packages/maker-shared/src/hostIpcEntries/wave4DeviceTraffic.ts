import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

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
