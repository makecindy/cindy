import { pickModelMetadata, MODEL_METADATA_FIELDS, PROVIDER_VIDEO_APIS, isProviderVideoApi, validDiscoveredModelSource } from '@cindy/model-providers';
import {
  mergeDiscoveredRuntimeModels,
  validModelMetadata,
  type DiscoveredModel,
} from '@cindy/model-providers';
/**
 * custom-provider-store —— 用户自定义供应商**非凭证配置**的 localDb CRUD。
 *
 * 存储：localDb `custom_providers` 表。DB 文件本身按 userId 切片
 * （`<userData>/xdt-maker-<userId>.db`，换账号 closeDb 重开），故本表天然账号隔离、
 * 无 owner 列（与 `sessions` 一致）。API key 与 runtime headers 均不在此——按 runtime
 * 单独走 safeStorage（见 custom-provider-header-secrets / routing）。
 *
 * 形状：行 ↔ `@cindy/model-providers` 的 `CustomProviderConfig`（per-runtime）。`runtimes` 列以
 * TEXT 存 JSON，出入口转换、反序列化失败安全兜底（{}），不抛错。
 *
 * 验证（`validateCustomProviderConfig`）是纯函数，便于单测；CRUD 经 `getDbClient().drizzle`
 * （测试用 `setCurrentDbClient` 注入内存 db，见 __tests__）。
 */

import { and, asc, eq, isNull } from 'drizzle-orm';

import type {
  AgentKind,
  CustomProviderConfig,
  CustomProviderRuntimeConfig,
  OAuthProviderDescriptor,
  PiReasoningEffort,
  PiModelApi,
  ProviderWireProtocol,
  ProviderRuntimeModelConfig,
} from '@cindy/model-providers';
import {
  effectivePiWireProtocol,
  findReservedOAuthExtraParam,
  isLoopbackProviderUrl,
  isProviderRequestPath,
  PI_REASONING_EFFORTS,
  PI_MODEL_APIS,
  preservesPiCatalogModels,
} from '@cindy/model-providers';

import { getDbClient } from '../localDb/client/current.js';
import { drizzleForWrite } from '../localDb/client/drizzleProxy.js';
import { customProviders } from '../localDb/schema.js';

/** provider id slug 规则（与 safeStorage key 名 `provider_key_<id>_<agent>` 合法字符对齐）。 */
export const CUSTOM_PROVIDER_ID_RE = /^[a-z0-9_-]+$/;
/** 不可占用的内置来源 id。 */
// 'cindy' 是 pi models.json 里网关 provider 的保留 id;自定义 provider 撞名会让其模型
// 既被排除出网关块又不写入原生块 → --model 校验失败,故一并保留。
const RESERVED_IDS = new Set(['anthropic', 'openai', 'xai', 'xd', 'cindy']);
const VALID_AGENTS: readonly AgentKind[] = ['claude-code', 'codex', 'pi'];
const MAX_ID_LEN = 40;
const MAX_NAME_LEN = 60;

/**
 * SQLite's INTEGER affinity still permits legacy text values in a non-STRICT
 * table. Keep the write boundary numeric so a malformed stored timestamp cannot
 * turn `updatedAt + 1` into NaN and poison the NOT NULL column.
 */
function nextUpdatedAt(now: number, stored: unknown): number {
  const current = Number.isSafeInteger(now) ? now : Date.now();
  const previous =
    typeof stored === 'number'
      ? stored
      : typeof stored === 'string' && stored.trim().length > 0
        ? Number(stored)
        : Number.NaN;
  if (!Number.isSafeInteger(previous)) return current;
  // CAS contract: every successful write must produce a strictly different
  // updated_at. When previous is at MAX_SAFE_INTEGER, incrementing is
  // impossible; return current (a real timestamp) which is guaranteed to
  // differ from the stale MAX_SAFE_INTEGER snapshot.
  if (previous >= Number.MAX_SAFE_INTEGER) return current;
  return Math.max(current, previous + 1);
}

/** 验证结果：ok 或带 code + message（供 handler 映射成 throwIpcError）。 */
export type ValidationResult =
  { ok: true } | { ok: false; code: 'INVALID_PARAMS'; message: string };

function invalid(message: string): ValidationResult {
  return { ok: false, code: 'INVALID_PARAMS', message };
}

const CINDY_RUNTIME_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

function isPiReasoningEffort(value: unknown): value is PiReasoningEffort {
  return typeof value === 'string' && (PI_REASONING_EFFORTS as readonly string[]).includes(value);
}

function isReasoningEffortForAgent(agent: string, value: unknown): boolean {
  if (agent === 'pi') return isPiReasoningEffort(value);
  return (
    typeof value === 'string' &&
    (CINDY_RUNTIME_REASONING_EFFORTS as readonly string[]).includes(value)
  );
}

function isPiModelApi(value: unknown): value is PiModelApi {
  return typeof value === 'string' && (PI_MODEL_APIS as readonly string[]).includes(value);
}

function parseStoredReasoningCapability(
  agent: AgentKind,
  model: Record<string, unknown>,
): Partial<ProviderRuntimeModelConfig> {
  if (model.reasoning === false) return { reasoning: false };
  if (model.reasoning === true && model.reasoningEfforts === undefined) return { reasoning: true };
  if (model.reasoning !== true || !Array.isArray(model.reasoningEfforts)) {
    return {};
  }
  const efforts = model.reasoningEfforts.filter((item) => isReasoningEffortForAgent(agent, item));
  if (
    efforts.length !== model.reasoningEfforts.length ||
    new Set(efforts).size !== efforts.length
  ) {
    return {};
  }
  const defaultEffort =
    isReasoningEffortForAgent(agent, model.reasoningDefaultEffort) &&
    efforts.includes(model.reasoningDefaultEffort as string)
      ? (model.reasoningDefaultEffort as ProviderRuntimeModelConfig['reasoningDefaultEffort'])
      : undefined;
  return {
    reasoning: true,
    reasoningEfforts: efforts as NonNullable<ProviderRuntimeModelConfig['reasoningEfforts']>,
    ...(defaultEffort ? { reasoningDefaultEffort: defaultEffort } : {}),
  };
}

function parseStoredModelRoute(
  agent: AgentKind,
  runtimeBaseUrl: string,
  value: unknown,
): ProviderRuntimeModelConfig['route'] | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const route = value as Record<string, unknown>;
  if (typeof route.baseUrl !== 'string' || !isAllowedWireProtocol(agent, route.wireProtocol)) {
    return undefined;
  }
  try {
    const runtimeUrl = new URL(runtimeBaseUrl);
    const routeUrl = new URL(route.baseUrl);
    if (
      (routeUrl.protocol !== 'http:' && routeUrl.protocol !== 'https:') ||
      routeUrl.username ||
      routeUrl.password ||
      routeUrl.origin !== runtimeUrl.origin
    ) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  if (route.requestPath !== undefined && !isProviderRequestPath(route.requestPath)) {
    return undefined;
  }
  return {
    baseUrl: route.baseUrl,
    wireProtocol: route.wireProtocol,
    ...(typeof route.requestPath === 'string' ? { requestPath: route.requestPath } : {}),
  };
}

