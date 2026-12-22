import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const read = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', access: 'read' } as const;
const string = { type: 'string' } as const;
const nullableString = { ...string, nullable: true } as const;
const boolean = { type: 'boolean' } as const;
const object = (properties: Record<string, HostIpcSchema>): HostIpcSchema => ({ type: 'object', properties });
const workspace = object({ directory: string, isCustomized: boolean });
const root = object({ path: string, source: { ...string, enum: ['setting', 'inferred', 'default'] }, exists: boolean });

export const OWNER_LOCATION_READS_IPC: readonly HostIpcEntry[] = [
  { ...read, channel: 'buddy-workspace:get', params: [], result: workspace },
  { ...read, channel: 'create-project-from-task:prepare', params: [{ ...string, nonBlank: true, maxLength: 256 }],
    result: object({ suggestedName: string, root, movesFiles: boolean }) },
  { ...read, channel: 'dialogue-workspace:get', params: [], result: workspace },
  { ...read, channel: 'profile:get-state', params: [], result: object({ name: string, avatarUrl: nullableString }) },
  { ...read, channel: 'projects-root:get', params: [], result: root },
  { ...read, channel: 'task-export-directory:get', params: [],
    result: object({ path: nullableString, exists: boolean, unreadable: boolean }) },
];
