import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const choice = (...values: string[]) => ({ type: 'string', enum: values }) as const;
const id = { type: 'string', maxLength: 64, nonBlank: true } as const;

const notice: HostIpcSchema = {
  type: 'object',
  properties: {
    id: text,
    service: text,
    engine: choice('codex', 'claude-code'),
    reason: choice('expired', 'required'),
    state: choice('needs-login', 'waiting', 'reopen-task'),
    action: choice('login', 'start-task', 'other-computer', 'none'),
    computer: { type: 'string', nullable: true },
    overSsh: { type: 'boolean' },
    loginFailed: { type: 'boolean' },
    sessionIds: { type: 'array', items: text },
  },
};

const local = {
  contractVersion: 1,
  audience: ['local'],
  sender: 'trusted-app-renderer',
  nativeOnly: true,
  documentScope: 'connection',
} as const;

export const ENGINE_MCP_AUTH_IPC = [
  {
    ...local,
    access: 'write',
    channel: 'engine-mcp-auth:dismiss',
    params: [{ type: 'object', properties: { id } }],
    result: { type: 'object', properties: { dismissed: { type: 'boolean' } } },
  },
  {
    ...local,
    access: 'read',
    channel: 'engine-mcp-auth:list',
    params: [],
    result: { type: 'object', properties: { notices: { type: 'array', items: notice } } },
  },
  {
    ...local,
    access: 'write',
    timeoutMs: 60_000,
    channel: 'engine-mcp-auth:login',
    params: [{
      type: 'object',
      properties: { id, sessionId: { type: 'string', maxLength: 512, nonBlank: true, optional: true } },
    }],
    result: {
      type: 'object',
      properties: { status: choice('opened', 'waiting', 'task-not-running', 'open-failed', 'unavailable') },
    },
  },
] as const satisfies readonly HostIpcEntry[];
