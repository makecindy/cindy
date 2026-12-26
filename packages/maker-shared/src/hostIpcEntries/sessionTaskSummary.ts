import type { HostIpcEntry } from '../hostIpcRegistry.js';

export const SESSION_TASK_SUMMARY_IPC: readonly HostIpcEntry[] = [
  {
    contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', access: 'write',
    channel: 'local-db:sessions:set-pinned-card-summaries',
    params: [{ type: 'boolean' }], result: { type: 'void' },
  },
  {
    contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', access: 'write',
    channel: 'maker:session-recap', timeoutMs: 60_000,
    params: [{
      type: 'object',
      properties: {
        sessionId: { type: 'string', nonBlank: true },
        mode: { type: 'string', enum: ['cached', 'generate', 'dismiss'] },
        revision: { type: 'string', optional: true },
      },
    }],
    result: {
      type: 'object',
      properties: {
        recap: {
          type: 'object', nullable: true,
          properties: { revision: { type: 'string' }, text: { type: 'string' } },
        },
      },
    },
  },
];
