import type { HostIpcEntry } from '../hostIpcRegistry.js';
import { OWNER_LOCATION_READS_IPC } from './ownerLocationReads.js';

const workspace = OWNER_LOCATION_READS_IPC.find(entry => entry.channel === 'buddy-workspace:get')!.result;
const root = OWNER_LOCATION_READS_IPC.find(entry => entry.channel === 'projects-root:get')!.result;
const write = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', access: 'write' } as const;

export const OWNER_LOCATION_RESETS_IPC: readonly HostIpcEntry[] = [
  { ...write, channel: 'buddy-workspace:reset', params: [], result: workspace },
  { ...write, channel: 'dialogue-workspace:reset', params: [], result: workspace },
  { ...write, channel: 'projects-root:reset', params: [], result: root },
];
