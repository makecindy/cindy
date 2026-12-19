import type { HostIpcEntry } from '../hostIpcRegistry.js';

const read = {
  contractVersion: 1,
  audience: ['local'],
  sender: 'trusted-app-renderer',
  access: 'read',
  nativeOnly: true,
  documentScope: 'connection',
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

export const DATABASE_MAINTENANCE_IPC: readonly HostIpcEntry[] = [
  {
    ...read,
    channel: 'local-db:maintenance:scan',
    timeoutMs: 270_000,
    params: [scanInput],
    result: scanResult,
  },
];
