import type { HostIpcEntry } from '../hostIpcRegistry.js';

const writer = {
  access: 'write',
  nativeOnly: true,
  documentScope: 'connection',
  audience: ['local'],
  sender: 'trusted-app-renderer',
  contractVersion: 1,
  awaitsAcceptedWork: 'write',
} as const;
const id = { type: 'string', nonBlank: true } as const;
const pathOrNull = { type: 'string', nullable: true } as const;

export const SESSION_RECORD_WRITES_IPC = [
  {
    ...writer,
    channel: 'local-db:messages:updateContent',
    params: [id, id, { type: 'json' }],
    result: { type: 'json' },
  },
  {
    ...writer,
    channel: 'local-db:sessions:restore-if-archived',
    params: [
      id,
      {
        type: 'object',
        properties: {
          workspaceKind: { type: 'string', enum: ['dialogue', 'project'] },
          workingDir: pathOrNull,
          remoteHostId: pathOrNull,
        },
      },
    ],
    result: { type: 'json', nullable: true },
  },
] as const satisfies readonly HostIpcEntry[];
