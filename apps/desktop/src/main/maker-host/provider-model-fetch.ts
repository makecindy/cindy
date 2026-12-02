import { issueModelSourceSnapshot, modelSourceRequestSignature } from './model-source-snapshots.js';
import { codexCatalogVersion } from '../agent-binaries/codexCatalogVersion.js';
import { isLegacySub2apiCatalog } from '../../shared/sub2apiCatalog.js';
import { copilotModelsRequest, resolveCopilotAccountUrl } from './copilot-account-url.js';
import { collectModelDiscoveryPagesWithStatus } from './model-discovery-pages.js';
import { GLM_API_BASE, GLM_REALTIME_FLASH, isGlmApiBase, isGlmPresetRoute } from '../../shared/glmRealtimeDiscovery.js';
import type { GlmFlashAccess } from '../voice-conversation/glmFlashProbe.js';
import type { DiscoveredModel } from '@cindy/model-providers';
/**
 * provider-model-fetch —— 供应商「获取模型列表」（自定义供应商表单消费）。
 *
 * 设计要点：
 *   - 与 OAuth 自动发现（generic-oauth.discoverGenericOAuthModels）同一套端点推导
 *     （`deriveModelsDiscoveryUrl`）与响应解析（`parseModelsListResponse`），差异只在
 *     鉴权：本模块吃表单透传的 API key（不落盘），头组合对齐 provider-diagnostics
 *     的 `buildProbeRequest`（cc 同时带 x-api-key + Bearer + anthropic-version，codex 只带 Bearer）。
 *   - 查询型结构化返回（规则 13 例外条款，同 test-connection）：renderer 需要 code
 *     渲染 providerError.* 分类文案。
 *   - fetch 可注入（单测不联网）。
 */

import {
  parseModelsListResponse,
  isLoopbackProviderUrl,
  isOpenRouterModelsUrl,
  type AgentKind,
  type ProviderWireProtocol,
  type Provider,
} from '@cindy/model-providers';

import { classifyProviderError, providerNetworkErrorCode, type ProviderErrorCode } from '../../shared/providerErrors.js';
import {
  deriveModelsDiscoveryUrl,
  readGenericOAuthAccessToken,
} from './generic-oauth.desktop.js';
import { outboundFetch } from './outbound-fetch.desktop.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';

/** 拉取超时（与 test-connection 探测同量级）。 */
const FETCH_TIMEOUT_MS = 10_000;
/** 失败响应体最多读取的字节数（分类只看前几 KB）。 */
const MAX_ERROR_BODY_BYTES = 16 * 1024;
const INVALID_DISCOVERY_URL = 'model discovery requires HTTP(S) URLs without embedded credentials';
const OPENAI_MODELS_URL = 'https://api.openai.com/v1/models';
const OPENAI_MODEL_LIST_TTL_MS = 5 * 60_000;
const openAiModelLists = new WeakMap<typeof fetch, Map<string, {
  ids: ReadonlySet<string>; complete: boolean; expires: number;
}>>();

function officialOpenAiModelsKey(url: string, init: RequestInit): string | undefined {
  if (!url.startsWith(OPENAI_MODELS_URL)) return;
  if (url !== OPENAI_MODELS_URL && url !== `${OPENAI_MODELS_URL}?client_version=${codexCatalogVersion()}`) return;
  if (!/^Bearer \S+$/i.test(new Headers(init.headers).get('authorization') ?? '')
    || isAppSessionBoundaryPending()) return;
  // The official generic and Codex catalog URLs are equivalent. All effective
  // headers, including project and organization, still bind the memory entry.
  return `${activeOwnerScopeKey()}:${modelSourceRequestSignature(OPENAI_MODELS_URL, init)}`;
}

export function openAiModelsRequestKey(spec: ProviderModelsFetchSpec): string | undefined {
  const { url, init } = buildModelsFetchRequest(spec);
  return officialOpenAiModelsKey(url, init);
}

export function recentOpenAiModelList(key: string, fetchImpl: typeof fetch = outboundFetch) {
  const cache = openAiModelLists.get(fetchImpl);
  const listing = cache?.get(key);
  if (listing && listing.expires > Date.now()) return listing;
  cache?.delete(key);
}

export function invalidateOpenAiModelList(key: string, fetchImpl: typeof fetch = outboundFetch): void {
  openAiModelLists.get(fetchImpl)?.delete(key);
}