function validateNoAuthLoopbackBoundary(
  auth: CustomProviderConfig['auth'],
  runtimes: Partial<Record<AgentKind, CustomProviderRuntimeConfig>>,
): ValidationResult {
  if (auth?.method !== 'none') return { ok: true };
  for (const [agent, runtime] of Object.entries(runtimes)) {
    if (!runtime) continue;
    if (!isLoopbackProviderUrl(runtime.baseUrl)) {
      return invalid(`runtime '${agent}' baseUrl must be loopback when auth method is none`);
    }
    if (runtime.modelsUrl !== undefined && !isLoopbackProviderUrl(runtime.modelsUrl)) {
      return invalid(`runtime '${agent}' modelsUrl must be loopback when auth method is none`);
    }
    for (const model of runtime.models) {
      if (model.route && !isLoopbackProviderUrl(model.route.baseUrl)) {
        return invalid(
          `runtime '${agent}' model '${model.id}' route.baseUrl must be loopback when auth method is none`,
        );
      }
    }
  }
  return { ok: true };
}

function allowedWireProtocols(_agent: string): readonly ProviderWireProtocol[] {
  return ['openai-responses', 'openai-chat', 'anthropic-messages', 'google-generative-ai'];
}

function isAllowedWireProtocol(agent: string, value: unknown): value is ProviderWireProtocol {
  return (
    typeof value === 'string' && allowedWireProtocols(agent).includes(value as ProviderWireProtocol)
  );
}

/** ProviderPreset.id is an opaque, non-empty string in the catalog contract. */
function isCatalogPresetId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isClaudeMessagesRuntime(agent: string, wireProtocol: unknown): boolean {
  return agent === 'claude-code' && (wireProtocol === undefined || wireProtocol === 'anthropic-messages');
}

