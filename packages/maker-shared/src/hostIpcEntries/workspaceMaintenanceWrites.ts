import type { HostIpcEntry } from '../hostIpcRegistry.js';

const write = {
  contractVersion: 1,
  audience: ['local'],
  sender: 'trusted-app-renderer',
  access: 'write',
  nativeOnly: true,
  documentScope: 'connection',
  awaitsAcceptedWork: true,
} as const;

const read = {
  contractVersion: 1,
  audience: ['local'],
  sender: 'trusted-app-renderer',
  access: 'read',
  nativeOnly: true,
  documentScope: 'connection',
} as const;

const text = { type: 'string' } as const;
const flag = { type: 'boolean' } as const;
const optionalText = { ...text, optional: true } as const;
const optionalFlag = { ...flag, optional: true } as const;
const nonBlankId = { ...text, nonBlank: true, maxLength: 128 } as const;
const buddyId = { ...text, nonBlank: true, maxLength: 200 } as const;

const workspaceMigrationStatus = {
  type: 'object',
  properties: {
    botId: buddyId,
    source: text,
    currentTarget: optionalText,
    workspaceAvailable: flag,
    startupWarning: optionalText,
    phase: {
      ...text,
      enum: [
        'none',
        'pending',
        'copying',
        'prepared',
        'switching',
        'linked',
        'completed',
        'failed',
        'cancelled',
      ],
    },
    target: optionalText,
    error: optionalText,
    backupRemaining: optionalFlag,
    backup: optionalText,
    canSchedule: flag,
  },
} as const;

const workspaceScheduleInput = {
  type: 'object',
  properties: {
    botId: buddyId,
    grantId: nonBlankId,
    restartNow: flag,
  },
} as const;

const restartAttempt = { ...nonBlankId, optional: true } as const;

const workspaceScheduleResult = {
  type: 'object',
  properties: {
    status: workspaceMigrationStatus,
    relaunching: flag,
    restartAttempt,
  },
} as const;

const workspaceRestartResult = {
  type: 'object',
  properties: {
    relaunching: flag,
    restartAttempt,
  },
} as const;

export const WORKSPACE_MAINTENANCE_WRITES_IPC: readonly HostIpcEntry[] = [
  {
    ...write,
    channel: 'local-db:bots:workspace-migration:restart',
    timeoutMs: 60_000,
    params: [buddyId],
    result: workspaceRestartResult,
  },
  {
    ...read,
    channel: 'local-db:bots:workspace-migration:restart-outcome',
    timeoutMs: 120_000,
    params: [nonBlankId],
    result: { type: 'object', properties: { outcome: { ...text, enum: ['accepted', 'refused'] } } },
  },
  {
    ...write,
    channel: 'local-db:bots:workspace-migration:schedule',
    timeoutMs: 120_000,
    params: [workspaceScheduleInput],
    result: workspaceScheduleResult,
  },
];
