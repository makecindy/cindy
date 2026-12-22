import type { HostIpcEntry } from '../hostIpcRegistry.js';
import { OWNER_LOCATION_READS_IPC } from './ownerLocationReads.js';

const workspace = OWNER_LOCATION_READS_IPC.find(entry => entry.channel === 'buddy-workspace:get')!.result;
const root = OWNER_LOCATION_READS_IPC.find(entry => entry.channel === 'projects-root:get')!.result;
const write = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', access: 'write' } as const;

export const OWNER_LOCATION_CHOOSERS = {
  'buddy-workspace:choose': 'buddy-workspace:get',
  'dialogue-workspace:choose': 'dialogue-workspace:get',
  'projects-root:choose': 'projects-root:get',
} as const;

export function isOwnerLocationChooser(channel: string): channel is keyof typeof OWNER_LOCATION_CHOOSERS {
  return Object.hasOwn(OWNER_LOCATION_CHOOSERS, channel);
}

const selection = [{ type: 'string', nonBlank: true, maxLength: 32_768 }] as const;
export const OWNER_LOCATION_RESETS_IPC: readonly HostIpcEntry[] = [
  { ...write, channel: 'buddy-workspace:choose', params: selection, result: workspace },
  { ...write, channel: 'buddy-workspace:reset', params: [], result: workspace },
  { ...write, channel: 'dialogue-workspace:choose', params: selection, result: workspace },
  { ...write, channel: 'dialogue-workspace:reset', params: [], result: workspace },
  { ...write, channel: 'projects-root:choose', params: selection, result: root },
  { ...write, channel: 'projects-root:reset', params: [], result: root },
];