function validateRuntime(agent: string, rt: unknown): ValidationResult {
  if (!rt || typeof rt !== 'object') return invalid(`runtime '${agent}' must be an object`);
  const r = rt as Record<string, unknown>;
  if (typeof r.baseUrl !== 'string' || r.baseUrl.trim().length === 0) {
    return invalid(`runtime '${agent}' baseUrl required`);
  }
  let runtimeUrl: URL;
  try {
    if (/[{}]/.test(r.baseUrl)) return invalid(`runtime '${agent}' baseUrl has unfilled account fields`);
    runtimeUrl = new URL(r.baseUrl);
    if (runtimeUrl.protocol !== 'http:' && runtimeUrl.protocol !== 'https:') {
      return invalid(`runtime '${agent}' baseUrl must be http(s)`);
    }
    if (runtimeUrl.username || runtimeUrl.password) {
      return invalid(`runtime '${agent}' baseUrl must not contain embedded credentials`);
    }
  } catch {
    return invalid(`runtime '${agent}' baseUrl is not a valid URL`);
  }
  if (r.requestPath !== undefined && !isProviderRequestPath(r.requestPath)) {
    return invalid(`runtime '${agent}' requestPath invalid`);
  }
  if (r.supportsDeferredTools !== undefined && typeof r.supportsDeferredTools !== 'boolean') {
    return invalid('supportsDeferredTools must be a boolean');
  }
  if (r.supportsDeferredTools === true && !isClaudeMessagesRuntime(agent, r.wireProtocol)) {
    return invalid('supportsDeferredTools requires a Claude Code Messages route');
  }
  if (r.supportsImageGeneration !== undefined && typeof r.supportsImageGeneration !== 'boolean') {
    return invalid(`runtime '${agent}' supportsImageGeneration must be a boolean`);
  }
  if (r.supportsImageGeneration === true && agent !== 'codex') {
    return invalid(`runtime '${agent}' supportsImageGeneration requires Codex`);
  }
  if (r.imageApi !== undefined && r.imageApi !== 'openai-images') {
    return invalid(`runtime '${agent}' imageApi must be openai-images`);
  }
  if (r.videoApi !== undefined && !isProviderVideoApi(r.videoApi)) {
    return invalid(`runtime '${agent}' videoApi must be one of ${PROVIDER_VIDEO_APIS.join(', ')}`);
  }
  if (!Array.isArray(r.models)) return invalid(`runtime '${agent}' models must be an array`);
  for (const m of r.models) {
    if (!m || typeof m !== 'object') return invalid(`runtime '${agent}' model must be an object`);
    const mm = m as Record<string, unknown>;
    if (typeof mm.id !== 'string' || mm.id.trim().length === 0) {
      return invalid(`runtime '${agent}' model.id required`);
    }
    if (typeof mm.name !== 'string' || mm.name.trim().length === 0) {
      return invalid(`runtime '${agent}' model.name required`);
    }
    for (const field of MODEL_METADATA_FIELDS) {
      if (mm[field] !== undefined && !validModelMetadata({ [field]: mm[field] })) return invalid(`runtime '${agent}' model.${field} invalid`);
    }
    if (mm.discoveredCost !== undefined && (
      !mm.discoveredCost || typeof mm.discoveredCost !== 'object' || Array.isArray(mm.discoveredCost) ||
      Object.entries(mm.discoveredCost).some(([key, value]) =>
        !['input', 'output', 'cacheRead', 'cacheWrite'].includes(key) || typeof value !== 'number' || !Number.isFinite(value) || value < 0)
    )) return invalid(`runtime '${agent}' discoveredCost invalid`);
    if (mm.opaqueModelId !== undefined && mm.opaqueModelId !== true) return invalid(`runtime '${agent}' opaqueModelId invalid`);
    if (mm.listedUpstream !== undefined && mm.listedUpstream !== true) return invalid(`runtime '${agent}' listedUpstream invalid`);
    if (mm.missingUpstream !== undefined && mm.missingUpstream !== true) return invalid(`runtime '${agent}' missingUpstream invalid`);
    if (mm.discoveredSource !== undefined && !validDiscoveredModelSource(mm.discoveredSource)) return invalid(`runtime '${agent}' discoveredSource invalid`);
    if (mm.discoveredMetadata !== undefined && !validModelMetadata(mm.discoveredMetadata))
      return invalid(`runtime '${agent}' discoveredMetadata invalid`);
    if (mm.supportsUltrafastMode !== undefined && typeof mm.supportsUltrafastMode !== 'boolean')
      return invalid(`runtime '${agent}' model.supportsUltrafastMode must be a boolean`);
    if (
      mm.contextWindow !== undefined &&
      (typeof mm.contextWindow !== 'number' ||
        !Number.isFinite(mm.contextWindow) ||
        mm.contextWindow <= 0)
    ) {
      return invalid(`runtime '${agent}' model.contextWindow must be a positive number`);
    }
    if (mm.defaultEnabled !== undefined && typeof mm.defaultEnabled !== 'boolean') {
      return invalid(`runtime '${agent}' model.defaultEnabled must be a boolean`);
    }
    if (mm.supportsImageInput !== undefined && typeof mm.supportsImageInput !== 'boolean') {
      return invalid(`runtime '${agent}' model.supportsImageInput must be a boolean`);
    }
    if (mm.interfaceId !== undefined && (typeof mm.interfaceId !== 'string' || !mm.interfaceId.trim() || mm.interfaceId.length > 256)) return invalid(`runtime '${agent}' model.interfaceId invalid`);
    if (mm.api !== undefined && !isPiModelApi(mm.api)) return invalid(`runtime '${agent}' model.api invalid`);
    if (mm.piApi !== undefined && (agent !== 'pi' || !isPiModelApi(mm.piApi))) {
      return invalid(`runtime '${agent}' model.piApi invalid`);
    }
    if (mm.route !== undefined) {
      if (!mm.route || typeof mm.route !== 'object' || Array.isArray(mm.route)) {
        return invalid(`runtime '${agent}' model.route must be an object`);
      }
      const route = mm.route as Record<string, unknown>;
      if (typeof route.baseUrl !== 'string' || route.baseUrl.trim().length === 0) {
        return invalid(`runtime '${agent}' model.route.baseUrl required`);
      }
      let routeUrl: URL;
      try {
        routeUrl = new URL(route.baseUrl);
      } catch {
        return invalid(`runtime '${agent}' model.route.baseUrl is not a valid URL`);
      }
      if (routeUrl.protocol !== 'http:' && routeUrl.protocol !== 'https:') {
        return invalid(`runtime '${agent}' model.route.baseUrl must be http(s)`);
      }
      if (routeUrl.username || routeUrl.password) {
        return invalid(
          `runtime '${agent}' model.route.baseUrl must not contain embedded credentials`,
        );
      }
      if (routeUrl.origin !== runtimeUrl.origin) {
        return invalid(`runtime '${agent}' model.route.baseUrl must use the runtime origin`);
      }
      if (!isAllowedWireProtocol(agent, route.wireProtocol)) {
        return invalid(`runtime '${agent}' model.route.wireProtocol invalid`);
      }
      if (route.requestPath !== undefined && !isProviderRequestPath(route.requestPath)) {
        return invalid(`runtime '${agent}' model.route.requestPath invalid`);
      }
    }
    if (mm.reasoning !== undefined && typeof mm.reasoning !== 'boolean') {
      return invalid(`runtime '${agent}' model.reasoning must be a boolean`);
    }
    if (mm.reasoning === true) {
      if (mm.reasoningEfforts !== undefined && !Array.isArray(mm.reasoningEfforts)) {
        return invalid(`runtime '${agent}' model.reasoningEfforts must be an array`);
      }
      if (
        (mm.reasoningEfforts as unknown[] | undefined)?.some((effort) => !isReasoningEffortForAgent(agent, effort)) ||
        new Set(mm.reasoningEfforts as unknown[] | undefined).size !== ((mm.reasoningEfforts as unknown[] | undefined)?.length ?? 0)
      ) {
        return invalid(`runtime '${agent}' model.reasoningEfforts invalid`);
      }
      if (
        mm.reasoningDefaultEffort !== undefined &&
        (!isReasoningEffortForAgent(agent, mm.reasoningDefaultEffort) ||
          !(mm.reasoningEfforts as unknown[] | undefined)?.includes(mm.reasoningDefaultEffort))
      ) {
        return invalid(`runtime '${agent}' model.reasoningDefaultEffort invalid`);
      }
    } else if (mm.reasoningEfforts !== undefined || mm.reasoningDefaultEffort !== undefined) {
      return invalid(`runtime '${agent}' reasoning metadata requires reasoning=true`);
    }
  }
  if (agent === 'pi' && r.wireProtocol === undefined) {
    return invalid("runtime 'pi' wireProtocol required");
  }
  if (r.wireProtocol !== undefined) {
    // Pi 是多协议 harness；Codex 也具备 Responses / Chat / Anthropic bridge。
    // Claude Code 只接受原生 Anthropic Messages。
    if (!isAllowedWireProtocol(agent, r.wireProtocol)) {
      return invalid(`runtime '${agent}' wireProtocol invalid`);
    }
  }
  const defaultWireProtocol =
    r.wireProtocol ?? (agent === 'codex' ? 'openai-responses' : undefined);
  const hasResponsesRoute =
    defaultWireProtocol === 'openai-responses' ||
    r.models.some((model) => {
      if (!model || typeof model !== 'object') return false;
      const route = (model as Record<string, unknown>).route;
      return route && typeof route === 'object' && !Array.isArray(route)
        ? (route as Record<string, unknown>).wireProtocol === 'openai-responses'
        : false;
    });
  if (r.supportsImageGeneration === true && !hasResponsesRoute) {
    return invalid(`runtime '${agent}' supportsImageGeneration requires OpenAI Responses`);
  }
  if (r.headers !== undefined) {
    if (!r.headers || typeof r.headers !== 'object' || Array.isArray(r.headers)) {
      return invalid(`runtime '${agent}' headers must be an object`);
    }
    for (const [k, v] of Object.entries(r.headers as Record<string, unknown>)) {
      if (typeof k !== 'string' || typeof v !== 'string') {
        return invalid(`runtime '${agent}' headers must be string→string`);
      }
    }
  }
  if (r.modelsUrl !== undefined) {
    if (typeof r.modelsUrl !== 'string' || r.modelsUrl.trim().length === 0) {
      return invalid(`runtime '${agent}' modelsUrl must be a non-empty string`);
    }
    try {
      const u = new URL(r.modelsUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        return invalid(`runtime '${agent}' modelsUrl must be http(s)`);
      }
      if (u.username || u.password) {
        return invalid(`runtime '${agent}' modelsUrl must not contain embedded credentials`);
      }
    } catch {
      return invalid(`runtime '${agent}' modelsUrl is not a valid URL`);
    }
  }
  if (r.catalogPresetId !== undefined && !isCatalogPresetId(r.catalogPresetId))
    return invalid(`runtime '${agent}' catalogPresetId invalid`);
  if (
    r.piCatalogProviderId !== undefined &&
    (agent !== 'pi' ||
      typeof r.piCatalogProviderId !== 'string' ||
      !/^[a-z0-9-]+$/.test(r.piCatalogProviderId))
  ) {
    return invalid(`runtime '${agent}' piCatalogProviderId invalid`);
  }
  return { ok: true };
}

