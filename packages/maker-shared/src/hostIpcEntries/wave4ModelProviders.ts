import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const json = { type: 'json' } as const;
const id = { type: 'string', nonBlank: true, maxLength: 256 } as const;
const request = { ...id, maxLength: 100 };
const agent = { type: 'string', enum: ['claude-code', 'codex', 'pi'] } as const;
const endpoint = {
  agent, authMethod: { type: 'string', enum: ['apiKey', 'oauth', 'none'] },
  baseUrl: { ...id, maxLength: 4096 },
  wireProtocol: { type: 'string', optional: true, enum: ['openai-responses', 'openai-chat', 'anthropic-messages', 'google-generative-ai'] },
  apiKey: { type: 'string', nullable: true, optional: true, maxLength: 16384 },
  headers: { type: 'record', optional: true, maxKeyLength: 256, maxEntries: 64, values: { type: 'string', maxLength: 16384 } },
} as const;
const catalog = { ...endpoint,
  modelsUrl: { ...endpoint.baseUrl, nullable: true, optional: true },
  allowEmpty: { type: 'boolean', optional: true },
  redirect: { type: 'string', enum: ['error'], optional: true },
  catalogPresetId: { ...id, optional: true }, refreshBatch: { ...id, optional: true },
} as const;
const detection: HostIpcSchema = { type: 'oneOf', variants: [
  { type: 'object', properties: { requestId: request, cancel: { type: 'boolean', literal: true } } },
  { type: 'object', properties: { ...catalog, requestId: request, authMethod: { type: 'string', enum: ['apiKey', 'none'] } } },
] };
const connection: HostIpcSchema = { type: 'oneOf', variants: [
  { type: 'object', properties: { kind: { type: 'string', enum: ['cancel'] }, requestId: request } },
  { type: 'object', properties: { kind: { type: 'string', enum: ['saved'] }, requestId: { ...request, optional: true }, providerId: id, agent } },
  { type: 'object', properties: {
    kind: { type: 'string', enum: ['adhoc'] }, requestId: { ...request, optional: true },
    strategy: { type: 'string', optional: true, enum: ['auto'] },
    spec: { type: 'object', properties: { ...endpoint, modelId: { ...id, maxLength: 1024 },
      api: { ...id, optional: true }, catalogPresetId: { ...id, optional: true },
      requestPath: { type: 'string', optional: true } } },
  } },
] };
const text = { ...id, maxLength: 512 };
const optionalText = { ...text, optional: true };
const flag = { type: 'boolean', optional: true } as const;
const switchRequest = {
  type: 'object', properties: {
    sessionId: text, providerGroupExhausted: flag, excludeCurrentModel: flag,
    offer: { type: 'object', properties: {
      selection: { type: 'object', properties: {
        type: { type: 'string', enum: ['route'] }, id: text, deviceId: optionalText,
      } },
      agentKind: { type: 'string', enum: ['cc', 'codex', 'pi', 'acp'] },
      providerId: text, model: text, agentDeviceId: optionalText, accountId: optionalText,
      groupName: { type: 'string' }, modelName: { type: 'string' }, sourceName: { type: 'string' },
      fromLabel: { type: 'string', optional: true },
      crossEngine: { type: 'boolean' }, crossLocation: flag, effort: { type: 'string', optional: true },
      fastMode: { type: 'oneOf', optional: true, variants: [{ type: 'boolean' }, { type: 'string', enum: ['ultrafast'] }] },
    } },
  },
} as const;
const local = {
  contractVersion: 1, audience: ['local'], access: 'write', nativeOnly: true, documentScope: 'connection',
  sender: 'trusted-app-renderer', result: json,
} as const;

export const WAVE4_MODEL_PROVIDERS_IPC: readonly HostIpcEntry[] = [
  { ...local, channel: 'maker:provider:detect', params: [detection] },
  { ...local, channel: 'maker:provider:import:cancel', params: [id] },
  { ...local, channel: 'maker:provider:import:local-edit', params: [id, json] },
  { ...local, channel: 'maker:provider:import:local-scan', params: [] },
  { ...local, channel: 'maker:provider:import:preview', params: [id, { ...id, optional: true, nullable: true, encodeUndefinedAsNull: true }] },
  { ...local, channel: 'maker:provider:models-auto-refresh', params: [
    { type: 'string', enum: ['providers-open', 'model-selector-open', 'network-restored'] },
  ] },
  { ...local, channel: 'maker:provider:models-fetch', params: [
    { type: 'object', properties: { ...catalog, savedProviderId: { ...id, optional: true } } },
  ] },
  { ...local, channel: 'maker:provider:models-rediscover', params: [id] },
  { ...local, channel: 'maker:provider:models-refresh', params: [
    { type: 'string', enum: ['xd', 'anthropic', 'openai', 'xai'] },
  ] },
  { ...local, channel: 'maker:provider:test-connection', params: [connection] },
  { ...local, channel: 'maker:sync-provider-model-memory', ipcKind: 'event', params: [json], result: { type: 'void' } },
  { ...local, channel: 'model-access:rotate', params: [] },
  { ...local, channel: 'model-groups:apply-switch-offer', params: [switchRequest],
    result: { type: 'string', enum: ['switched', 'stale', 'failed'] } },
  { ...local, channel: 'provider-share:set-received-note', params: [
    { type: 'object', properties: { dataOwnerId: { ...id, maxLength: 512 }, ownerGeneration: { type: 'number', integer: true } } },
    { ...id, maxLength: 128 }, { type: 'string', maxLength: 10000 },
  ], result: { type: 'void' } },
];
