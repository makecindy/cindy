/**
 * Registry entries for built-in plugin policy & inline setup submission channels:
 * - `maker:plugin-setup:submit-inline`
 * - `maker:plugins:clear-enabled`
 * - `maker:plugins:clear-project-enabled`
 * - `maker:plugins:get-state`
 * - `maker:plugins:list`
 * - `maker:plugins:set-enabled`
 * - `maker:plugins:set-project-enabled`
 * Sorted by channel name.
 */

import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const PROJECT_OVERRIDE: HostIpcSchema = {
  type: 'object',
  optional: true,
  nullable: true,
  properties: {
    enabled: { type: 'boolean' },
    workingDir: { type: 'string' },
  },
};

const SIMPLE_OVERRIDE: HostIpcSchema = {
  type: 'object',
  optional: true,
  nullable: true,
  properties: {
    enabled: { type: 'boolean' },
  },
};

const CODEX_MCP_REFRESH_RESULT: HostIpcSchema = {
  type: 'object',
  properties: {
    codexMcpRefreshed: { type: 'boolean' },
  },
};

const PLUGIN_LIST_ITEM: HostIpcSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    description: { type: 'string' },
    source: { type: 'string', enum: ['builtin', 'hub', 'local'] },
    essential: { type: 'boolean' },
    effectiveEnabled: { type: 'boolean' },
    productDefaultEnabled: { type: 'boolean' },
    projectOverride: PROJECT_OVERRIDE,
    userOverride: SIMPLE_OVERRIDE,
    globalOverride: SIMPLE_OVERRIDE,
    available: { type: 'boolean', optional: true },
  },
};

const BOT_TOOLSET_CONTEXT: HostIpcSchema = {
  type: 'object',
  optional: true,
  properties: {
    botId: { type: 'string', nonBlank: true, maxLength: 256 },
    agentKind: { type: 'string', enum: ['claude-code', 'codex', 'pi'] },
    remoteHostId: { type: 'string', maxLength: 256, optional: true, nullable: true },
  },
};

export const MAKER_PLUGINS_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:plugin-setup:submit-inline',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [
      {
        type: 'object',
        properties: {
          requestId: { type: 'string', nonBlank: true, maxLength: 256 },
          actionId: { type: 'string', nonBlank: true, maxLength: 256 },
          expectedRevision: { type: 'number', integer: true },
          value: { type: 'string', maxLength: 8192 },
        },
      },
    ],
    result: { type: 'void' },
  },
  {
    channel: 'maker:plugins:clear-enabled',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', maxLength: 256 }],
    result: CODEX_MCP_REFRESH_RESULT,
  },
  {
    channel: 'maker:plugins:clear-project-enabled',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [
      { type: 'string', maxLength: 4096 },
      { type: 'string', maxLength: 256 },
    ],
    result: { type: 'void' },
  },
  {
    channel: 'maker:plugins:get-state',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [
      { type: 'string', maxLength: 256 },
      { type: 'string', maxLength: 4096, optional: true, nullable: true },
      { type: 'string', maxLength: 64, optional: true, nullable: true },
    ],
    result: {
      type: 'object',
      properties: {
        effectiveEnabled: { type: 'boolean' },
        productDefaultEnabled: { type: 'boolean' },
        projectOverride: PROJECT_OVERRIDE,
        userOverride: SIMPLE_OVERRIDE,
        globalOverride: SIMPLE_OVERRIDE,
        collabWorkspaceKind: { type: 'string', enum: ['project', 'dialogue'], optional: true },
      },
    },
  },
  {
    channel: 'maker:plugins:list',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [
      { type: 'string', maxLength: 4096, optional: true, nullable: true },
      { type: 'boolean', optional: true, nullable: true },
      BOT_TOOLSET_CONTEXT,
    ],
    result: {
      type: 'array',
      items: PLUGIN_LIST_ITEM,
    },
  },
  {
    channel: 'maker:plugins:set-enabled',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [
      { type: 'string', maxLength: 256 },
      { type: 'boolean' },
    ],
    result: CODEX_MCP_REFRESH_RESULT,
  },
  {
    channel: 'maker:plugins:set-project-enabled',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [
      { type: 'string', maxLength: 4096 },
      { type: 'string', maxLength: 256 },
      { type: 'boolean' },
    ],
    result: { type: 'void' },
  },
];