/** 校验用户填写的鉴权描述符（OAuth 部分与目录校验保持同规则）。 */
function validateAuthSection(auth: unknown): ValidationResult {
  if (!auth || typeof auth !== 'object') return invalid('auth must be an object');
  const a = auth as Record<string, unknown>;
  if (a.native !== undefined) {
    return a.method === 'oauth' && ['codex', 'claude', 'xai'].includes(String(a.native)) && a.oauth === undefined
      ? { ok: true }
      : invalid('native subscription auth requires oauth method without a generic descriptor');
  }
  if (a.method !== 'apiKey' && a.method !== 'oauth' && a.method !== 'none') {
    return invalid("auth.method must be 'apiKey' | 'oauth' | 'none'");
  }
  if (a.method === 'apiKey' || a.method === 'none') {
    if (a.oauth !== undefined) return invalid(`auth.oauth not allowed for ${a.method} method`);
    return { ok: true };
  }
  const d = a.oauth;
  if (!d || typeof d !== 'object') return invalid('auth.oauth required for oauth method');
  const o = d as Record<string, unknown>;
  const flow = o.flow ?? 'authorization-code';
  if (flow !== 'authorization-code' && flow !== 'device-code') {
    return invalid("auth.oauth.flow must be 'authorization-code' | 'device-code'");
  }
  const allowedFields = new Set(
    flow === 'device-code'
      ? [
          'flow',
          'tokenUrl',
          'clientId',
          'scopes',
          'modelsDiscoveryUrl',
          'deviceAuthorizationUrl',
          'extraDeviceParams',
        ]
      : [
          'flow',
          'tokenUrl',
          'clientId',
          'scopes',
          'modelsDiscoveryUrl',
          'authorizeUrl',
          'redirectPort',
          'extraAuthParams',
        ],
  );
  const unknownField = Object.keys(o).find((field) => !allowedFields.has(field));
  if (unknownField) return invalid(`auth.oauth.${unknownField} is not allowed`);
  if (
    flow === 'authorization-code' &&
    (o.deviceAuthorizationUrl !== undefined || o.extraDeviceParams !== undefined)
  ) {
    return invalid('auth.oauth device-code fields not allowed for authorization-code');
  }
  if (
    flow === 'device-code' &&
    (o.authorizeUrl !== undefined ||
      o.extraAuthParams !== undefined ||
      o.redirectPort !== undefined)
  ) {
    return invalid('auth.oauth authorization-code fields not allowed for device-code');
  }
  for (const field of ['tokenUrl', 'clientId', 'scopes'] as const) {
    if (typeof o[field] !== 'string' || (field !== 'scopes' && (o[field] as string).trim().length === 0)) {
      return invalid(`auth.oauth.${field} required`);
    }
  }
  const endpointFields =
    flow === 'device-code'
      ? (['deviceAuthorizationUrl', 'tokenUrl'] as const)
      : (['authorizeUrl', 'tokenUrl'] as const);
  for (const field of endpointFields) {
    if (typeof o[field] !== 'string' || (o[field] as string).trim().length === 0) {
      return invalid(`auth.oauth.${field} required`);
    }
    try {
      const u = new URL(o[field] as string);
      // OAuth 端点强制 https:回调虽在回环,但授权码/token 交换绝不能明文出网。
      if (u.protocol !== 'https:' || u.username || u.password) {
        return invalid(`auth.oauth.${field} must be https`);
      }
    } catch {
      return invalid(`auth.oauth.${field} is not a valid URL`);
    }
  }
  if (o.redirectPort !== undefined) {
    if (
      flow !== 'authorization-code' ||
      typeof o.redirectPort !== 'number' ||
      !Number.isInteger(o.redirectPort) ||
      o.redirectPort <= 0 ||
      o.redirectPort >= 65536
    ) {
      return invalid('auth.oauth.redirectPort invalid');
    }
  }
  for (const field of ['extraAuthParams', 'extraDeviceParams'] as const) {
    if (o[field] === undefined) continue;
    if (!o[field] || typeof o[field] !== 'object' || Array.isArray(o[field])) {
      return invalid(`auth.oauth.${field} invalid`);
    }
    if (
      Object.values(o[field] as Record<string, unknown>).some((value) => typeof value !== 'string')
    ) {
      return invalid(`auth.oauth.${field} invalid`);
    }
    const collision = findReservedOAuthExtraParam(o[field] as Record<string, unknown>, flow);
    if (collision) {
      return invalid(`auth.oauth.${field} cannot override '${collision}'`);
    }
  }
  if (o.modelsDiscoveryUrl !== undefined) {
    try {
      const url = new URL(String(o.modelsDiscoveryUrl));
      if (
        typeof o.modelsDiscoveryUrl !== 'string' ||
        url.protocol !== 'https:' ||
        url.username ||
        url.password
      ) {
        return invalid('auth.oauth.modelsDiscoveryUrl must be https');
      }
    } catch {
      return invalid('auth.oauth.modelsDiscoveryUrl is not a valid URL');
    }
  }
  return { ok: true };
}

/** 纯函数：校验一份自定义供应商配置的结构合法性（per-runtime）。 */
export function validateCustomProviderConfig(
  config: unknown,
  options: { allowLegacyXai?: boolean } = {},
): ValidationResult {
  if (!config || typeof config !== 'object') return invalid('config must be an object');
  const c = config as Record<string, unknown>;

  if (typeof c.id !== 'string' || c.id.length === 0) return invalid('id required');
  if (c.id.length > MAX_ID_LEN) return invalid(`id too long (max ${MAX_ID_LEN})`);
  if (!CUSTOM_PROVIDER_ID_RE.test(c.id)) return invalid('id must match /^[a-z0-9_-]+$/');
  if (RESERVED_IDS.has(c.id) && !(c.id === 'xai' && options.allowLegacyXai === true)) {
    return invalid(`id '${c.id}' is reserved`);
  }

  if (typeof c.name !== 'string' || c.name.trim().length === 0) return invalid('name required');
  if (c.name.length > MAX_NAME_LEN) return invalid(`name too long (max ${MAX_NAME_LEN})`);

  if (c.auth !== undefined) {
    const a = validateAuthSection(c.auth);
    if (!a.ok) return a;
  }

  if (!c.runtimes || typeof c.runtimes !== 'object' || Array.isArray(c.runtimes)) {
    return invalid('runtimes required');
  }
  const rts = c.runtimes as Record<string, unknown>;
  const keys = Object.keys(rts);
  const native = (c.auth as { native?: string } | undefined)?.native;
  if (native === 'claude' || native === 'xai') {
    const agent = native === 'claude' ? 'claude-code' : 'codex';
    const route = rts[agent] as Record<string, unknown> | undefined;
    const baseUrl = native === 'claude' ? 'https://api.anthropic.com' : 'https://api.x.ai/v1';
    const wire = native === 'claude' ? 'anthropic-messages' : 'openai-responses';
    if (keys.length !== 1 || !route || route.baseUrl !== baseUrl || route.wireProtocol !== wire
      || route.headers || route.modelsUrl || route.requestPath
      || !Array.isArray(route.models) || route.models.length !== 0) {
      return invalid('native subscription accounts require their fixed runtime route and shared catalog');
    }
  }
  if ((c.auth as { native?: string } | undefined)?.native === 'codex') {
    const codex = rts.codex as Record<string, unknown> | undefined;
    if (keys.length !== 1 || !codex || codex.baseUrl !== 'https://chatgpt.com/backend-api/codex'
      || codex.headers || codex.modelsUrl || codex.requestPath
      || codex.wireProtocol !== 'openai-responses'
      || (Array.isArray(codex.models) && codex.models.some((model) => model?.route))) {
      return invalid('native Codex accounts require the fixed Codex runtime route');
    }
  }
  if (keys.length === 0) return invalid('at least one runtime required');
  for (const k of keys) {
    if (!VALID_AGENTS.includes(k as AgentKind)) return invalid(`invalid runtime '${k}'`);
    const r = validateRuntime(k, rts[k]);
    if (!r.ok) return r;
  }
  return validateNoAuthLoopbackBoundary(
    c.auth as CustomProviderConfig['auth'],
    rts as Partial<Record<AgentKind, CustomProviderRuntimeConfig>>,
  );
}

