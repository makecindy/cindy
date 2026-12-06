/**
 * Registry entry for the subscription-pool quota query:
 * - `maker:subscription-pool:quota`
 * The result carries exactly one of the three branches the handler answers:
 * scheduling, per-model availability, or pool usage.
 */

import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const QUOTA_RESULT: HostIpcSchema = {
  type: 'object',
  properties: {
    providerId: { type: 'string', maxLength: 256 },
    model: { type: 'string', maxLength: 512, optional: true },
    scheduling: { type: 'json', optional: true, nullable: true },
    available: { type: 'boolean', optional: true, nullable: true },
    pooled: { type: 'boolean', optional: true },
    usage: { type: 'json', optional: true, nullable: true },
    schedulingVersion: { type: 'number', optional: true },
  },
};

export const MAKER_SUBSCRIPTION_POOL_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:subscription-pool:quota',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [
      { type: 'string', nonBlank: true, maxLength: 256 },
      { type: 'string', maxLength: 512, optional: true },
      { type: 'json', optional: true, nullable: true },
    ],
    result: QUOTA_RESULT,
  },
];
