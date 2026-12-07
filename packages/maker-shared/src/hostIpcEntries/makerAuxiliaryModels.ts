/**
 * Registry entries for the shared auxiliary-model chain (settings, connection test, health):
 * - `maker:auxiliary-model-health:dismiss` / `:get`
 * - `maker:auxiliary-model-route-health:get`
 * - `maker:auxiliary-model-settings:get` / `:set` / `:test`
 * Sorted by channel name.
 *
 * `test` and `set` send one short billable request per chosen model. They are writes, so the
 * proxy never replays them, and an answer lost after the Host took the request is RESULT_UNKNOWN.
 */

import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const optionalString: HostIpcSchema = { type: 'string', optional: true };
const optionalNumber: HostIpcSchema = { type: 'number', optional: true };

const FAILURE_REASON: HostIpcSchema = {
  type: 'string',
  enum: [
    'unsupported_transport', 'agent_unavailable', 'model_unavailable', 'not_authenticated', 'auth_probe_failed',
    'api_key_missing', 'endpoint_missing', 'timeout', 'empty_response', 'http_error', 'request_failed',
    'permission_denied', 'quota',
  ],
};

const MODELS: HostIpcSchema = { type: 'array', items: { type: 'string', maxLength: 768 }, maxItems: 3 };

const PATCH: HostIpcSchema = { type: 'object', properties: { models: MODELS } };

const OPTION: HostIpcSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    label: { type: 'string' },
    group: { type: 'string' },
    providerId: { type: 'string' },
    agentKind: { type: 'string', enum: ['codex', 'claude-code', 'pi'] },
    modelId: { type: 'string' },
    modelName: { type: 'string' },
    defaultEnabled: { type: 'boolean', optional: true },
    icon: optionalString,
    budget: { type: 'boolean' },
    subscription: { type: 'boolean' },
    routing: { type: 'json', optional: true },
    agentSuffix: { type: 'string' },
    available: { type: 'boolean' },
    route: {
      type: 'object',
      optional: true,
      properties: {
        kind: { type: 'string', enum: ['route', 'merged'] },
        name: { type: 'string' },
        members: { type: 'number', integer: true },
      },
    },
  },
};

const SETTINGS_STATE: HostIpcSchema = {
  type: 'object',
  properties: {
    models: { type: 'array', items: { type: 'string' } },
    isCustomized: { type: 'boolean' },
    customizedKeys: { type: 'array', items: { type: 'string' } },
    defaults: { type: 'object', properties: { models: { type: 'array', items: { type: 'string' } } } },
    options: { type: 'array', items: OPTION },
  },
};

const TEST_FAILED: HostIpcSchema = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', literal: false },
    model: { type: 'string' },
    reason: FAILURE_REASON,
    httpStatus: optionalNumber,
    upstreamMessage: optionalString,
  },
};

const TEST_PASSED: HostIpcSchema = {
  type: 'object',
  properties: { ok: { type: 'boolean', literal: true }, tested: { type: 'array', items: { type: 'string' } } },
};

const HEALTH_CANDIDATE: HostIpcSchema = {
  type: 'object',
  properties: {
    ref: { type: 'string' },
    label: { type: 'string' },
    issue: {
      type: 'string',
      enum: ['signed_out', 'provider_disabled', 'model_disabled', 'payment_required', 'no_credential', 'unavailable'],
    },
  },
};

const HEALTH: HostIpcSchema = {
  type: 'oneOf',
  variants: [
    { type: 'object', properties: { status: { type: 'string', enum: ['ok'] } } },
    {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['unavailable'] },
        kind: { type: 'string', enum: ['config'] },
        candidates: { type: 'array', items: HEALTH_CANDIDATE },
        fallbackModel: optionalString,
        since: { type: 'number' },
      },
    },
    {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['unavailable'] },
        kind: { type: 'string', enum: ['runtime'] },
        fallbackModel: optionalString,
        since: { type: 'number' },
      },
    },
  ],
};

const ROUTE_HEALTH: HostIpcSchema = {
  type: 'object',
  properties: {
    reason: FAILURE_REASON,
    httpStatus: optionalNumber,
    upstreamMessage: optionalString,
    ownerStamp: {
      type: 'object',
      properties: { dataOwnerId: { type: 'string', nullable: true }, ownerGeneration: { type: 'number', integer: true } },
    },
    providerId: { type: 'string' },
    auxiliaryRef: optionalString,
    model: { type: 'string' },
    sessionId: optionalString,
    operation: {
      type: 'string',
      optional: true,
      enum: ['auto-title', 'title', 'task-summary', 'prompt-prediction', 'working-status', 'tool-loop-review'],
    },
    noticeId: { type: 'number', integer: true, optional: true },
    status: { type: 'string', enum: ['monitoring', 'warning', 'isolated', 'recovered'] },
    errorRevision: { type: 'number', integer: true, optional: true },
    lastErrorAt: { type: 'number' },
    failureCount: { type: 'number', integer: true },
    attemptCount: { type: 'number', integer: true },
    failureRate: { type: 'number' },
    switchedToBackup: { type: 'boolean' },
  },
};

/** Up to three connection tests of 12 s each, then the save. */
const TEST_TIMEOUT_MS = 60_000;

export const MAKER_AUXILIARY_MODELS_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:auxiliary-model-health:dismiss',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', nonBlank: true, maxLength: 200 }, { type: 'number', integer: true }],
    result: { type: 'void' },
  },
  {
    channel: 'maker:auxiliary-model-health:get',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: HEALTH,
  },
  {
    channel: 'maker:auxiliary-model-route-health:get',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', maxLength: 200, optional: true }],
    result: { type: 'array', items: ROUTE_HEALTH },
  },
  {
    channel: 'maker:auxiliary-model-settings:get',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: SETTINGS_STATE,
  },
  {
    channel: 'maker:auxiliary-model-settings:set',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [PATCH],
    result: { type: 'oneOf', variants: [SETTINGS_STATE, TEST_FAILED] },
    timeoutMs: TEST_TIMEOUT_MS,
    awaitsAcceptedWork: true,
  },
  {
    channel: 'maker:auxiliary-model-settings:test',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [PATCH],
    result: { type: 'oneOf', variants: [TEST_PASSED, TEST_FAILED] },
    timeoutMs: TEST_TIMEOUT_MS,
    awaitsAcceptedWork: true,
  },
];
