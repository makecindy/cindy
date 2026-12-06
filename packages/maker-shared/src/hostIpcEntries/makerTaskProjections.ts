import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const SESSION_ID = { type: 'string', nonBlank: true } as const satisfies HostIpcSchema;

export const MAKER_TASK_PROJECTIONS_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:auto-title',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{
      type: 'object',
      properties: {
        sessionId: { ...SESSION_ID, maxLength: 128 },
        text: { type: 'string' },
        agentKind: { type: 'string', enum: ['claude-code', 'codex', 'pi', 'acp'] },
        isUserText: { type: 'boolean', optional: true },
      },
    }],
    result: { type: 'object', properties: { applied: { type: 'boolean' }, done: { type: 'boolean' } } },
  },
  {
    channel: 'maker:session:commit-provisional',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [SESSION_ID],
    result: { type: 'object', properties: { committed: { type: 'boolean' } } },
  },
  {
    channel: 'maker:session:prewarm',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    // The desktop passes full CreateOpts; only the explicit Pi preparation uses
    // any of them. The adapter validates the fields it consumes.
    params: [SESSION_ID, { type: 'json' }],
    result: {
      type: 'object',
      properties: {
        accepted: { type: 'boolean' },
        piRuntimePrepared: { type: 'boolean', literal: true, optional: true },
        pendingRouteApplied: { type: 'boolean', literal: true, optional: true },
      },
    },
  },
  {
    channel: 'maker:session:turn-active',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [SESSION_ID],
    result: { type: 'object', properties: { inTurn: { type: 'boolean' } } },
  },
];