function isOfficialOpenAiModelList(value: unknown): boolean {
  const list = value as { object?: unknown; data?: unknown; error?: unknown } | null;
  return list?.object === 'list' && list.error == null && Array.isArray(list.data)
    && list.data.every(entry => entry && typeof entry.id === 'string' && entry.id.trim() === entry.id && entry.id !== '');
}

const COMMAND_CODE_MODELS_URL = 'https://api.commandcode.ai/provider/v1/models';

// Share only in-flight HTTP responses from these common catalogs, not agent-bound
// provenance receipts. Every caller keeps its own parsing/error policy below.
const sharedModelReads = new WeakMap<typeof fetch, Map<string, {
  response: Promise<Response>;
  consumers: number;
}>>();

async function fetchModelsResponse(url: string, init: RequestInit, fetchImpl: typeof fetch): Promise<Response> {
  if (url !== 'https://inference.hinoki.security/v1/models'
    && url !== 'https://tokenrhythm.studio/v1/models' && url !== COMMAND_CODE_MODELS_URL) return fetchImpl(url, init);
  // Command Code's public view still belongs to the active application's
  // request lifetime. Never adopt a prior owner's response after a switch.
  const ownerKey = url === COMMAND_CODE_MODELS_URL ? activeOwnerScopeKey() : '';
  if (ownerKey && isAppSessionBoundaryPending()) return fetchImpl(url, init);
  let reads = sharedModelReads.get(fetchImpl);
  if (!reads) { reads = new Map(); sharedModelReads.set(fetchImpl, reads); }
  // The existing process-local HMAC includes all effective headers (including
  // credentials) without retaining plaintext keys in the map key. Never share
  // across redirect policies or injected transport/credential-owner closures.
  const signature = `${ownerKey}:${modelSourceRequestSignature(url, init)}:${init.redirect ?? 'follow'}`;
  let read = reads.get(signature);
  if (!read) {
    read = { response: Promise.resolve().then(() => fetchImpl(url, init)), consumers: 0 };
    reads.set(signature, read);
  }
  read.consumers++;
  try {
    return (await read.response).clone();
  } finally {
    if (--read.consumers === 0) {
      reads.delete(signature);
      // Each consumer owns a clone. Release the unused original branch without
      // awaiting stream tee cancellation, which waits for the clones to finish.
      void read.response.then(response => response.body?.cancel().catch(() => undefined), () => undefined);
    }
  }
}

/** 一次「获取模型列表」的完整参数（表单值内存透传，不落盘）。 */
export interface ProviderModelsFetchSpec {
  /** Add-flow callers distinguish an empty directory from an invalid response. */
  allowEmpty?: boolean;
  agent: AgentKind;
  /** 上游 wire protocol；用于区分 Codex 原生 OpenAI 与 Anthropic Messages 桥。 */
  wireProtocol?: ProviderWireProtocol;
  baseUrl: string;
  /** 表单态鉴权方式；main IPC 用它强制 none 只访问 loopback。 */
  authMethod?: 'apiKey' | 'oauth' | 'none';
  /** 显式列模型端点（预设 / 配置的 modelsUrl）；缺省由 baseUrl 推导 `…/v1/models`。 */
  modelsUrl?: string | null;
  /** 用户 API key；缺省 = 不注入鉴权头（端点可能靠自定义 headers 鉴权）。 */
  apiKey?: string | null;
  /** 附加请求头（自定义供应商的 headers 配置）。 */
  headers?: Record<string, string>;
  /**
   * 已保存自定义供应商 id：给出时 main 侧按 (id, agent) 读取已存的 main-only 鉴权请求头
   * 并并入 `headers`，无需 renderer 回读明文头（headers 是 main-only 密文，见
   * isRendererAccessibleSafeStorageKey）。仅用于“刷新模型”复用已存请求头鉴权的端点。
   */
  savedProviderId?: string;
  /** Per-gesture ID shared by the runtimes of one saved Settings refresh. */
  refreshBatch?: string;
  catalogPresetId?: string;
  /** Main-only hook for interactive discovery on the normal GLM API. */
  probeGlmFlash?: () => Promise<GlmFlashAccess>;
  /** Main-only import constraints; ordinary settings discovery keeps its existing policy. */
  redirect?: 'error';
  responseByteLimit?: number;
  /** Main-only guard for reads that outlive a saved credential or owner. */
  isCurrent?: () => boolean;
}