/** 规整单个 runtime（trim baseUrl、去重 models、裁 headers）。 */
function normalizeRuntime(
  agent: AgentKind,
  rt: CustomProviderRuntimeConfig,
): CustomProviderRuntimeConfig {
  const seen = new Set<string>();
  const models = rt.models
    .map((m) => ({
      id: m.id.trim(),
      name: m.name.trim(),
      ...pickModelMetadata({ ...m, name: m.name.trim() }),
      ...(m.discoveredMetadata ? { discoveredMetadata: m.discoveredMetadata } : {}),
      ...(m.opaqueModelId === true ? { opaqueModelId: true as const } : {}),
      ...(m.listedUpstream === true ? { listedUpstream: true as const } : {}),
      ...(m.missingUpstream === true ? { missingUpstream: true as const } : {}),
      ...(validDiscoveredModelSource(m.discoveredSource) ? { discoveredSource: m.discoveredSource } : {}),
      ...(typeof m.supportsUltrafastMode === 'boolean'
        ? { supportsUltrafastMode: m.supportsUltrafastMode } : {}),
      ...(m.discoveredCost ? { discoveredCost: m.discoveredCost } : {}),
      ...(m.nameExplicit === true ? { nameExplicit: true } : {}),
      ...(m.interfaceId ? { interfaceId: m.interfaceId } : {}),
      ...(m.api ? { api: m.api } : {}),
      ...(agent === 'pi' && m.piApi ? { piApi: m.piApi } : {}),
      ...(m.route
        ? {
            route: {
              baseUrl: m.route.baseUrl.trim(),
              wireProtocol: m.route.wireProtocol,
              ...(m.route.requestPath?.trim() ? { requestPath: m.route.requestPath.trim() } : {}),
            },
          }
        : {}),
      ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
      ...(typeof m.defaultEnabled === 'boolean' ? { defaultEnabled: m.defaultEnabled } : {}),
      ...(typeof m.supportsImageInput === 'boolean'
        ? { supportsImageInput: m.supportsImageInput }
        : {}),
      ...(m.reasoning === true
        ? {
            reasoning: true,
            ...(m.reasoningEfforts ? { reasoningEfforts: [...m.reasoningEfforts] } : {}),
            ...(m.reasoningDefaultEffort
              ? { reasoningDefaultEffort: m.reasoningDefaultEffort }
              : {}),
          }
        : m.reasoning === false
          ? { reasoning: false }
          : {}),
      ...(m.thinkingToggle === true ? { thinkingToggle: true } : {}),
    }))
    .filter((m) => {
      if (!m.id || !m.name || seen.has(m.id)) return false;
      seen.add(m.id);
      return true;
    });
  const out: CustomProviderRuntimeConfig = {
    baseUrl: rt.baseUrl.trim(),
    models,
    ...(rt.catalogPresetId ? { catalogPresetId: rt.catalogPresetId } : {}),
  };
  if (rt.wireProtocol) out.wireProtocol = rt.wireProtocol;
  if (rt.supportsDeferredTools === true && isClaudeMessagesRuntime(agent, rt.wireProtocol)) {
    out.supportsDeferredTools = true;
  }
  if (agent === 'codex' && rt.supportsImageGeneration === true) {
    out.supportsImageGeneration = true;
  }
  if (rt.imageApi === 'openai-images') out.imageApi = rt.imageApi;
  if (isProviderVideoApi(rt.videoApi)) out.videoApi = rt.videoApi;
  if (agent !== 'pi' && rt.requestPath && rt.requestPath.trim()) {
    out.requestPath = rt.requestPath.trim();
  }
  if (rt.modelsUrl && rt.modelsUrl.trim()) out.modelsUrl = rt.modelsUrl.trim();
  if (agent === 'pi' && rt.piCatalogProviderId) out.piCatalogProviderId = rt.piCatalogProviderId;
  return out;
}

/** 把校验通过的输入收敛成规整的 CustomProviderConfig（按固定 agent 序）。 */
function normalizeConfig(config: CustomProviderConfig): CustomProviderConfig {
  const runtimes: Partial<Record<AgentKind, CustomProviderRuntimeConfig>> = {};
  for (const agent of VALID_AGENTS) {
    const rt = config.runtimes[agent];
    if (rt) runtimes[agent] = normalizeRuntime(agent, rt);
  }
  const out: CustomProviderConfig = { id: config.id, name: config.name.trim(), runtimes };
  // auth 规整：apiKey（默认形态）不落 auth 字段；none / oauth 显式落盘。
  if (config.auth?.method === 'oauth' && config.auth.native) {
    out.auth = { method: 'oauth', native: config.auth.native };
  } else if (config.auth?.method === 'oauth' && config.auth.oauth) {
    const d = config.auth.oauth;
    let oauth: OAuthProviderDescriptor;
    if (d.flow === 'device-code') {
      oauth = {
        flow: 'device-code',
        deviceAuthorizationUrl: d.deviceAuthorizationUrl.trim(),
        tokenUrl: d.tokenUrl.trim(),
        clientId: d.clientId.trim(),
        scopes: d.scopes.trim(),
      };
      if (d.extraDeviceParams && Object.keys(d.extraDeviceParams).length > 0) {
        oauth.extraDeviceParams = { ...d.extraDeviceParams };
      }
    } else {
      oauth = {
        ...(d.flow === 'authorization-code' ? { flow: 'authorization-code' as const } : {}),
        authorizeUrl: d.authorizeUrl.trim(),
        tokenUrl: d.tokenUrl.trim(),
        clientId: d.clientId.trim(),
        scopes: d.scopes.trim(),
      };
      if (d.redirectPort !== undefined) oauth.redirectPort = d.redirectPort;
      if (d.extraAuthParams && Object.keys(d.extraAuthParams).length > 0) {
        oauth.extraAuthParams = { ...d.extraAuthParams };
      }
    }
    if (d.modelsDiscoveryUrl) oauth.modelsDiscoveryUrl = d.modelsDiscoveryUrl.trim();
    out.auth = { method: 'oauth', oauth };
  } else if (config.auth?.method === 'none') {
    out.auth = { method: 'none' };
  }
  return out;
}

/**
 * 官方目录标记只适用于用户尚未改写的预设快照。所有写入口都在 main 再比一次旧值，
 * 避免非当前设置页（移动端、旧 renderer、异步发现）改了路由或模型后仍保留 marker，
 * 继而在 Pi 启动时用官方模型整条覆盖用户显式配置。
 */
