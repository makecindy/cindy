import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const SESSION_ID: HostIpcSchema = { type: 'string' };
const flag: HostIpcSchema = { type: 'boolean' };

export const MAKER_SESSION_STOP_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:abort-session',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [SESSION_ID],
    result: { type: 'void' },
  },
  {
    channel: 'maker:any-session-in-turn',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: flag,
  },
  {
    channel: 'maker:close-session',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [SESSION_ID, {
      type: 'object',
      optional: true,
      properties: { preserveWorkspace: { ...flag, optional: true }, onlyIfIdle: { ...flag, optional: true } },
    }],
    result: { type: 'void' },
  },
  {
    channel: 'maker:session-background-tasks:stop',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [SESSION_ID],
    result: { type: 'object', properties: { ok: { ...flag, literal: true } } },
  },
  {
    channel: 'maker:session:discard-provisional',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', nonBlank: true }],
    result: { type: 'object', properties: { discarded: flag, remaining: flag } },
  },
];
