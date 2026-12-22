import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const native = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', nativeOnly: true,
  documentScope: 'connection', access: 'write', awaitsAcceptedWork: true, timeoutMs: 120_000 } as const;
const taskId = { type: 'string', nonBlank: true, maxLength: 512 } as const satisfies HostIpcSchema;
const flag = { type: 'boolean', optional: true } as const satisfies HostIpcSchema;

export const SESSION_HISTORY_WRITES_IPC = [
  {
    ...native,
    channel: 'maker:navigate-session-tree',
    params: [taskId, taskId, { type: 'object', optional: true,
      properties: { summarize: flag, customInstructions: { type: 'string', optional: true } } }],
    result: { type: 'json' },
  },
  {
    ...native,
    channel: 'maker:rewind:commit',
    params: [taskId, taskId, { type: 'object', optional: true, properties: {
      requireLatestUser: flag, stopIfRunning: flag, allowFileRestore: flag,
      confirmedBatchClientIds: { type: 'array', optional: true, items: taskId, maxItems: 8 },
    } }],
    result: { type: 'json' },
  },
] as const satisfies readonly HostIpcEntry[];