/** 结构化结果（查询型返回：renderer 需要 code 渲染分类文案，不走 throwIpcError）。 */
export interface ProviderModelsFetchResult {
  ok: boolean;
  /** 拉到的模型清单（ok=true 时给出；已按 id 去重;contextWindow 为端点声明的上下文长度,尽力提取）。 */
  models?: DiscoveredModel[];
  /**
   * true only when every advertised page was read (no failed, refused or capped page).
   * Absent means unknown: callers must not infer that a missing model was withdrawn.
   */
  complete?: boolean;
  /** A supplemental check is independent of ordinary HTTP pagination. */
  glmFlashProbe?: Exclude<GlmFlashAccess, 'available'>;
  /** Saved-provider fetches only: opaque receipt binding this listing to the credential generation. */
  listingReceipt?: string;
  /** 失败分类码（ok=false 时给出）。 */
  code?: ProviderErrorCode;
  /** HTTP 状态码（网络层失败时缺省）。 */
  status?: number;
  /** 上游原始信息摘要（详情展开用，UI 主文案走 i18n）。 */
  detail?: string;
}

/** Refresh a saved OAuth connection using only Main's route and credential snapshot. */
export async function fetchSavedOAuthProviderModels(
  provider: Provider | undefined,
  agent: AgentKind,
  storageProviderId: string,
  isCurrent: () => boolean,
  fetchImpl: typeof fetch = outboundFetch,
  headers?: Record<string, string>,
): Promise<ProviderModelsFetchResult> {
  const oauth = provider?.auth.oauth;
  const route = provider?.routing[agent];
  if (provider?.source !== 'user' || provider.auth.method !== 'oauth' || !oauth || !route || route.disabled || !isCurrent()) {
    return { ok: false, code: 'AUTH_INVALID' };
  }
  let token: string | null;
  try {
    token = await readGenericOAuthAccessToken(storageProviderId, oauth);
  } catch {
    return { ok: false, code: 'AUTH_INVALID' };
  }
  // A token refresh can outlive logout, account switching, or edits to this connection.
  // Never use the old endpoint snapshot with credentials from the new owner/configuration.
  if (!isCurrent()) return { ok: false, code: 'AUTH_INVALID' };
  if (!token) return { ok: false, code: 'AUTH_INVALID' };
  const modelsUrl = route.modelsUrl ?? oauth.modelsDiscoveryUrl;
  const result = await fetchProviderModels({
    agent,
    baseUrl: resolveCopilotAccountUrl(route.upstream, token),
    modelsUrl: modelsUrl ? resolveCopilotAccountUrl(modelsUrl, token) : modelsUrl,
    wireProtocol: route.wireProtocol,
    authMethod: 'oauth',
    apiKey: token,
    headers,
    redirect: 'error',
  }, async (url, init) => {
    // Pagination and the separate speech catalog may run after the first reply.
    // Revoke the captured credentials before another request if ownership changed.
    if (!isCurrent()) throw new Error('Provider model refresh is no longer current');
    return fetchImpl(url, init);
  });
  return isCurrent() ? result : { ok: false, code: 'AUTH_INVALID' };
}

/** origin 不含 userinfo；先独立验证地址，错误中不带原始 URL 或解析器异常。 */
function parseModelsFetchUrl(value: string): URL {
  try {
    const url = new URL(value);
    if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) {
      return url;
    }
  } catch {
    // URL 解析器的异常可能包含凭据，只返回固定的校验说明。
  }
  throw new Error(INVALID_DISCOVERY_URL);
}

function withoutCredentialHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    const lower = name.toLowerCase();
    if (lower !== 'authorization' && lower !== 'x-api-key' && lower !== 'xi-api-key' && lower !== 'x-goog-api-key') normalized[lower] = value;
  }
  return normalized;
}

function normalizedHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    normalized[name.toLowerCase()] = value;
  }
  return normalized;
}

