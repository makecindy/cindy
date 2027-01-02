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
const connection = (savedHeaders: boolean): HostIpcSchema => ({ type: 'oneOf', variants: [
  { type: 'object', properties: { kind: { type: 'string', enum: ['cancel'] }, requestId: request } },
  { type: 'object', properties: { kind: { type: 'string', enum: ['saved'] }, requestId: { ...request, optional: true }, providerId: id, agent } },
  { type: 'object', properties: {
    kind: { type: 'string', enum: ['adhoc'] }, requestId: { ...request, optional: true },
    strategy: { type: 'string', optional: true, enum: ['auto'] },
    ...(savedHeaders ? { savedProviderId: { ...id, optional: true }, savedModelsUrl: { ...endpoint.baseUrl, optional: true } } : {}),
    spec: { type: 'object', properties: { ...endpoint, modelId: { ...id, maxLength: 1024 },
      api: { ...id, optional: true }, catalogPresetId: { ...id, optional: true },
      requestPath: { type: 'string', optional: true } } },
  } },
] });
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
  sender: 'trusted-app-renderer',
} as const;

const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties } as const);
const list = (items: HostIpcSchema) => ({ type: 'array', items } as const);
const choice = (...values: string[]) => ({ type: 'string', enum: values } as const);
const optional = (schema: HostIpcSchema): HostIpcSchema => ({ ...schema, optional: true });
const string = { type: 'string' } as const;
const number = { type: 'number' } as const;
const bool = { type: 'boolean' } as const;
const yes = { ...bool, literal: true };
const ok = object({ ok: yes });
const protocol = choice(...endpoint.wireProtocol.enum);
const source = choice('alma', 'cc-switch', 'claude-code', 'codex', 'opencode');
const issue = optional(choice('missing', 'readFailed', 'invalid', 'limit', 'unsupported', 'needsInput', 'changed', 'duplicate'));
const item = object({
  importId: string, source, name: string, issue, disabled: flag,
  endpoints: list(object({ agent, protocol: optional(protocol), baseUrl: string, hasCredential: bool })),
});
const scan = object({ items: list(item), sources: list(object({ source, issue })) });
const preview = object({
  localSource: optional(source), importId: string, kind: choice('builtin', 'custom'), name: string,
  authMethod: endpoint.authMethod, action: choice('create', 'update', 'replace-key'), providerId: string,
  existingProviderName: optional(string), updateTargets: list(object({ id: string, name: string })),
  runtimes: list(object({ agent, protocol, baseUrl: string, modelCount: number, willFetchModels: bool,
    hasApiKey: bool, headerNames: list(string), modelsUrl: optional(string) })),
  oauth: optional(object({ flow: choice('authorization-code', 'device-code'), authorizeHost: string, tokenHost: string })),
});
const cost = { input: optional(number), output: optional(number), cacheRead: optional(number), cacheWrite: optional(number) };
type CatalogVersion = 1 | 2 | 3 | 4;
const model = (version: CatalogVersion) => object({
  id: string, name: string, opaqueModelId: optional(yes), discoverySnapshotId: optional(string),
  ...(version >= 2 && { openRouterTextOnly: optional(yes) }),
  ...(version >= 3 && { nativeApiInferred: optional(yes) }),
  discoveredSource: optional(object({ kind: choice('magpie'), providerId: string, label: optional(string),
    discoveredName: optional(string), snapshotId: optional(string) })),
  supportsUltrafastMode: flag, contextWindow: optional(number),
  discoveredCost: optional(object({ ...cost, tiers: optional(list(object({ inputTokensAbove: number, ...cost }))) })),
  discoveredMetadata: optional(object({
    nativeApi: { ...string, nullable: true, optional: true }, mode: optional(string),
    modalities: optional(object({ input: list(string), output: list(string) })),
    officialDocs: optional(string), name: optional(string), description: optional(string), group: optional(string),
    contextWindow: optional(number), contextWindowMax: optional(number), maxOutputTokens: optional(number),
    efforts: optional(list(string)), defaultEffort: { ...string, nullable: true, optional: true },
    supportsFastMode: flag, supportsImageInput: flag, supportsAudioInput: flag, supportsToolCalls: flag,
    supportsReasoning: flag, reasoningOffEffort: optional(choice('none')), reasoningRequired: flag,
  })),
});
const legacyCode = optional(choice('AUTH_INVALID', 'AUTH_FORBIDDEN', 'RATE_LIMITED', 'QUOTA_EXCEEDED', 'MODEL_NOT_FOUND',
  'ENDPOINT_NOT_FOUND', 'CONTEXT_TOO_LONG', 'WIRE_INCOMPATIBLE', 'INVALID_PROBE_RESPONSE', 'PROBE_NO_OUTPUT',
  'PROBE_REFUSED', 'UPSTREAM_ERROR', 'UPSTREAM_UNREACHABLE', 'TIMEOUT', 'CERT_ERROR', 'UNKNOWN'));
