import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const limit: HostIpcSchema = { type: 'number', integer: true, nullable: true };
const text: HostIpcSchema = { type: 'string' };

export const MAKER_GOAL_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:goal:get-status',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [text],
    result: {
      type: 'object', nullable: true,
      properties: {
        sessionId: text, objective: text, status: text,
        turnsUsed: { type: 'number' }, tokensUsed: { type: 'number' },
        maxTurns: limit, noProgressLimit: limit, budgetTokens: limit,
        usageResetAt: { type: 'number', nullable: true },
        startedAt: { type: 'number' }, lastReason: { ...text, nullable: true },
        waitingSince: { type: 'number', nullable: true, optional: true },
      },
    },
  },
  {
    channel: 'maker:goal:set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{
      type: 'object',
      properties: {
        sessionId: text,
        objective: text,
        limits: {
          type: 'object', optional: true,
          properties: { maxTurns: limit, budgetTokens: limit, noProgressLimit: limit },
        },
      },
    }],
    result: { type: 'object', properties: { ok: { type: 'boolean' } } },
  },
];
