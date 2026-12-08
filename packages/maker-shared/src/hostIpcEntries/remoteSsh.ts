import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const PARAM: HostIpcSchema = { type: 'object', properties: {
  id: { type: 'string', nonBlank: true, maxLength: 255 },
} };
const RESULT: HostIpcSchema = { type: 'object', properties: {
  host: { type: 'object', nullable: true, properties: {
    config: { type: 'object', properties: {
      id: { type: 'string' },
      hostname: { type: 'string' },
      port: { type: 'number', integer: true },
      user: { type: 'string' },
      authMethod: { type: 'string', enum: ['agent', 'key'] },
      identityFileConfigured: { type: 'boolean' },
      source: { type: 'string', enum: ['ssh-config', 'manual'] },
      managedByCindy: { type: 'boolean' },
    } },
    status: { type: 'string', enum: ['disconnected', 'connecting', 'authenticating', 'ready', 'reconnecting', 'failed'] },
    statusChangedAt: { type: 'number' },
    lastAuthLabel: { type: 'string', optional: true },
  } },
} };

const CODEX_EFFORT_VALUES = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
const CODEX_EFFORT: HostIpcSchema = { type: 'string', enum: CODEX_EFFORT_VALUES };
const CODEX_EFFORTS: HostIpcSchema = { type: 'array', items: CODEX_EFFORT };
const CODEX_MODEL: HostIpcSchema = { type: 'object', properties: {
  id: { type: 'string' },
  name: { type: 'string' },
  group: { type: 'string', enum: ['gpt'] },
  sortOrder: { type: 'number', integer: true },
  description: { type: 'string', optional: true },
  contextWindow: { type: 'number', integer: true },
  efforts: CODEX_EFFORTS,
  defaultEffort: { ...CODEX_EFFORT, nullable: true },
  status: { type: 'string', enum: ['active'] },
  defaultEnabled: { type: 'boolean', literal: true },
  supportsFastMode: { type: 'boolean', optional: true },
  supportsUltrafastMode: { type: 'boolean' },
  effortDisplayNames: { type: 'object', optional: true, properties: { xhigh: { type: 'string' } } },
  discoveredMetadata: { type: 'object', properties: {
    name: { type: 'string', optional: true },
    description: { type: 'string', optional: true },
    efforts: { ...CODEX_EFFORTS, optional: true },
    defaultEffort: { type: 'string', enum: ['minimal', ...CODEX_EFFORT_VALUES], optional: true, nullable: true },
    supportsFastMode: { type: 'boolean', optional: true },
  } },
} };
const CODEX_PROVIDER: HostIpcSchema = { type: 'object', properties: {
  id: { type: 'string', enum: ['openai'] },
  name: { type: 'string' },
  source: { type: 'string', enum: ['builtin'] },
  connected: { type: 'boolean', literal: true },
  agents: { type: 'array', items: { type: 'string', enum: ['codex'] } },
  auth: { type: 'object', properties: {
    method: { type: 'string', enum: ['oauth'] },
    native: { type: 'string', enum: ['codex'] },
  } },
  routing: { type: 'object', properties: { codex: { type: 'object', properties: {
    upstream: { type: 'string' },
    authStrategy: { type: 'string', enum: ['oauth-passthrough'] },
  } } } },
  models: { type: 'object', properties: { codex: { type: 'array', items: CODEX_MODEL } } },
} };

