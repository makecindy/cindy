import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const base = {
  contractVersion: 1,
  audience: ['local'],
  access: 'write',
  sender: 'trusted-app-renderer',
  nativeOnly: true,
  documentScope: 'connection',
} as const;

const interactive = {
  ...base,
  timeoutMs: 9 * 60_000 + 30_000,
  awaitsAcceptedWork: true,
} as const;

const requestId: HostIpcSchema = { type: 'string', nonBlank: true, maxLength: 128 };
const instanceId: HostIpcSchema = { type: 'string', nonBlank: true, maxLength: 256 };
const flag: HostIpcSchema = { type: 'boolean' };

const modelRoute: HostIpcSchema = {
  type: 'object',
  nullable: true,
  optional: true,
  properties: {
    agentDeviceId: { type: 'string', nonBlank: true, maxLength: 256, optional: true },
    modelGroup: { type: 'string', nonBlank: true, maxLength: 256, optional: true },
    agentKind: { type: 'string', enum: ['cc', 'codex', 'pi', 'acp'] },
    providerId: { type: 'string', nonBlank: true, maxLength: 256 },
    model: { type: 'string', nonBlank: true, maxLength: 256 },
    effort: { type: 'string', maxLength: 64, optional: true },
    fastMode: {
      type: 'oneOf',
      optional: true,
      variants: [
        { type: 'boolean' },
        { type: 'string', enum: ['ultrafast'] },
      ],
    },
  },
};

const decisionChoice: HostIpcSchema = {
  type: 'oneOf',
  optional: true,
  variants: [
    {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['model'] },
        model: { type: 'string', nonBlank: true, maxLength: 256 },
        providerId: { type: 'string', nonBlank: true, maxLength: 256 },
        agentDeviceId: { type: 'string', nonBlank: true, maxLength: 256, optional: true },
      },
    },
    {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['extra'] },
        id: { type: 'string', nonBlank: true, maxLength: 128 },
      },
    },
  ],
};

export const WAVE4_PLUGIN_CONFIRMATIONS_IPC = [
  {
    ...base,
    channel: 'forge-oidc-install:resolve-confirm',
    params: [{
      type: 'object',
      properties: {
        requestId,
        confirmed: flag,
      },
    }],
    result: { type: 'object', properties: { handled: flag } },
  },
  {
    ...base,
    channel: 'ghosts:form:resolve',
    params: [{
      type: 'object',
      properties: {
        requestId,
        answer: { type: 'json' },
      },
    }],
    result: { type: 'object', properties: { handled: flag } },
  },
  {
    ...base,
    channel: 'ghosts:model-picker:resolve',
    params: [{
      type: 'object',
      properties: {
        requestId,
        route: modelRoute,
        cleared: { type: 'boolean', optional: true },
        decisionChoice,
      },
    }],
    result: { type: 'object', properties: { handled: flag, accepted: flag } },
  },
  {
    ...interactive,
    channel: 'ghosts:request-task-approval',
    params: [
      instanceId,
      { type: 'string', enum: ['observe', 'companions', 'checks'], optional: true },
    ],
    result: { type: 'object', properties: { granted: flag } },
  },
  {
    ...interactive,
    channel: 'ghosts:request-ui-approval',
    params: [instanceId],
    result: {
      type: 'object',
      properties: {
        granted: flag,
        state: { type: 'string', enum: ['unavailable', 'declined', 'enabled', 'pending'] },
      },
    },
  },
] as const satisfies readonly HostIpcEntry[];