const code = optional(choice('AUTH_INVALID', 'AUTH_FORBIDDEN', 'RATE_LIMITED', 'QUOTA_EXCEEDED', 'MODEL_NOT_FOUND',
  'ENDPOINT_NOT_FOUND', 'CONTEXT_TOO_LONG', 'WIRE_INCOMPATIBLE', 'INVALID_PROBE_RESPONSE', 'PROBE_NO_OUTPUT',
  'PROBE_REFUSED', 'UPSTREAM_ERROR', 'UPSTREAM_UNREACHABLE', 'TIMEOUT', 'CERT_ERROR', 'UNKNOWN',
  'PROVIDER_CLIENT_ADMISSION_REJECTED'));
const status = optional(number);
const listing = (version: CatalogVersion, codes: HostIpcSchema) => ({ ok: bool, models: optional(list(model(version))), code: codes, status });
const detected = (version: CatalogVersion, codes: HostIpcSchema) => object({
  candidates: list(choice('sub2api', 'litellm', 'lmstudio', 'llamacpp', 'vllm')),
  reason: choice('matched', 'conflict', 'insufficient_evidence', 'budget_exhausted'), catalog: optional(object({ ...listing(version, codes), ...(version >= 2 && { complete: flag }) })),
});
const fetched = (version: CatalogVersion, codes: HostIpcSchema) => object({
  ...listing(version, codes), complete: flag, glmFlashProbe: optional(choice('unknown', 'unavailable')),
  listingReceipt: optional(string), detail: optional(string),
});
const fetchParams = [object({ ...catalog, savedProviderId: { ...id, optional: true } })];
const decision = choice('success', 'next', 'blocked', 'inconclusive', 'cancelled');
const selected = { baseUrl: string, wireProtocol: protocol };
const tested = (codes: HostIpcSchema) => object({
  ok: bool, code: codes, billingCode: optional(choice('credit_balance_exhausted', 'organization_spend_limit_exceeded',
    'project_spend_limit_exceeded', 'organization_usage_limit_exceeded', 'insufficient_quota', 'payment_required')),
  retryAt: optional(number), status, latencyMs: number, detail: optional(string), modelId: optional(string),
  decision: optional(decision), selected: optional(object(selected)),
  attempts: optional(list(object({ ...selected, code: codes, status, decision }))),
});
const refreshed = object({ ok: yes, providerId: choice('xd', 'anthropic', 'openai', 'xai') });
const rediscovered: HostIpcSchema = { type: 'oneOf', variants: [
  ok, object({ ok: { ...bool, literal: false }, failure: object({
    kind: choice('network', 'timeout', 'upstream', 'regionBlocked', 'unauthorized', 'forbidden', 'rejected', 'empty'), at: string,
  }) }),
] };
const rotation = object({
  state: choice('idle', 'syncing', 'ok', 'failed', 'disabled', 'unsupported'), errorCode: optional(string),
  source: { ...choice('server', 'manual'), nullable: true }, endpoint: { ...string, nullable: true },
  accountTier: { ...choice('free', 'paid', 'not_applicable'), nullable: true },
});