function invalidateEditedProviderMetadata(
  previous: CustomProviderConfig,
  next: CustomProviderConfig,
): CustomProviderConfig {
  // Discovery quotes belong to a route. Editing an endpoint must not relabel its old price.
  // Fresh discoveries with changed values are preserved; explicit user prices live elsewhere.
  const routeKey = (runtime: CustomProviderRuntimeConfig, model: ProviderRuntimeModelConfig) => JSON.stringify([
    (model.route?.baseUrl ?? runtime.baseUrl).replace(/\/+$/, ''),
    model.route?.wireProtocol ?? runtime.wireProtocol,
    model.route?.requestPath ?? runtime.requestPath ?? '',
  ]);
  for (const agent of VALID_AGENTS) {
    const before = previous.runtimes[agent];
    const after = next.runtimes[agent];
    if (!before || !after) continue;
    const context = (runtime: CustomProviderRuntimeConfig, auth: CustomProviderConfig['auth']) =>
      JSON.stringify([runtime.baseUrl, runtime.modelsUrl, runtime.headers, runtime.wireProtocol, runtime.requestPath,
        auth?.method === 'apiKey' || !auth ? null : auth]);
    if (context(before, previous.auth) !== context(after, next.auth)) {
      // A different endpoint is a different catalog: drop source receipts and the
      // #11298 upstream-listing marker so its absences are never offered as withdrawals.
      after.models = after.models.map(({ discoveredSource: _source, listedUpstream: _listed, missingUpstream: _missing, ...model }) => model);
    }
    after.models = after.models.map(model => {
      const old = before.models.find(row => row.id === model.id);
      if (old && routeKey(before, old) !== routeKey(after, model) && model.discoveredSource) {
        const { discoveredSource: _source, ...rest } = model;
        model = rest;
      }
      if (!old?.discoveredCost || routeKey(before, old) === routeKey(after, model) ||
          JSON.stringify(old.discoveredCost) !== JSON.stringify(model.discoveredCost)) return model;
      const copy = { ...model };
      delete copy.discoveredCost;
      return copy;
    });
  }
  const previousPi = previous.runtimes.pi;
  const nextPi = next.runtimes.pi;
  if (
    !previousPi?.piCatalogProviderId ||
    !nextPi?.piCatalogProviderId ||
    previousPi.piCatalogProviderId !== nextPi.piCatalogProviderId
  )
    return next;
  const normalizeBaseUrl = (value: string) => value.trim().replace(/\/+$/, '');
  // Removing some models (e.g. confirmed withdrawals, #11298) leaves the remaining
  // catalog-backed rows untouched; official metadata is looked up per remaining ID.
  // Replacements, additions alongside removals and emptying the list still clear it.
  const previousPiIds = new Set(previousPi.models.map((model) => model.id));
  const nextPiIds = new Set(nextPi.models.map((model) => model.id));
  const onlyRemoved = nextPiIds.size > 0 && [...nextPiIds].every((id) => previousPiIds.has(id))
    && preservesPiCatalogModels(previousPi.models.filter((model) => nextPiIds.has(model.id)), nextPi.models);
  const unchanged =
    normalizeBaseUrl(previousPi.baseUrl) === normalizeBaseUrl(nextPi.baseUrl) &&
    effectivePiWireProtocol(previousPi.wireProtocol) ===
      effectivePiWireProtocol(nextPi.wireProtocol) &&
    (preservesPiCatalogModels(previousPi.models, nextPi.models) || onlyRemoved);
  if (unchanged) return next;
  const pi = { ...nextPi };
  delete pi.piCatalogProviderId;
  return { ...next, runtimes: { ...next.runtimes, pi } };
}

/**
 * Apply user-confirmed withdrawals (#11298) to the latest saved connection. Only rows
 * that are still marked `listedUpstream`, have no per-model route and no manual name
 * are removed; anything changed since the review (re-listed elsewhere, new endpoint or
 * key cleared the marker, edited into a manual route) is kept.
 */
export function removeConfirmedWithdrawnModels(
  latest: CustomProviderConfig,
  targets: readonly { agent: AgentKind; modelId: string }[],
): { config: CustomProviderConfig; removed: { agent: AgentKind; modelId: string }[]; goneIds: string[] } {
  const config = structuredClone(latest);
  const removed: { agent: AgentKind; modelId: string }[] = [];
  for (const agent of VALID_AGENTS) {
    const runtime = config.runtimes[agent];
    if (!runtime) continue;
    const ids = new Set(targets.filter((target) => target.agent === agent).map((target) => target.modelId));
    if (!ids.size) continue;
    runtime.models = runtime.models.filter((model) => {
      // missingUpstream is the latest refresh's absence receipt; a relisted row lost it.
      if (!ids.has(model.id) || model.listedUpstream !== true || model.missingUpstream !== true
        || model.route || model.nameExplicit) return true;
      removed.push({ agent, modelId: model.id });
      return false;
    });
  }
  const remaining = new Set(Object.values(config.runtimes).flatMap((runtime) => runtime?.models.map((model) => model.id) ?? []));
  const goneIds = [...new Set(removed.map(({ modelId }) => modelId))].filter((id) => !remaining.has(id));
  return { config, removed, goneIds };
}

/**
 * 把授权后自动发现的模型 additions-only 合并进自定义供应商配置的指定 runtime（纯函数）。
 * 已有 id first-wins（用户手填 / 上次发现的条目不被覆盖）；无新增返回 null（调用方免写库）。
 * 持久化发现结果是自定义 OAuth 供应商「重启后模型仍在」的保证——内存 augment 会随进程消失。
 */
export function mergeDiscoveredModelsIntoConfig(
  config: CustomProviderConfig,
  agent: AgentKind,
  discovered: DiscoveredModel[],
): CustomProviderConfig | null {
  const rt = config.runtimes[agent];
  if (!rt) return null;
  const models = mergeDiscoveredRuntimeModels(rt.models, discovered);
  return JSON.stringify(models) === JSON.stringify(rt.models)
    ? null
    : {
        ...config,
        runtimes: { ...config.runtimes, [agent]: { ...rt, models } },
      };
}

/** Called only after an explicit native login commits a different identity. */
export function clearCodexAccountUltrafast(config: CustomProviderConfig): CustomProviderConfig {
  const runtime = config.runtimes.codex;
  if (config.auth?.native !== 'codex' || !runtime) return config;
  return { ...config, runtimes: { ...config.runtimes, codex: {
    ...runtime, models: runtime.models.map(model => ({ ...model, supportsUltrafastMode: false })),
  } } };
}

/** A CAS miss/owner switch rejects the replacement login instead of keeping an old grant. */
export async function revokeCodexAccountUltrafast(
  providerId: string,
  sameOwner: () => boolean,
): Promise<boolean> {
  if (!sameOwner()) return false;
  const previous = await getCustomProvider(providerId);
  if (!sameOwner() || !previous || previous.auth?.native !== 'codex') return false;
  return updateCustomProviderIfUnchanged(providerId, previous, clearCodexAccountUltrafast(previous));
}

/** 安全解析 auth 列 JSON（坏数据 / 结构不完整兜底为 undefined = API key 历史形态）。 */
function parseAuth(raw: string | null): CustomProviderConfig['auth'] {
  if (!raw) return undefined;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const r = validateAuthSection(v);
  if (!r.ok) return undefined;
  const a = v as CustomProviderConfig['auth'];
  if (a?.method === 'oauth' || a?.method === 'none') return a;
  return undefined;
}