export const REMOTE_SSH_IPC: readonly HostIpcEntry[] = [
  { channel: 'maker:remote-ssh:connect', contractVersion: 1, audience: ['local'], access: 'write',
    sender: 'trusted-app-renderer', params: [PARAM], result: RESULT,
    timeoutMs: 245_000, awaitsAcceptedWork: true },
  { channel: 'maker:remote-ssh:disconnect', contractVersion: 1, audience: ['local'], access: 'write',
    sender: 'trusted-app-renderer', params: [PARAM], result: RESULT },
  { channel: 'maker:remote-ssh:install-agent', contractVersion: 1, audience: ['local'], access: 'write',
    sender: 'trusted-app-renderer', params: [{ type: 'object', properties: {
      ...PARAM.properties, agentKind: { type: 'string', enum: ['codex'] },
    } }], result: { type: 'object', properties: {
      ok: { type: 'boolean', literal: true },
      result: { type: 'object', properties: {
        agentKind: { type: 'string', enum: ['codex'] },
        ready: { type: 'boolean', literal: true },
        installed: { type: 'boolean', literal: true },
        installedVersion: { type: 'string' },
        nodeReady: { type: 'boolean', literal: false },
        nodeVersion: { type: 'string', nullable: true },
        installDir: { type: 'string', maxLength: 0 },
        binaryPath: { type: 'string', nullable: true },
        error: { type: 'string', nullable: true },
      } },
    } }, timeoutMs: 570_000, awaitsAcceptedWork: true },
  { channel: 'maker:remote-ssh:list-codex-models', contractVersion: 1, audience: ['local'], access: 'write',
    sender: 'trusted-app-renderer', params: [PARAM], result: { type: 'array', items: CODEX_PROVIDER },
    timeoutMs: 60_000 },
  { channel: 'maker:remote-ssh:prepare-codex-daemon', contractVersion: 1, audience: ['local'], access: 'write',
    sender: 'trusted-app-renderer', params: [PARAM],
    result: { type: 'object', properties: { ready: { type: 'boolean', literal: true } } },
    timeoutMs: 330_000, awaitsAcceptedWork: true },
];

export const SET_SSH_AUTO_CONNECT = 'maker:remote-ssh:set-auto-connect';
export const UPDATE_SSH_PREFERENCES = 'maker:remote-ssh:update-preferences';

const AUTO_CONNECT: HostIpcSchema = { type: 'boolean' };
const SAVED_PREFERENCES: HostIpcSchema = {
  type: 'object', properties: {
    displayName: { type: 'string', optional: true },
    autoConnect: AUTO_CONNECT,
    agentProxy: { type: 'oneOf', optional: true, variants: [
      { type: 'object', properties: {
        enabled: { type: 'boolean' }, mode: { type: 'string', enum: ['env'] },
        proxyUrl: { type: 'string' },
      } },
      { type: 'object', properties: {
        enabled: { type: 'boolean' }, mode: { type: 'string', enum: ['tunnel'] },
        localHost: { type: 'string' }, localPort: { type: 'number', integer: true },
        remotePort: { type: 'number', integer: true },
      } },
    ] },
  },
};

export const CLOSED_REMOTE_SSH_PREFERENCES_IPC: readonly HostIpcEntry[] = [
  { channel: SET_SSH_AUTO_CONNECT, contractVersion: 1, audience: ['local'], access: 'write',
    sender: 'trusted-app-renderer', awaitsAcceptedWork: true,
    params: [{ type: 'object', properties: { ...PARAM.properties, autoConnect: AUTO_CONNECT } }],
    result: { type: 'object', properties: { ok: { type: 'boolean', literal: true }, autoConnect: AUTO_CONNECT } } },
  { channel: UPDATE_SSH_PREFERENCES, contractVersion: 1, audience: ['local'], access: 'write',
    sender: 'trusted-app-renderer', awaitsAcceptedWork: true,
    params: [{ type: 'object', properties: { ...PARAM.properties,
      displayName: { type: 'string', maxLength: 512, optional: true },
      agentProxy: { type: 'object', optional: true, nullable: true, properties: {
        enabled: { type: 'boolean' }, mode: { type: 'string', enum: ['tunnel', 'env'], optional: true },
        localHost: { type: 'string', maxLength: 255, optional: true },
        localPort: { type: 'number', integer: true, optional: true },
        remotePort: { type: 'number', integer: true, optional: true },
        proxyUrl: { type: 'string', maxLength: 4096, optional: true },
      } },
    } }],
    result: SAVED_PREFERENCES },
];