/** 构造列模型请求（纯函数，单测直断言）。鉴权头组合与 buildProbeRequest 同口径。 */
export function buildModelsFetchRequest(spec: ProviderModelsFetchSpec): {
  url: string;
  init: RequestInit;
} {
  const baseUrl = parseModelsFetchUrl(spec.baseUrl);
  const explicit = spec.modelsUrl?.trim();
  const modelsUrl = explicit ? parseModelsFetchUrl(explicit) : null;
  // Earlier Sub2API presets persisted this exact versioned URL on all engines.
  const staleSub2apiDefault = modelsUrl && modelsUrl.origin !== baseUrl.origin &&
    /\/(?:v1|backend-api\/codex)\/models$/.test(modelsUrl.pathname) &&
    modelsUrl.search === '?client_version=0.147.0' && !modelsUrl.hash;
  const sub2apiDefault = spec.catalogPresetId === 'sub2api' &&
    (!explicit || isLegacySub2apiCatalog(spec) || staleSub2apiDefault);
  // Google's saved compatibility entry is an inference endpoint, not its catalog.
  // Resolve discovery independently, after Main has selected this connection's credentials.
  // The old bundled /openai/models address is normalized too. Other explicit
  // discovery URLs and private proxies remain user-owned.
  const googleCatalog = (!explicit || /^https:\/\/generativelanguage\.googleapis\.com\/v1(?:beta)?\/openai\/models\/?$/.test(explicit)) && baseUrl.origin === 'https://generativelanguage.googleapis.com'
    && /^\/v1(?:beta)?(?:\/openai)?\/?$/.test(baseUrl.pathname);
  const googleProtocol = googleCatalog || spec.wireProtocol === 'google-generative-ai';
  const configuredDiscoveryUrl = googleCatalog
    ? `${baseUrl.origin}${baseUrl.pathname.replace(/\/openai\/?$/, '').replace(/\/+$/, '')}/models`
    : sub2apiDefault
    ? deriveModelsDiscoveryUrl(spec.baseUrl, { clientVersion: codexCatalogVersion() })
    : explicit && modelsUrl?.origin === baseUrl.origin
    ? explicit : spec.wireProtocol === 'google-generative-ai'
      ? `${spec.baseUrl.replace(/\/+$/, '')}/models` : deriveModelsDiscoveryUrl(
        spec.baseUrl,
        !explicit && spec.agent === 'codex'
          && (spec.wireProtocol ?? 'openai-responses') === 'openai-responses'
          && !isLoopbackProviderUrl(spec.baseUrl)
          && baseUrl.origin !== 'https://api.elevenlabs.io'
          && !isOpenRouterModelsUrl(deriveModelsDiscoveryUrl(spec.baseUrl))
          ? { clientVersion: codexCatalogVersion() }
          : undefined,
      );
  const copilot = copilotModelsRequest(configuredDiscoveryUrl);
  const discoveryUrl = copilot?.url ?? configuredDiscoveryUrl;
  const mustStripCredentialHeaders =
    !!spec.apiKey || spec.authMethod === 'none' || spec.authMethod === 'oauth';
  const headers: Record<string, string> = mustStripCredentialHeaders
    ? withoutCredentialHeaders(spec.headers)
    : normalizedHeaders(spec.headers);
  const anthropicMessages =
    spec.wireProtocol === 'anthropic-messages' ||
    (spec.wireProtocol === undefined && spec.agent === 'claude-code');
  const discoveryEndpoint = new URL(discoveryUrl);
  const longcatOpenAiCatalog = discoveryEndpoint.origin === 'https://api.longcat.chat'
    && discoveryEndpoint.pathname.replace(/\/+$/, '') === '/openai/v1/models';
  if (copilot) {
    Object.assign(headers, copilot.headers);
    delete headers['anthropic-version'];
    delete headers['anthropic-beta'];
    delete headers['x-api-key'];
    if (spec.apiKey) headers.authorization = `Bearer ${spec.apiKey}`;
  } else if (discoveryEndpoint.origin === 'https://api.elevenlabs.io'
    && discoveryEndpoint.pathname.replace(/\/+$/, '') === '/v1/models') {
    // ElevenLabs discovery uses xi-api-key, independently of the chat runtime slot.
    delete headers.authorization;
    delete headers['x-api-key'];
    delete headers['anthropic-version'];
    delete headers['anthropic-beta'];
    if (spec.apiKey) headers['xi-api-key'] = spec.apiKey;
  } else if (isOpenRouterModelsUrl(discoveryUrl) || longcatOpenAiCatalog || discoveryUrl === COMMAND_CODE_MODELS_URL) {
    // Discovery is provider-specific, not the generation harness's wire format.
    // OpenRouter's Anthropic view rewrites IDs and defaults to only 20 results.
    // LongCat explicitly shares its OpenAI catalog with the Messages runtime.
    const discoveryKey = spec.apiKey ?? (longcatOpenAiCatalog && !headers.authorization ? headers['x-api-key'] : undefined);
    delete headers['anthropic-version'];
    delete headers['anthropic-beta'];
    delete headers['x-api-key'];
    if (discoveryKey) headers['authorization'] = `Bearer ${discoveryKey}`;
  } else if (googleProtocol) {
    if (spec.apiKey) headers['x-goog-api-key'] = spec.apiKey;
  } else if (anthropicMessages) {
    // Anthropic wire 的所有端点（含 GET /v1/models）都要求 anthropic-version，缺失直接 400。
    headers['anthropic-version'] = headers['anthropic-version'] ?? '2023-06-01';
    if (spec.apiKey) {
      headers['x-api-key'] = spec.apiKey;
      // `buildLocalHandlerHeaders` 已把 agent 自带凭证替换为 Provider-owned key。
      // 同时发送标准 Anthropic x-api-key 与兼容网关常用的 Bearer，和真实会话保持一致。
      headers['authorization'] = `Bearer ${spec.apiKey}`;
    }
  } else if (spec.apiKey) {
    headers['authorization'] = `Bearer ${spec.apiKey}`;
  }
  // modelsUrl 是用户不可见的隐藏字段（预设/配置快照）。只有与 baseUrl 同源才采用——
  // 防止用户改了 baseUrl 后，key 仍被发往快照里的旧主机 / 被降级成明文（现有预设全部同源）。
  return {
    url: discoveryUrl,
    init: { method: 'GET', headers, ...(spec.redirect ? { redirect: spec.redirect } : {}) },
  };
}


