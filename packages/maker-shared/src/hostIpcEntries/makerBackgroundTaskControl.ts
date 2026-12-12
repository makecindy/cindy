import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text: HostIpcSchema = { type: 'string' };
const id: HostIpcSchema = { type: 'string', nonBlank: true };
const flag: HostIpcSchema = { type: 'boolean' };
const count: HostIpcSchema = { type: 'number' };

export const MAKER_BACKGROUND_TASK_CONTROL_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:agent-task:stop',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [id, id],
    result: { type: 'object', properties: { ok: flag } },
  },
  {
    channel: 'maker:background-task:output-tail',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [text, text],
    result: {
      type: 'oneOf',
      variants: [
        {
          type: 'object',
          properties: { ok: { ...flag, literal: true }, text, size: count, ageMs: count, truncated: flag },
        },
        {
          type: 'object',
          properties: {
            ok: { ...flag, literal: false },
            reason: { type: 'string', enum: ['forbidden', 'not_found', 'read_failed', 'unavailable'] },
          },
        },
      ],
    },
  },
  {
    channel: 'maker:get-workflow-progress',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [text, text],
    result: { type: 'json', nullable: true },
  },
  {
    channel: 'maker:pi-subagent:control',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{
      type: 'object',
      properties: {
        sessionId: id,
        taskId: id,
        action: { type: 'string', enum: ['stop', 'steer', 'follow_up', 'resume'] },
        message: { ...text, optional: true },
        childId: { ...text, optional: true },
      },
    }],
    result: { type: 'object', properties: { ok: flag, controlled: { type: 'number', integer: true } } },
  },
];
