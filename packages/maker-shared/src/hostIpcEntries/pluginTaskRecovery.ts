import type { HostIpcEntry } from '../hostIpcRegistry.js';

export const OBSERVE_TASK_WRITE = 'maker:get-plugin-write-access-recovery';
export const RETRY_TASK_WRITE = 'maker:retry-plugin-write-access';

const documentRequest = {
  contractVersion: 1,
  audience: ['local'],
  nativeOnly: true,
  sender: 'trusted-app-renderer',
  documentScope: 'connection',
  params: [{ type: 'string', nonBlank: true, maxLength: 128 }],
  result: {
    type: 'object',
    properties: {
      available: { type: 'boolean' },
      granted: { type: 'boolean' },
      mode: { type: 'string', enum: ['acceptEdits', 'auto', 'bypassPermissions'], optional: true },
    },
  },
} as const;

export const PLUGIN_TASK_RECOVERY_IPC = [
  { ...documentRequest, channel: OBSERVE_TASK_WRITE, access: 'read' },
  { ...documentRequest, channel: RETRY_TASK_WRITE, access: 'write', awaitsAcceptedWork: true, timeoutMs: 5 * 60_000 },
] as const satisfies readonly HostIpcEntry[];