/** Count decoded stream bytes before buffering/parsing, including missing or false length headers. */
async function readLimitedBody(res: Response, limit: number): Promise<string> {
  if (Number(res.headers.get('content-length')) > limit) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error('models response exceeds byte limit');
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) throw new Error('models response exceeds byte limit');
      chunks.push(value);
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** 拉一次模型列表并分类结果。fetch 可注入（单测）。 */
const commandCodeProtocolPaths: Partial<Record<ProviderWireProtocol, string>> = {
  'anthropic-messages': '/messages',
  'openai-responses': '/responses',
  'openai-chat': '/chat/completions',
};

function commandCodeModelsForProtocol(payload: unknown, protocolPath: string): unknown {
  if (!payload || typeof payload !== 'object' || !('data' in payload) || !Array.isArray(payload.data)
    || ('error' in payload && payload.error != null)) return null;
  if (payload.data.some(row => !row || typeof row !== 'object'
    || typeof row.id !== 'string' || !row.id.trim()
    || !Array.isArray(row.supported_endpoints)
    || row.supported_endpoints.some((path: unknown) => typeof path !== 'string'))) return null;
  return { ...payload, data: payload.data.filter(row => row.supported_endpoints.includes(protocolPath)) };
}

export async function fetchProviderModels(
  spec: ProviderModelsFetchSpec,
  fetchImpl: typeof fetch = outboundFetch,
): Promise<ProviderModelsFetchResult> {
  if (!spec.probeGlmFlash || spec.authMethod !== 'apiKey' || !spec.apiKey?.trim()
    || !isGlmPresetRoute(spec.baseUrl, spec.catalogPresetId)) return fetchCatalog(spec, fetchImpl);

  let request: ReturnType<typeof buildModelsFetchRequest>;
  try {
    request = buildModelsFetchRequest(spec);
  } catch {
    return { ok: false, code: 'UNKNOWN', detail: INVALID_DISCOVERY_URL };
  }
  // This grant comes from the voice session, independently of the chat directory.
  // A chat-only key may fail either request without invalidating the other one.
  const [catalog, access] = await Promise.all([
    fetchCatalog({ ...spec, probeGlmFlash: undefined }, fetchImpl),
    Promise.resolve().then(spec.probeGlmFlash).catch(() => 'unknown' as const),
  ]);
  const models = (catalog.models ?? []).filter(model => model.id !== GLM_REALTIME_FLASH);
  if (access !== 'available') return { ...catalog, ...(catalog.ok && { models }), glmFlashProbe: access };
  const flash = parseModelsListResponse({ data: [{ id: GLM_REALTIME_FLASH }] }, GLM_API_BASE + '/models')!;
  return {
    ok: true,
    complete: catalog.ok && catalog.complete === true,
    models: [...models, ...issueModelSourceSnapshot(flash, spec.agent, modelSourceRequestSignature(request.url, request.init), true)],
  };
}

