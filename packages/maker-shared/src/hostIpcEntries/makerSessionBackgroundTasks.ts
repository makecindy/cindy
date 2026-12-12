import type { HostIpcEntry } from '../hostIpcRegistry.js';

export const MAKER_SESSION_BACKGROUND_TASKS_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:session-background-tasks:list',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string' }],
    result: {
      type: 'object',
      properties: {
        pendingContinuations: { type: 'number', integer: true },
        tasks: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              backgroundCommandKind: { type: 'string', enum: ['service', 'work'], optional: true },
              outputFile: { type: 'string', optional: true },
              provider: { type: 'string', enum: ['claude-code', 'pi'], optional: true },
              taskId: { type: 'string' },
              taskType: { type: 'string', optional: true },
              title: { type: 'string', optional: true },
              toolUseId: { type: 'string', optional: true },
            },
          },
        },
      },
    },
  },
];