/**
 * 计算写回的 `updatedAt`：既要严格大于库里的旧值（`updateCustomProviderIfUnchanged` 依赖它
 * 做乐观锁），也要不早于当前时刻。
 *
 * 必须先转数值再 +1：`updated_at` 列声明为 INTEGER，但 SQLite 非 STRICT 表允许存入文本，
 * 而 `rowToConfig` 只读 id/name/runtimes/auth、不校验该列。一旦某行存的是字符串，
 * `existing.updatedAt + 1` 会退化成字符串拼接，`Math.max` 得到 NaN，写入 NOT NULL 整数列
/** 安全解析 runtimes JSON（坏数据兜底为 {}，逐字段防御）。 */
function parseRuntimes(raw: string): Partial<Record<AgentKind, CustomProviderRuntimeConfig>> {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const obj = v as Record<string, unknown>;
  const out: Partial<Record<AgentKind, CustomProviderRuntimeConfig>> = {};
  for (const agent of VALID_AGENTS) {
    const rt = obj[agent];
    if (!rt || typeof rt !== 'object') continue;
    const r = rt as Record<string, unknown>;
    const baseUrl = typeof r.baseUrl === 'string' ? r.baseUrl : '';
    const models = Array.isArray(r.models)
      ? r.models
          .filter(
            (m): m is Record<string, unknown> =>
              !!m && typeof m === 'object' && typeof (m as { id?: unknown }).id === 'string',
          )
          .map((m) => {
            const route = parseStoredModelRoute(agent, baseUrl, m.route);
            return {
              id: String(m.id),
              name: String(m.name ?? ''),
              ...pickModelMetadata(m),
              ...(typeof m.interfaceId === 'string' && m.interfaceId.trim() && m.interfaceId.length <= 256 ? { interfaceId: m.interfaceId } : {}),
              ...(isPiModelApi(m.api) ? { api: m.api } : {}),
              ...(agent === 'pi' && isPiModelApi(m.piApi) ? { piApi: m.piApi } : {}),
              ...(route ? { route } : {}),
              ...(m.discoveredCost && typeof m.discoveredCost === 'object' && !Array.isArray(m.discoveredCost)
                ? { discoveredCost: Object.fromEntries(Object.entries(m.discoveredCost).filter(([key, value]) =>
                  ['input', 'output', 'cacheRead', 'cacheWrite'].includes(key) && typeof value === 'number' && Number.isFinite(value) && value >= 0)) }
                : {}),
              ...(m.opaqueModelId === true ? { opaqueModelId: true as const } : {}),
              ...(m.listedUpstream === true ? { listedUpstream: true as const } : {}),
              ...(m.missingUpstream === true ? { missingUpstream: true as const } : {}),
              ...(validDiscoveredModelSource(m.discoveredSource) ? { discoveredSource: m.discoveredSource } : {}),
              ...(validModelMetadata(m.discoveredMetadata)
                ? { discoveredMetadata: m.discoveredMetadata }
                : {}),
              ...(typeof m.supportsUltrafastMode === 'boolean'
                ? { supportsUltrafastMode: m.supportsUltrafastMode } : {}),
              ...(m.nameExplicit === true ? { nameExplicit: true } : {}),
              ...(typeof m.contextWindow === 'number' &&
              Number.isFinite(m.contextWindow) &&
              m.contextWindow > 0
                ? { contextWindow: m.contextWindow }
                : {}),
              ...(typeof m.defaultEnabled === 'boolean' ? { defaultEnabled: m.defaultEnabled } : {}),
              ...(typeof m.supportsImageInput === 'boolean'
                ? { supportsImageInput: m.supportsImageInput }
                : {}),
              ...parseStoredReasoningCapability(agent, m),
              ...(m.thinkingToggle === true ? { thinkingToggle: true } : {}),
            };
          })
      : [];
    const entry: CustomProviderRuntimeConfig = {
      ...(isCatalogPresetId(r.catalogPresetId) ? { catalogPresetId: r.catalogPresetId } : {}),
      baseUrl,
      models,
    };
    if (
      typeof r.wireProtocol === 'string' &&
      (r.wireProtocol === 'anthropic-messages' ||
        r.wireProtocol === 'openai-responses' ||
        r.wireProtocol === 'openai-chat' ||
        r.wireProtocol === 'google-generative-ai')
    ) {
      entry.wireProtocol = r.wireProtocol;
    } else if (agent === 'pi' && r.wireProtocol === undefined) {
      // 旧版把 Pi 的缺省协议解释为 Chat。新写入口已要求显式 wireProtocol；仅在读取
      // 历史持久化记录时把旧语义物化，避免运行时重新猜测或按供应商穷举兼容。
      entry.wireProtocol = 'openai-chat';
    }
    if (r.supportsDeferredTools === true && isClaudeMessagesRuntime(agent, r.wireProtocol)) {
      entry.supportsDeferredTools = true;
    }
    if (agent === 'codex' && r.supportsImageGeneration === true) {
      entry.supportsImageGeneration = true;
    }
    if (r.imageApi === 'openai-images') entry.imageApi = r.imageApi;
    if (isProviderVideoApi(r.videoApi)) entry.videoApi = r.videoApi;
    if (agent !== 'pi' && isProviderRequestPath(r.requestPath)) {
      entry.requestPath = r.requestPath;
    }
    if (r.headers && typeof r.headers === 'object' && !Array.isArray(r.headers)) {
      entry.headers = r.headers as Record<string, string>;
    }
    if (typeof r.modelsUrl === 'string' && r.modelsUrl.length > 0) entry.modelsUrl = r.modelsUrl;
    if (
      agent === 'pi' &&
      typeof r.piCatalogProviderId === 'string' &&
      /^[a-z0-9-]+$/.test(r.piCatalogProviderId)
    ) {
      entry.piCatalogProviderId = r.piCatalogProviderId;
    }
    out[agent] = entry;
  }
  return out;
}

function rowToConfig(row: typeof customProviders.$inferSelect): CustomProviderConfig {
  const auth = parseAuth(row.auth);
  const runtimes = parseRuntimes(row.runtimes);
  // #527 之前保存的远程 auth:none 记录保留原始表单数据，供设置页展示和修复。
  // buildUserProvider 会把不满足当前 loopback 边界的 runtime 标成 disabled；路由解析
  // 一律拒绝 disabled 描述符，因此不会把历史远程 endpoint 重新解释成 API-key 路由。
  return {
    id: row.id,
    name: row.name,
    ...(auth ? { auth } : {}),
    runtimes,
  };
}

/** 列出当前账号的全部自定义供应商（按 sortOrder 升序，再按 createdAt）。 */
export async function listCustomProviders(): Promise<CustomProviderConfig[]> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select()
    .from(customProviders)
    .orderBy(asc(customProviders.sortOrder), asc(customProviders.createdAt));
  return rows.map(rowToConfig);
}

/**
 * The exact row each config was read from. A migration that must scrub plaintext headers
 * uses it to CAS its UPDATE: a concurrent edit (the desktop renaming the provider, say) makes
 * the write match zero rows instead of silently overwriting the newer values.
 */
export interface CustomProviderRowIdentity {
  name: string;
  runtimes: string;
  auth: string | null;
  updatedAt: number;
}

/** List configs together with the raw row identity for migration CAS writes. */
export async function listCustomProvidersWithRowIdentity(): Promise<
  Array<{ config: CustomProviderConfig; identity: CustomProviderRowIdentity }>
> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select()
    .from(customProviders)
    .orderBy(asc(customProviders.sortOrder), asc(customProviders.createdAt));
  return rows.map((row) => ({
    config: rowToConfig(row),
    identity: { name: row.name, runtimes: row.runtimes, auth: row.auth, updatedAt: row.updatedAt },
  }));
}