async function fetchCatalog(spec: ProviderModelsFetchSpec, fetchImpl: typeof fetch): Promise<ProviderModelsFetchResult> {
  if (
    spec.authMethod === 'none' &&
    (!isLoopbackProviderUrl(spec.baseUrl) ||
      (!!spec.modelsUrl?.trim() && !isLoopbackProviderUrl(spec.modelsUrl.trim())))
  ) {
    return {
      ok: false,
      code: 'UNKNOWN',
      detail: 'no-auth provider model discovery requires loopback URLs',
    };
  }
  let request: ReturnType<typeof buildModelsFetchRequest>;
  try {
    request = buildModelsFetchRequest(spec);
  } catch {
    return { ok: false, code: 'UNKNOWN', detail: INVALID_DISCOVERY_URL };
  }
  const { url, init } = request;
  const openAiKey = officialOpenAiModelsKey(url, init);
  if (spec.isCurrent?.() === false) return { ok: false, code: 'UNKNOWN' };
  let res: Response;
  try {
    res = await fetchModelsResponse(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }, fetchImpl);
  } catch (err) {
    const cls = classifyProviderError({ networkErrorCode: providerNetworkErrorCode(err) });
    return { ok: false, code: cls.code, detail: cls.detail };
  }
  if (!res.ok) {
    // A configured Codex manifest may be unavailable on older compatible gateways.
    // Retry only the same endpoint without its manifest selector; never retry auth failures.
    const ordinaryUrl = new URL(url);
    if ((res.status === 404 || res.status === 405) && ordinaryUrl.searchParams.has('client_version')) {
      await res.body?.cancel().catch(() => undefined);
      ordinaryUrl.searchParams.delete('client_version');
      return fetchCatalog({ ...spec, modelsUrl: ordinaryUrl.toString() }, fetchImpl);
    }
    let bodyText = '';
    try {
      bodyText = spec.responseByteLimit === undefined
        ? (await res.text()).slice(0, MAX_ERROR_BODY_BYTES)
        : await readLimitedBody(res, Math.min(spec.responseByteLimit, MAX_ERROR_BODY_BYTES));
    } catch {
      /* 读体失败按空体分类 */
    }
    const cls = classifyProviderError({ status: res.status, bodyText });
    return { ok: false, code: cls.code, status: res.status, detail: cls.detail };
  }
  let json: unknown;
  try {
    json = spec.responseByteLimit === undefined
      ? await res.json()
      : JSON.parse(await readLimitedBody(res, spec.responseByteLimit));
  } catch {
    return {
      ok: false,
      code: 'UNKNOWN',
      status: res.status,
      detail: 'models response is not JSON or exceeds the response limit',
    };
  }
  const commandCode = url === COMMAND_CODE_MODELS_URL;
  const wireProtocol = spec.wireProtocol ?? (spec.agent === 'claude-code' ? 'anthropic-messages'
    : spec.agent === 'codex' ? 'openai-responses' : 'openai-chat');
  const commandCodePath = commandCode ? commandCodeProtocolPaths[wireProtocol] : undefined;
  const parsePage = (payload: unknown) => commandCode
    ? commandCodePath ? commandCodeModelsForProtocol(payload, commandCodePath) : null
    : payload;
  const pageDeadline = Date.now() + 30_000;
  const { models, complete } = await collectModelDiscoveryPagesWithStatus(parsePage(json), url, async nextUrl => {
    if (spec.isCurrent?.() === false || Date.now() >= pageDeadline) throw new Error('catalog read no longer current');
    const page = await fetchImpl(nextUrl, { ...init, redirect: 'error', signal: AbortSignal.timeout(Math.max(1, Math.min(FETCH_TIMEOUT_MS, pageDeadline - Date.now()))) });
    if (!page.ok) { await page.body?.cancel(); throw new Error('catalog page failed'); }
    return parsePage(JSON.parse(await readLimitedBody(page, spec.responseByteLimit ?? 8 * 1024 * 1024)));
  });
  // These exact OpenAI-compatible catalog views can legitimately be empty. Keep
  // that success distinct in every consumer (wizard, edit and saved refresh),
  // without treating an error envelope as an empty catalog or an account grant.
  const emptyCatalogAllowed = url === 'https://ollama.com/v1/models'
    || url === 'https://inference.hinoki.security/v1/models';
  const catalogError = emptyCatalogAllowed && json !== null && typeof json === 'object'
    && 'error' in json && json.error != null && json.error !== '';
  // The parser can drop invalid members; only an originally empty data array is empty success.
  const rawCatalogEmpty = emptyCatalogAllowed && json !== null && typeof json === 'object'
    && 'data' in json && Array.isArray(json.data) && json.data.length === 0;
  // Magpie's enabled-model catalog can be empty. Identify the gateway rather
  // than guessing from a user-editable port/name; never send credentials to hello.
  let magpieEmpty = false;
  const endpoint = new URL(url);
  if (models?.length === 0 && !spec.allowEmpty && !emptyCatalogAllowed
    && endpoint.pathname === '/v1/models' && !endpoint.search
    && json !== null && typeof json === 'object' && !Array.isArray(json)
    && 'data' in json && Array.isArray(json.data) && json.data.length === 0
    && (!('error' in json) || json.error == null || json.error === '')
    && (!('error_code' in json) || json.error_code === 0)) {
    try {
      const hello = await fetchImpl(new URL('/api/hello', endpoint).toString(), {
        method: 'GET', redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (hello.ok) {
        const identity = JSON.parse(await readLimitedBody(hello, 16 * 1024));
        magpieEmpty = identity?.name === 'magpie' && !identity.error;
      } else await hello.body?.cancel();
    } catch { /* An unconfirmed gateway keeps the existing conservative result. */ }
  }
  if (!models || catalogError || (models.length === 0 && !commandCode && (emptyCatalogAllowed ? !rawCatalogEmpty : !spec.allowEmpty && !magpieEmpty))) {
    // 端点 200 但响应不是可识别的模型列表（或为空）——按「模型不存在」类引导用户手填。
    return {
      ok: false,
      code: 'UNKNOWN',
      status: res.status,
      detail: 'no models found in response',
    };
  }
  let glmFlashProbe: ProviderModelsFetchResult['glmFlashProbe'];
  const officialCatalog = GLM_API_BASE + '/models';
  const isGlmCatalog = (address: string) => address.split('?')[0].replace(/\/$/, '') === officialCatalog;
  const signature = modelSourceRequestSignature(url, init);
  if (spec.probeGlmFlash && spec.authMethod === 'apiKey' && spec.apiKey?.trim()
    && isGlmApiBase(spec.baseUrl) && isGlmCatalog(url) && (!spec.modelsUrl || isGlmCatalog(spec.modelsUrl))
    && (!res.url || isGlmCatalog(res.url))) {
    let flash = models.find(model => model.id === GLM_REALTIME_FLASH);
    if (!flash) {
      let access: GlmFlashAccess = 'unknown';
      try {
        access = await spec.probeGlmFlash();
      } catch { /* The supplemental check must never invalidate the HTTP catalog. */ }
      if (access === 'available') {
        flash = parseModelsListResponse({ data: [{ id: GLM_REALTIME_FLASH }] }, officialCatalog)?.[0];
        if (flash) models.push(flash);
      } else glmFlashProbe = access;
    }
    // The same proof path works for both a listed model and a WS-confirmed one.
    if (flash) models[models.indexOf(flash)] = issueModelSourceSnapshot([flash], spec.agent, signature, true)[0];
  }
  if (openAiKey && !res.redirected && isOfficialOpenAiModelList(json) && spec.isCurrent?.() !== false
    && openAiKey === officialOpenAiModelsKey(url, init)) {
    let cache = openAiModelLists.get(fetchImpl);
    if (!cache) { cache = new Map(); openAiModelLists.set(fetchImpl, cache); }
    cache.delete(openAiKey);
    cache.set(openAiKey, { ids: new Set(models.map(model => model.id)), complete, expires: Date.now() + OPENAI_MODEL_LIST_TTL_MS });
    if (cache.size > 32) cache.delete(cache.keys().next().value!);
  }
  return {
    ok: true,
    models: issueModelSourceSnapshot(models, spec.agent, signature),
    ...(glmFlashProbe && { glmFlashProbe }),
    complete: !commandCode && complete,
  };
}
