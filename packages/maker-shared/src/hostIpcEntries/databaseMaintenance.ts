import type { HostIpcEntry } from '../hostIpcRegistry.js';

const read = {
  contractVersion: 1,
  audience: ['local'],
  sender: 'trusted-app-renderer',
  access: 'read',
  nativeOnly: true,
  documentScope: 'connection',
} as const;
const write = {
  ...read,
  access: 'write',
  awaitsAcceptedWork: true,
} as const;
const text = { type: 'string' } as const;
const number = { type: 'number' } as const;
const nullableNumber = { ...number, nullable: true } as const;
const count = { ...number, integer: true } as const;
const flag = { type: 'boolean' } as const;

const archiveAge = {
  type: 'oneOf',
  variants: [count, { ...text, enum: ['7-days'] }],
} as const;

const scanInput = {
  type: 'object',
  properties: {
    archiveAgeMonths: archiveAge,
    includeActiveTasks: { ...flag, optional: true },
  },
} as const;

const scanResult = {
  type: 'object',
  properties: {
    scanId: { ...text, nonBlank: true, maxLength: 128 },
    archiveAgeMonths: archiveAge,
    includeActiveTasks: flag,
    scannedAt: number,
    archivedBeforeMs: number,
    activeTaskCount: count,
    deletedTaskCount: count,
    archivedTaskCount: count,
    messageCount: count,
    estimatedMessageBytes: number,
    auxReclaimableCount: { ...count, optional: true },
    auxReclaimableBytes: { ...number, optional: true },
    databaseBytes: number,
    temporaryBytesRequired: number,
    databaseVolumeFreeBytes: nullableNumber,
  },
} as const;

const scheduleInput = {
  type: 'object',
  properties: {
    scanId: { ...text, nonBlank: true, maxLength: 128 },
    backupEnabled: flag,
    backupDirectoryGrantId: { ...text, nonBlank: true, maxLength: 128, optional: true },
  },
} as const;

const backupDirectorySelection = {
  type: 'object',
  properties: {
    selected: flag,
    grantId: { ...text, nonBlank: true, maxLength: 128, optional: true },
    displayPath: { ...text, nonBlank: true, maxLength: 4096, optional: true },
  },
} as const;

export const DATABASE_MAINTENANCE_IPC: readonly HostIpcEntry[] = [
  {
    ...write,
    channel: 'local-db:maintenance:cancel-startup',
    timeoutMs: 60_000,
    params: [],
    result: { type: 'object', properties: { cancelled: flag } },
  },
  {
    ...write,
    channel: 'local-db:maintenance:choose-backup-directory',
    timeoutMs: 300_000,
    params: [],
    result: backupDirectorySelection,
  },
  {
    ...read,
    channel: 'local-db:maintenance:restart-outcome',
    timeoutMs: 120_000,
    params: [{ ...text, nonBlank: true, maxLength: 128 }],
    result: { type: 'object', properties: { outcome: { ...text, enum: ['accepted', 'refused'] } } },
  },
  {
    ...read,
    channel: 'local-db:maintenance:scan',
    timeoutMs: 270_000,
    params: [scanInput],
    result: scanResult,
  },
  {
    ...write,
    channel: 'local-db:maintenance:schedule',
    timeoutMs: 120_000,
    params: [scheduleInput],
    result: {
      type: 'object',
      properties: { scheduled: flag, restartAttempt: { ...text, nonBlank: true, maxLength: 128, optional: true } },
    },
  },
];
