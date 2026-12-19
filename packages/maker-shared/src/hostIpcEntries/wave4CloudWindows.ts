import type { HostIpcEntry } from '../hostIpcRegistry.js';

const native = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer',
  nativeOnly: true, documentScope: 'connection' } as const;
const write = { ...native, access: 'write' } as const;
const read = { ...native, access: 'read' } as const;
const slow = { timeoutMs: 60_000 } as const;
const text = { type: 'string' } as const;
const uuid = { ...text, nonBlank: true, maxLength: 36 } as const;
const docId = { ...text, nonBlank: true, maxLength: 64 } as const;
const device = { ...text, nonBlank: true, maxLength: 160 } as const;
const int = { type: 'number', integer: true } as const;
const json = { type: 'json' } as const;
const none = { type: 'void' } as const;
const handle = { type: 'object', properties: { handle: uuid } } as const;
const results = { type: 'array', maxItems: 32, items: json } as const;
const loginTarget = { type: 'object', properties: {
  deviceId: device,
  name: { ...text, maxLength: 256, nullable: true },
  ordinal: { ...int, nullable: true },
} } as const;
const loginOpen = { type: 'object', properties: {
  generation: int,
  target: loginTarget,
  reused: { type: 'boolean' },
} } as const;
const loginWindowState = { type: 'object', properties: {
  generation: int,
  target: { ...loginTarget, nullable: true },
} } as const;
const loginView = { type: 'object', properties: {
  handle: uuid,
  state: json,
  complete: { type: 'boolean' },
  captchaChallengeUrl: { ...text, maxLength: 8192, optional: true },
  errorCode: { ...text, maxLength: 128, optional: true },
  retryAt: { type: 'number', optional: true },
} } as const;
const loginStep = { type: 'object', properties: {
  view: loginView,
  completed: { type: 'boolean' },
  openExternalUrl: { ...text, maxLength: 8192, optional: true },
} } as const;
const opened = { type: 'object', properties: {
  runtimeId: text, domains: { type: 'array', maxItems: 64, items: text },
  readBatch: { type: 'boolean', literal: true, optional: true }, managementV1: { type: 'boolean', literal: true, optional: true },
  resultWait: { type: 'boolean', literal: true, optional: true }, resourceCpuCores: { type: 'number', integer: true, optional: true },
  handle: text, instanceId: text, deviceId: text, ownerGeneration: { type: 'number', integer: true },
} } as const;

const upgradeOperation = { type: 'object', properties: {
  operationId: { ...text, maxLength: 128 },
  phase: { ...text, maxLength: 64 },
  active: { type: 'boolean' },
  updatedAtMs: { type: 'number' },
} } as const;

export const WAVE4_CLOUD_WINDOWS_IPC: readonly HostIpcEntry[] = [
  { ...write, channel: 'cloud-login-window:close',
    params: [{ type: 'object', properties: { generation: int, windowId: { ...docId, optional: true } } }], result: none },
  { ...write, ...slow, channel: 'cloud-login-window:dispatch',
    params: [{ type: 'object', properties: { generation: int, windowId: docId, handle: uuid, action: json } }], result: loginStep },
  { ...write, channel: 'cloud-login-window:end',
    params: [{ type: 'object', properties: { generation: int, windowId: docId, handle: uuid } }], result: none },
  { ...write, ...slow, channel: 'cloud-login-window:open',
    params: [{ type: 'object', properties: { deviceId: device, minGeneration: { ...int, optional: true } } }], result: loginOpen },
  { ...read, ...slow, channel: 'cloud-login-window:poll',
    params: [{ type: 'object', properties: { generation: int, windowId: docId, handle: uuid } }], result: loginStep },
  { ...write, channel: 'cloud-login-window:ready',
    params: [{ type: 'object', properties: { generation: int, windowId: docId } }], result: loginWindowState },
  { ...write, ...slow, channel: 'cloud-login-window:start',
    params: [{ type: 'object', properties: { generation: int, windowId: docId } }], result: loginView },
  { ...write, channel: 'cloud-settings-client:cancel-authorizations', params: [handle], result: none },
  { ...write, channel: 'cloud-settings-client:close', params: [handle], result: none },
  { ...write, channel: 'cloud-settings-client:instance-policy',
    params: [{ type: 'object', properties: { deviceId: device, change: json } }], result: json },
  { ...write, channel: 'cloud-settings-client:instance-power',
    params: [{ type: 'object', properties: { deviceId: device, action: { ...text, enum: ['wake', 'sleep'] } } }], result: none },
  { ...write, ...slow, channel: 'cloud-settings-client:instance-upgrade',
    params: [{ type: 'object', properties: { deviceId: device, requestId: uuid } }], result: upgradeOperation },
  { ...write, ...slow, channel: 'cloud-settings-client:manage',
    params: [{ type: 'object', properties: { handle: uuid, command: json } }], result: json },
  { ...write, channel: 'cloud-settings-client:open', params: [{ type: 'object', properties: { deviceId: device } }], result: opened },
  { ...read, ...slow, channel: 'cloud-settings-client:read',
    params: [{ type: 'object', properties: { handle: uuid, domains: { type: 'array', maxItems: 32, items: { ...text, maxLength: 128 } } } }],
    result: results },
  { ...read, ...slow, channel: 'cloud-settings-client:receipt',
    params: [{ type: 'object', properties: { handle: uuid, operationId: uuid } }], result: json },
  { ...write, ...slow, channel: 'cloud-settings-client:save',
    params: [{ type: 'object', properties: { handle: uuid, change: json } }], result: json },
];