/** 取单个；不存在返回 null。 */
export async function getCustomProvider(id: string): Promise<CustomProviderConfig | null> {
  const db = getDbClient().drizzle;
  const row = await db.select().from(customProviders).where(eq(customProviders.id, id)).get();
  return row ? rowToConfig(row) : null;
}

/** 该 id 是否已存在。 */
export async function customProviderExists(id: string): Promise<boolean> {
  return (await getCustomProvider(id)) != null;
}

/**
 * 新建。调用方须先 `validateCustomProviderConfig` + 处理重名（`customProviderExists`）。
 * 返回入库后的规整配置。
 */
export async function createCustomProvider(
  config: CustomProviderConfig,
  now: number = Date.now(),
  options?: { assertWritable?: () => void },
): Promise<CustomProviderConfig> {
  const c = normalizeConfig(config);
  const dbClient = getDbClient();
  const db = dbClient.drizzle;
  const writer = options?.assertWritable ? drizzleForWrite(dbClient, options.assertWritable) : db;
  const rows = await db.select({ sortOrder: customProviders.sortOrder }).from(customProviders);
  const nextOrder = rows.reduce((max, r) => Math.max(max, r.sortOrder), -1) + 1;
  // Same turn as the dispatch, as in updateCustomProvider.
  options?.assertWritable?.();
  await writer.insert(customProviders).values({
    id: c.id,
    name: c.name,
    runtimes: JSON.stringify(c.runtimes),
    auth: c.auth ? JSON.stringify(c.auth) : null,
    sortOrder: nextOrder,
    createdAt: now,
    updatedAt: now,
  }).run();
  return c;
}

/**
 * 更新（id 不可改）。调用方须先 `validateCustomProviderConfig`。返回更新后的规整配置；
 * 行不存在时返回 null（handler 映射成 NOT_FOUND）。
 */
export async function updateCustomProvider(
  id: string,
  config: CustomProviderConfig,
  now: number = Date.now(),
  options?: { assertWritable?: () => void; expectedRow?: CustomProviderRowIdentity },
): Promise<CustomProviderConfig | null> {
  const dbClient = getDbClient();
  const db = dbClient.drizzle;
  // The scoped builder binds the guard as WorkerThreadTransport's dispatch-time preSend, so a
  // proxy write that is still queued refuses before its SQL leaves the main process.
  const writer = options?.assertWritable ? drizzleForWrite(dbClient, options.assertWritable) : db;
  const expected = options?.expectedRow;
  for (let attempt = 0; attempt < 3; attempt++) {
    const existing = await db.select().from(customProviders).where(eq(customProviders.id, id)).get();
    if (!existing) return null;
    options?.assertWritable?.();
    const previous = rowToConfig(existing);
    const c = invalidateEditedProviderMetadata(previous, normalizeConfig({ ...config, id }));
    const nativeAccount = previous.auth?.native === 'codex' || c.auth?.native === 'codex';
    if (nativeAccount && c.runtimes.codex) {
      // Settings snapshots cannot grant or revoke account-discovered capabilities.
      // Only the main-owned discovery/revocation CAS path may change this field.
      const models = new Map(previous.runtimes.codex?.models.map(model => [model.id, model]));
      c.runtimes.codex.models = c.runtimes.codex.models.map(model => ({
        ...model,
        supportsUltrafastMode: previous.auth?.native === 'codex' && c.auth?.native === 'codex'
          && models.get(model.id)?.supportsUltrafastMode === true,
      }));
    }
    const expectedConditions = expected
      ? [
          eq(customProviders.name, expected.name),
          eq(customProviders.runtimes, expected.runtimes),
          expected.auth === null
            ? isNull(customProviders.auth)
            : eq(customProviders.auth, expected.auth),
          eq(customProviders.updatedAt, expected.updatedAt),
        ]
      : [];
    // Same turn as the dispatch: in-process clients execute right after this, and a queued
    // proxy write rechecks through its bound preSend before the SQL is sent.
    options?.assertWritable?.();
    const result = await writer
      .update(customProviders)
      .set({
        name: c.name,
        runtimes: JSON.stringify(c.runtimes),
        auth: c.auth ? JSON.stringify(c.auth) : null,
        updatedAt: nextUpdatedAt(now, existing.updatedAt),
      })
      .where(nativeAccount
        ? and(eq(customProviders.id, id), eq(customProviders.updatedAt, existing.updatedAt), ...expectedConditions)
        : and(eq(customProviders.id, id), ...expectedConditions))
      .run();
    if (result.changes === 1) return c;
    if (expected) {
      // Another writer replaced the row we read (a desktop rename during the header migration,
      // say). Keep its values and answer with the newest row instead of overwriting it.
      const latest = await db.select().from(customProviders).where(eq(customProviders.id, id)).get();
      return latest ? rowToConfig(latest) : null;
    }
    if (!nativeAccount) return c;
    // A discovery/revocation raced this write. Merge against the latest grant.
  }
  throw new Error('Provider changed while saving settings; retry the update');
}

/**
 * 仅当配置仍与调用方读取的快照一致时更新。供 OAuth 登录后的异步模型发现使用：
 * 用户若在网络请求期间编辑了供应商，旧结果不能覆盖新配置。
 */
export async function updateCustomProviderIfUnchanged(
  id: string,
  expected: CustomProviderConfig,
  config: CustomProviderConfig,
  now: number = Date.now(),
  options?: { assertWritable?: () => void; restoreSnapshot?: boolean },
): Promise<boolean> {
  const expectedConfig = normalizeConfig({ ...expected, id });
  const normalized = normalizeConfig({ ...config, id });
  const nextConfig = options?.restoreSnapshot ? normalized : invalidateEditedProviderMetadata(expectedConfig, normalized);
  const dbClient = getDbClient();
  const db = dbClient.drizzle;
  const writer = options?.assertWritable ? drizzleForWrite(dbClient, options.assertWritable) : db;
  const existing = await db.select().from(customProviders).where(eq(customProviders.id, id)).get();
  if (!existing) return false;
  const expectedRuntimes = JSON.stringify(expectedConfig.runtimes);
  const expectedAuth = expectedConfig.auth ? JSON.stringify(expectedConfig.auth) : null;
  if (
    existing.name !== expectedConfig.name ||
    existing.runtimes !== expectedRuntimes ||
    existing.auth !== expectedAuth
  )
    return false;
  options?.assertWritable?.();
  const result = await writer
    .update(customProviders)
    .set({
      name: nextConfig.name,
      runtimes: JSON.stringify(nextConfig.runtimes),
      auth: nextConfig.auth ? JSON.stringify(nextConfig.auth) : null,
      updatedAt: nextUpdatedAt(now, existing.updatedAt),
    })
    .where(and(eq(customProviders.id, id), eq(customProviders.updatedAt, existing.updatedAt)))
    .run();
  return result.changes === 1;
}

/** 删除（幂等：不存在也不报错）。 */
export async function deleteCustomProvider(id: string, options?: { assertWritable?: () => void }): Promise<void> {
  const dbClient = getDbClient();
  const writer = options?.assertWritable ? drizzleForWrite(dbClient, options.assertWritable) : dbClient.drizzle;
  options?.assertWritable?.();
  await writer.delete(customProviders).where(eq(customProviders.id, id)).run();
}
