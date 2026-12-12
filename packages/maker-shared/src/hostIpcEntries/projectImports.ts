import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const number = { type: 'number' } as const;
const boolean = { type: 'boolean' } as const;
const bounded = (maxLength: number) => ({ type: 'string', maxLength, nonBlank: true }) as const;
const choice = (...values: string[]) => ({ type: 'string', enum: values }) as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties }) as const;
const array = (items: HostIpcSchema, maxItems?: number) => ({ type: 'array', items, maxItems }) as const;
const optional = <T extends HostIpcSchema>(schema: T) => ({ ...schema, optional: true }) as const;
const nullable = <T extends HostIpcSchema>(schema: T) => ({ ...schema, nullable: true }) as const;

const read = { contractVersion: 1, audience: ['local'], access: 'read', sender: 'trusted-app-renderer' } as const;
const write = { ...read, access: 'write' } as const;

const projectDirectorySchema = object({
  path: text,
  access: choice('read', 'write'),
});

const projectCloneProgressSchema = object({
  phase: choice(
    'connecting',
    'enumerating',
    'counting',
    'compressing',
    'receiving',
    'resolving',
    'checkout',
    'filtering',
  ),
  percent: optional(number),
  done: optional(number),
  total: optional(number),
  bytes: optional(number),
  bytesText: optional(text),
  rateText: optional(text),
});

const projectImportJobSchema = object({
  id: text,
  name: text,
  icon: nullable(text),
  repositoryUrl: text,
  directory: text,
  explicitDirectory: optional(text),
  directories: optional(array(projectDirectorySchema)),
  notificationsMuted: optional(boolean),
  shallow: optional(boolean),
  status: choice('cloning', 'cancelling', 'completed', 'failed'),
  startedAt: number,
  updatedAt: number,
  finishedAt: optional(number),
  progress: optional(projectCloneProgressSchema),
  createdProjectKey: optional(text),
  errorCode: optional(
    choice(
      'stalled_timeout',
      'timeout',
      'auth_failed',
      'not_found',
      'network_error',
      'disk_full',
      'directory_not_empty',
      'cancelled',
      'unknown',
    ),
  ),
  errorDetail: optional(text),
});

const importActionInputSchema = object({
  importId: bounded(128),
  dataOwnerId: nullable(text),
  ownerGeneration: { type: 'number', integer: true },
});

const okResultSchema = object({ ok: boolean });

export const PROJECT_IMPORTS_IPC: readonly HostIpcEntry[] = [
  {
    ...write,
    channel: 'sidebar-settings:cancel-project-import',
    params: [importActionInputSchema],
    result: okResultSchema,
  },
  {
    ...write,
    channel: 'sidebar-settings:dismiss-project-import',
    params: [importActionInputSchema],
    result: okResultSchema,
  },
  {
    ...read,
    channel: 'sidebar-settings:list-project-imports',
    params: [],
    result: array(projectImportJobSchema),
  },
];
