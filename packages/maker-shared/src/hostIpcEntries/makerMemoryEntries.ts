import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const str = { type: 'string' } as const;
const optionalStr = { type: 'string', optional: true } as const;
const nullableStr = { type: 'string', nullable: true } as const;
const scopeKey = { type: 'string', nonBlank: true, maxLength: 4096 } as const;
const filename = { type: 'string', nonBlank: true, maxLength: 256 } as const;
const updatedAt = { type: 'string', maxLength: 128 } as const;
const memoryType = { type: 'string', enum: ['user', 'feedback', 'project', 'reference'] } as const;
const read = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', access: 'read' } as const;
const write = { ...read, access: 'write' } as const;

const scopeSummary: HostIpcSchema = {
  type: 'object',
  properties: {
    scopeKey: str,
    kind: { type: 'string', enum: ['user', 'project'] },
    count: { type: 'number', integer: true },
    name: optionalStr,
    path: optionalStr,
    host: optionalStr,
  },
};

const entrySummary: HostIpcSchema = {
  type: 'object',
  properties: {
    filename: str,
    type: memoryType,
    title: str,
    preview: str,
    updatedAt: str,
  },
};

const entryDetail: HostIpcSchema = {
  type: 'object',
  properties: {
    filename: str,
    type: memoryType,
    title: str,
    body: str,
    updatedAt: str,
  },
};

const sharingResult: HostIpcSchema = {
  type: 'object',
  properties: { approved: { type: 'array', items: str } },
};

const taskLocation: HostIpcSchema = {
  type: 'object',
  optional: true,
  nullable: true,
  properties: {
    workingDir: { type: 'string', nonBlank: true, maxLength: 4096 },
    remoteHostId: { type: 'string', maxLength: 256, optional: true, nullable: true },
  },
};

export const MAKER_MEMORY_ENTRIES_IPC: readonly HostIpcEntry[] = [
  {
    ...write,
    channel: 'maker:memory-entries:delete',
    params: [{
      type: 'object',
      properties: { scopeKey, filename, expectedUpdatedAt: updatedAt },
    }],
    result: { type: 'void' },
  },
  {
    ...read,
    channel: 'maker:memory-entries:list',
    params: [scopeKey, { type: 'string', maxLength: 200, optional: true, nullable: true }],
    result: { type: 'array', items: entrySummary },
  },
  {
    ...read,
    channel: 'maker:memory-entries:read',
    params: [scopeKey, filename],
    result: entryDetail,
  },
  {
    ...read,
    channel: 'maker:memory-entries:scopes',
    params: [taskLocation],
    result: {
      type: 'object',
      properties: {
        scopes: { type: 'array', items: scopeSummary },
        taskScopeKey: nullableStr,
      },
    },
  },
  {
    ...write,
    channel: 'maker:memory-entries:set-sharing',
    params: [{
      type: 'object',
      properties: { filename, expectedUpdatedAt: updatedAt, shared: { type: 'boolean' } },
    }],
    result: sharingResult,
  },
  {
    ...read,
    channel: 'maker:memory-entries:sharing',
    params: [],
    result: sharingResult,
  },
  {
    ...write,
    channel: 'maker:memory-entries:update',
    params: [{
      type: 'object',
      properties: {
        scopeKey,
        filename,
        title: { type: 'string', maxLength: 1024 },
        body: { type: 'string', maxLength: 65536 },
        expectedUpdatedAt: updatedAt,
      },
    }],
    result: entryDetail,
  },
];
