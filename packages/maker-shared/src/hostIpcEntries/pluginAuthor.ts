/**
 * Registry entries for organization plugin-author management and the
 * colleague/department picker:
 * - `plugin-author:add-maintainer`
 * - `plugin-author:cancel-review`
 * - `plugin-author:department-members`
 * - `plugin-author:departments`
 * - `plugin-author:list-plugins`
 * - `plugin-author:lookup-colleagues`
 * - `plugin-author:maintainers`
 * - `plugin-author:plugin`
 * - `plugin-author:releases`
 * - `plugin-author:remove-maintainer`
 * - `plugin-author:search-colleagues`
 * - `plugin-author:update-plugin`
 * Sorted by channel name. Results are the server's authoring payloads; the
 * shared handlers keep the same redacted error mapping as the Desktop adapter.
 */

import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const RESOURCE_ID: HostIpcSchema = { type: 'string', nonBlank: true, maxLength: 256 };
const JSON_RESULT: HostIpcSchema = { type: 'json' };

const VISIBILITY_AUDIENCE: HostIpcSchema = {
  type: 'object',
  properties: {
    type: { type: 'string', enum: ['all', 'matchAny'] },
    membershipIds: { type: 'array', items: { type: 'string', maxLength: 256 }, maxItems: 1000, optional: true },
    departmentIds: { type: 'array', items: { type: 'string', maxLength: 191 }, maxItems: 500, optional: true },
    emails: { type: 'array', items: { type: 'string', maxLength: 320 }, maxItems: 1000, optional: true },
    roles: { type: 'array', items: { type: 'string', maxLength: 128 }, maxItems: 200, optional: true },
  },
};

const PLUGIN_UPDATE: HostIpcSchema = {
  type: 'object',
  properties: {
    visibilityAudience: { ...VISIBILITY_AUDIENCE, optional: true },
    status: { type: 'string', enum: ['active', 'disabled'], optional: true },
  },
};

export const PLUGIN_AUTHOR_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'plugin-author:add-maintainer',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [
      {
        type: 'object',
        properties: {
          pluginId: RESOURCE_ID,
          membershipId: { type: 'string', nonBlank: true, maxLength: 191 },
        },
      },
    ],
    result: JSON_RESULT,
  },
  {
    channel: 'plugin-author:cancel-review',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [
      {
        type: 'object',
        properties: { pluginId: RESOURCE_ID, releaseId: RESOURCE_ID },
      },
    ],
    result: { type: 'void' },
  },
  {
    channel: 'plugin-author:department-members',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [
      {
        type: 'object',
        properties: {
          departmentId: { type: 'string', nonBlank: true, maxLength: 191 },
          page: { type: 'number', integer: true },
        },
      },
    ],
    result: JSON_RESULT,
  },
  {
    channel: 'plugin-author:departments',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: JSON_RESULT,
  },
  {
    channel: 'plugin-author:list-plugins',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', maxLength: 4096, optional: true, nullable: true }],
    result: JSON_RESULT,
  },
  {
    channel: 'plugin-author:lookup-colleagues',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [
      { type: 'array', items: { type: 'string', nonBlank: true, maxLength: 128 }, maxItems: 500 },
    ],
    result: JSON_RESULT,
  },
  {
    channel: 'plugin-author:maintainers',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [RESOURCE_ID],
    result: JSON_RESULT,
  },
  {
    channel: 'plugin-author:plugin',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [RESOURCE_ID],
    result: JSON_RESULT,
  },
  {
    channel: 'plugin-author:releases',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [
      {
        type: 'object',
        properties: {
          pluginId: RESOURCE_ID,
          cursor: { type: 'string', nonBlank: true, maxLength: 4096, optional: true },
        },
      },
    ],
    result: JSON_RESULT,
  },
  {
    channel: 'plugin-author:remove-maintainer',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [
      {
        type: 'object',
        properties: { pluginId: RESOURCE_ID, authorizationId: RESOURCE_ID },
      },
    ],
    result: { type: 'void' },
  },
  {
    channel: 'plugin-author:search-colleagues',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', nonBlank: true, maxLength: 254 }],
    result: JSON_RESULT,
  },
  {
    channel: 'plugin-author:update-plugin',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [
      {
        type: 'object',
        properties: { pluginId: RESOURCE_ID, update: PLUGIN_UPDATE },
      },
    ],
    result: JSON_RESULT,
  },
];
