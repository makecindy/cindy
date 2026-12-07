import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const SETTINGS_WIRE_RESULT: HostIpcSchema = {
  type: 'object',
  properties: {
    defaultThresholdGiB: { type: 'number' },
    disabled: { type: 'boolean' },
    isCustomized: { type: 'boolean' },
    thresholdGiB: { type: 'number' },
  },
};

const STATUS_RESULT: HostIpcSchema = {
  type: 'object',
  properties: {
    databaseBytes: { type: 'number', nullable: true },
  },
};

/** Database size warning settings and measurement. Sorted by channel. */
export const DATABASE_SIZE_WARNING_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'database-size-warning:get-settings',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: SETTINGS_WIRE_RESULT,
  },
  {
    channel: 'database-size-warning:get-status',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: STATUS_RESULT,
  },
  {
    channel: 'database-size-warning:measure',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: STATUS_RESULT,
  },
  {
    channel: 'database-size-warning:reset-settings',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [],
    result: SETTINGS_WIRE_RESULT,
  },
  {
    channel: 'database-size-warning:set-settings',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [
      {
        type: 'object',
        properties: {
          disabled: { type: 'boolean', optional: true },
          thresholdGiB: { type: 'number', optional: true },
        },
      },
    ],
    result: SETTINGS_WIRE_RESULT,
  },
];
