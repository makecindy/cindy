/**
 * Registry entries for agent CLI resource governance:
 * - `maker:agent-resource-settings:get`
 * - `maker:agent-resource-settings:reset`
 * - `maker:agent-resource-settings:set`
 * Sorted by channel name.
 */

import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const AGENT_RESOURCE_VALUES: HostIpcSchema = {
  type: 'object',
  properties: {
    maxConcurrentCommands: { type: 'number', integer: true },
    processPriority: { type: 'string', enum: ['normal', 'low', 'lowest'] },
    capToolchainThreads: { type: 'boolean' },
  },
};

const AGENT_RESOURCE_WIRE: HostIpcSchema = {
  type: 'object',
  properties: {
    maxConcurrentCommands: { type: 'number', integer: true },
    processPriority: { type: 'string', enum: ['normal', 'low', 'lowest'] },
    capToolchainThreads: { type: 'boolean' },
    isCustomized: { type: 'boolean' },
    customizedKeys: { type: 'array', items: { type: 'string', maxLength: 64 }, maxItems: 8 },
    defaults: AGENT_RESOURCE_VALUES,
  },
};

export const MAKER_AGENT_RESOURCE_SETTINGS_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:agent-resource-settings:get',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: AGENT_RESOURCE_WIRE,
  },
  {
    channel: 'maker:agent-resource-settings:reset',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [],
    result: AGENT_RESOURCE_WIRE,
  },
  {
    channel: 'maker:agent-resource-settings:set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [
      {
        type: 'object',
        properties: {
          key: { type: 'string', enum: ['maxConcurrentCommands', 'processPriority', 'capToolchainThreads'] },
          value: {
            type: 'oneOf',
            variants: [{ type: 'number' }, { type: 'string' }, { type: 'boolean' }],
          },
        },
      },
    ],
    result: AGENT_RESOURCE_WIRE,
  },
];
