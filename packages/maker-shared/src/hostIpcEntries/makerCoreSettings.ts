import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const GIT_SAFETY_MODES = ['off', 'existing-git', 'all-projects'] as const;

const GIT_SAFETY_RESULT: HostIpcSchema = {
  type: 'object',
  properties: {
    autoInitProjectGit: { type: 'boolean' },
    autoSnapshotEnabled: { type: 'boolean' },
    defaultAutoSnapshotEnabled: { type: 'boolean' },
    defaultMode: { type: 'string', enum: GIT_SAFETY_MODES },
    isCustomized: { type: 'boolean' },
    mode: { type: 'string', enum: GIT_SAFETY_MODES },
  },
};

const TOGGLE_READ_RESULT: HostIpcSchema = {
  type: 'object',
  properties: {
    defaultEnabled: { type: 'boolean' },
    enabled: { type: 'boolean' },
    isCustomized: { type: 'boolean' },
  },
};

const TOGGLE_WRITE_RESULT: HostIpcSchema = {
  type: 'object',
  properties: {
    defaultEnabled: { type: 'boolean' },
    effective: { type: 'string', enum: ['immediate'] },
    enabled: { type: 'boolean' },
    isCustomized: { type: 'boolean' },
  },
};

const MEDIA_DOWNLOAD_SOURCES_RESULT: HostIpcSchema = {
  type: 'object',
  properties: { hosts: { type: 'array', items: { type: 'string' }, maxItems: 64 } },
};

export const MAKER_CORE_SETTINGS_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:git-safety:get',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: GIT_SAFETY_RESULT,
  },
  {
    channel: 'maker:git-safety:reset',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [],
    result: GIT_SAFETY_RESULT,
  },
  {
    channel: 'maker:git-safety:set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', enum: GIT_SAFETY_MODES }],
    result: GIT_SAFETY_RESULT,
  },
  {
    channel: 'maker:media-download-sources:add',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', nonBlank: true, maxLength: 4096 }],
    result: MEDIA_DOWNLOAD_SOURCES_RESULT,
  },
  {
    channel: 'maker:media-download-sources:get',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: MEDIA_DOWNLOAD_SOURCES_RESULT,
  },
  {
    channel: 'maker:media-download-sources:remove',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', nonBlank: true, maxLength: 253 }],
    result: MEDIA_DOWNLOAD_SOURCES_RESULT,
  },
  {
    channel: 'maker:session-runtime-fallback:get',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: TOGGLE_READ_RESULT,
  },
  {
    channel: 'maker:session-runtime-fallback:reset',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [],
    result: TOGGLE_WRITE_RESULT,
  },
  {
    channel: 'maker:session-runtime-fallback:set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ type: 'boolean' }],
    result: TOGGLE_WRITE_RESULT,
  },
  {
    channel: 'maker:silent-encrypted-retry:get',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: TOGGLE_READ_RESULT,
  },
  {
    channel: 'maker:silent-encrypted-retry:reset',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [],
    result: TOGGLE_WRITE_RESULT,
  },
  {
    channel: 'maker:silent-encrypted-retry:set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ type: 'boolean' }],
    result: TOGGLE_WRITE_RESULT,
  },
];
