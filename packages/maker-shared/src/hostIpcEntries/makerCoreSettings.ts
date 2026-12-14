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

const OUTBOUND_PROXY_BYPASS_READ_RESULT: HostIpcSchema = {
  type: 'object',
  properties: {
    defaultDomains: { type: 'string' },
    domains: { type: 'string' },
    isCustomized: { type: 'boolean' },
  },
};

const OUTBOUND_PROXY_BYPASS_WRITE_RESULT: HostIpcSchema = {
  type: 'object',
  properties: {
    defaultDomains: { type: 'string' },
    domains: { type: 'string' },
    effective: { type: 'string', enum: ['immediate'] },
    isCustomized: { type: 'boolean' },
  },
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
    channel: 'maker:outbound-proxy-bypass:get',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: OUTBOUND_PROXY_BYPASS_READ_RESULT,
  },
  {
    channel: 'maker:outbound-proxy-bypass:reset',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [],
    result: OUTBOUND_PROXY_BYPASS_WRITE_RESULT,
  },
  {
    channel: 'maker:outbound-proxy-bypass:set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', maxLength: 4096 }],
    result: OUTBOUND_PROXY_BYPASS_WRITE_RESULT,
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