const quotaTarget = object({ sender: { ...number, integer: true }, receipt: optional({ ...id, maxLength: 36 }) });
const quotaReply = object({
  kind: choice('usage', 'native', 'accepted'), value: optional(json), ticket: optional(id), binding: optional(id),
  plan: optional(choice('qianfan', 'bailian', 'coding')), generation: optional(number),
});
export const WAVE4_MODEL_PROVIDERS_IPC: readonly HostIpcEntry[] = [
  { ...local, channel: 'maker:provider:account-usage', result: quotaReply,
    params: [object({ providerId: id, agent: optional(agent), forceRefresh: flag }), quotaTarget] },
  { ...local, channel: 'maker:provider:bailian-quota-connection', result: quotaReply,
    params: [object({ providerId: id, action: choice('connect', 'disconnect', 'confirm'), confirmationId: optional(id) }), quotaTarget] },
  { ...local, channel: 'maker:provider:detect', result: detected(1, legacyCode), params: [detection] },
  { ...local, channel: 'maker:provider:detect:v2', result: detected(2, legacyCode), params: [detection] },
  { ...local, channel: 'maker:provider:detect:v3', result: detected(3, legacyCode), params: [detection] },
  { ...local, channel: 'maker:provider:detect:v4', result: detected(4, code), params: [detection] },
  { ...local, channel: 'maker:provider:import:cancel', result: ok, params: [id] },
  { ...local, channel: 'maker:provider:import:local-edit', result: item, params: [id, json] },
  { ...local, channel: 'maker:provider:import:local-scan', result: scan, params: [] },
  { ...local, channel: 'maker:provider:import:preview', result: preview, params: [id, { ...id, optional: true, nullable: true, encodeUndefinedAsNull: true }] },
  { ...local, channel: 'maker:provider:models-auto-refresh', result: ok, params: [
    { type: 'string', enum: ['providers-open', 'model-selector-open', 'network-restored'] },
  ] },
  { ...local, channel: 'maker:provider:models-fetch', result: fetched(1, legacyCode), params: fetchParams },
  { ...local, channel: 'maker:provider:models-fetch:v2', result: fetched(2, legacyCode), params: fetchParams },
  { ...local, channel: 'maker:provider:models-fetch:v3', result: fetched(3, legacyCode), params: fetchParams },
  { ...local, channel: 'maker:provider:models-fetch:v4', result: fetched(4, code), params: fetchParams },
  { ...local, channel: 'maker:provider:models-rediscover', result: rediscovered, params: [id] },
  { ...local, channel: 'maker:provider:models-refresh', result: refreshed, params: [
    { type: 'string', enum: ['xd', 'anthropic', 'openai', 'xai'] },
  ] },
  { ...local, channel: 'maker:provider:qianfan-quota-connection', result: quotaReply,
    params: [object({ providerId: id, action: choice('connect', 'disconnect') }), quotaTarget] },
  { ...local, channel: 'maker:provider:test-connection', result: tested(legacyCode), params: [connection(false)] },
  { ...local, channel: 'maker:provider:test-connection:v2', result: tested(legacyCode), params: [connection(true)] },
  { ...local, channel: 'maker:provider:test-connection:v3', result: tested(code), params: [connection(true)] },
  { ...local, channel: 'maker:sync-provider-model-memory', ipcKind: 'event', params: [json], result: { type: 'void' } },
  { ...local, channel: 'model-access:rotate', result: rotation, params: [] },
  { ...local, channel: 'model-groups:apply-switch-offer', params: [switchRequest],
    result: { type: 'string', enum: ['switched', 'stale', 'failed'] } },
  { ...local, channel: 'provider-share:set-received-note', params: [
    { type: 'object', properties: { dataOwnerId: { ...id, maxLength: 512 }, ownerGeneration: { type: 'number', integer: true } } },
    { ...id, maxLength: 128 }, { type: 'string', maxLength: 10000 },
  ], result: { type: 'void' } },
];
