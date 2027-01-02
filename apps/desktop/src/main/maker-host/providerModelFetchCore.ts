import { issueModelSourceSnapshot, modelSourceRequestSignature } from './model-source-snapshots.js';
import { codexCatalogVersion } from '../agent-binaries/codexCatalogVersion.js';
import { isLegacySub2apiCatalog } from '../../shared/sub2apiCatalog.js';
import { copilotModelsRequest, resolveCopilotAccountUrl, withCopilotAutoModel } from './copilot-account-url.js';
import { collectModelDiscoveryPagesWithStatus } from './model-discovery-pages.js';
import { GLM_API_BASE, GLM_REALTIME_FLASH, isGlmApiBase, isGlmPresetRoute } from '../../shared/glmRealtimeDiscovery.js';
import type { GlmFlashAccess } from '../voice-conversation/glmFlashProbe.js';
import type { DiscoveredModel } from '@cindy/model-providers';

import {
  parseModelsListResponse,
  vertexPublisherModelsUrl,
  isLoopbackProviderUrl,
  isOpenRouterModelsUrl,
  type AgentKind,
  type ProviderWireProtocol,
  type Provider,
} from '@cindy/model-providers';

import { classifyProviderError, providerNetworkErrorCode, type ProviderErrorCode } from '../../shared/providerErrors.js';
import type { createGenericOAuthService } from './generic-oauth.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';

export interface ProviderModelsFetchSpec {
  allowEmpty?: boolean;
  agent: AgentKind;
  wireProtocol?: ProviderWireProtocol;
  baseUrl: string;
  authMethod?: 'apiKey' | 'oauth' | 'none';
  modelsUrl?: string | null;
  apiKey?: string | null;
  headers?: Record<string, string>;
  savedProviderId?: string;
  refreshBatch?: string;
  catalogPresetId?: string;
  probeGlmFlash?: () => Promise<GlmFlashAccess>;
  redirect?: 'error';
  responseByteLimit?: number;
  isCurrent?: () => boolean;
}

export interface ProviderModelsFetchResult {
  ok: boolean;
  models?: DiscoveredModel[];
  complete?: boolean;
  glmFlashProbe?: Exclude<GlmFlashAccess, 'available'>;
  listingReceipt?: string;
  code?: ProviderErrorCode;
  status?: number;
  detail?: string;
}

type OAuth = ReturnType<typeof createGenericOAuthService>;

export function createProviderModelFetch({ outboundFetch, deriveModelsDiscoveryUrl, readGenericOAuthAccessToken, getGenericOAuthLoginGeneration }: {
  outboundFetch: typeof fetch;
  deriveModelsDiscoveryUrl: OAuth['deriveModelsDiscoveryUrl'];
  readGenericOAuthAccessToken: OAuth['readGenericOAuthAccessToken'];
  getGenericOAuthLoginGeneration: OAuth['getGenericOAuthLoginGeneration'];
}, discoverOpenRouterImages = true) {
  const FETCH_TIMEOUT_MS = 10_000;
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
    return `${activeOwnerScopeKey()}:${modelSourceRequestSignature(OPENAI_MODELS_URL, init)}`;
  }

  function openAiModelsRequestKey(spec: ProviderModelsFetchSpec): string | undefined {
    const { url, init } = buildModelsFetchRequest(spec);
    return officialOpenAiModelsKey(url, init);
  }

  function recentOpenAiModelList(key: string, fetchImpl: typeof fetch = outboundFetch) {
    const cache = openAiModelLists.get(fetchImpl);
    const listing = cache?.get(key);
    if (listing && listing.expires > Date.now()) return listing;
    cache?.delete(key);
  }

  function invalidateOpenAiModelList(key: string, fetchImpl: typeof fetch = outboundFetch): void {
    openAiModelLists.get(fetchImpl)?.delete(key);
  }

  function isOfficialOpenAiModelList(value: unknown): boolean {
    const list = value as { object?: unknown; data?: unknown; error?: unknown } | null;
    return list?.object === 'list' && list.error == null && Array.isArray(list.data)
      && list.data.every(entry => entry && typeof entry.id === 'string' && entry.id.trim() === entry.id && entry.id !== '');
  }

  const COMMAND_CODE_MODELS_URL = 'https://api.commandcode.ai/provider/v1/models';

  const sharedModelReads = new WeakMap<typeof fetch, Map<string, {
    response: Promise<Response>;
    consumers: number;
  }>>();

  async function fetchModelsResponse(url: string, init: RequestInit, fetchImpl: typeof fetch): Promise<Response> {
    if (url !== 'https://inference.hinoki.security/v1/models'
      && url !== 'https://tokenrhythm.studio/v1/models' && url !== COMMAND_CODE_MODELS_URL) return fetchImpl(url, init);
    const ownerKey = url === COMMAND_CODE_MODELS_URL ? activeOwnerScopeKey() : '';
    if (ownerKey && isAppSessionBoundaryPending()) return fetchImpl(url, init);
    let reads = sharedModelReads.get(fetchImpl);
    if (!reads) { reads = new Map(); sharedModelReads.set(fetchImpl, reads); }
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
        void read.response.then(response => response.body?.cancel().catch(() => undefined), () => undefined);
      }
    }
  }

  async function fetchSavedOAuthProviderModels(
    provider: Provider | undefined,
    agent: AgentKind,
    storageProviderId: string,
    isOwnerCurrent: () => boolean,
    fetchImpl: typeof fetch = outboundFetch,
    headers?: Record<string, string>,
  ): Promise<ProviderModelsFetchResult> {
    const login = getGenericOAuthLoginGeneration(storageProviderId);
    const isCurrent = () => isOwnerCurrent() && getGenericOAuthLoginGeneration(storageProviderId) === login;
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
    if (!isCurrent()) return { ok: false, code: 'AUTH_INVALID' };
    if (!token) return { ok: false, code: 'AUTH_INVALID' };
    const modelsUrl = route.modelsUrl ?? oauth.modelsDiscoveryUrl;
    const result = await fetchProviderModels({
      agent,
      baseUrl: resolveCopilotAccountUrl(route.upstream, token),
      modelsUrl: modelsUrl ? resolveCopilotAccountUrl(modelsUrl, token) : modelsUrl,
      wireProtocol: route.wireProtocol,
      catalogPresetId: route.catalogPresetId,
      authMethod: 'oauth',
      apiKey: token,
      headers,
      isCurrent,
      redirect: 'error',
    }, async (url, init) => {
      if (!isCurrent()) throw new Error('Provider model refresh is no longer current');
      return fetchImpl(url, init);
    });
    return isCurrent() ? result : { ok: false, code: 'AUTH_INVALID' };
  }

  function parseModelsFetchUrl(value: string): URL {
    try {
      const url = new URL(value);
      if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) {
        return url;
      }
    } catch {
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

  function buildModelsFetchRequest(spec: ProviderModelsFetchSpec): {
    url: string;
    init: RequestInit;
  } {
    const baseUrl = parseModelsFetchUrl(spec.baseUrl);
    const explicit = spec.modelsUrl?.trim();
    const modelsUrl = explicit ? parseModelsFetchUrl(explicit) : null;
    const sub2apiDefault = spec.catalogPresetId === 'sub2api' &&
      (!explicit || isLegacySub2apiCatalog(spec));
    const googleCatalog = (!explicit || /^https:\/\/generativelanguage\.googleapis\.com\/v1(?:beta)?\/openai\/models\/?$/.test(explicit)) && baseUrl.origin === 'https://generativelanguage.googleapis.com'
      && /^\/v1(?:beta)?(?:\/openai)?\/?$/.test(baseUrl.pathname);
    const googleProtocol = googleCatalog || spec.wireProtocol === 'google-generative-ai';
    const configuredDiscoveryUrl = googleCatalog
      ? `${baseUrl.origin}${baseUrl.pathname.replace(/\/openai\/?$/, '').replace(/\/+$/, '')}/models`
      : sub2apiDefault
      ? deriveModelsDiscoveryUrl(spec.baseUrl, { clientVersion: codexCatalogVersion() })
      : explicit && modelsUrl?.origin === baseUrl.origin
      ? explicit : spec.wireProtocol === 'google-generative-ai'
        ? vertexPublisherModelsUrl(spec.baseUrl) ?? `${spec.baseUrl.replace(/\/+$/, '')}/models`
        : deriveModelsDiscoveryUrl(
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
      delete headers.authorization;
      delete headers['x-api-key'];
      delete headers['anthropic-version'];
      delete headers['anthropic-beta'];
      if (spec.apiKey) headers['xi-api-key'] = spec.apiKey;
    } else if (isOpenRouterModelsUrl(discoveryUrl) || longcatOpenAiCatalog || discoveryUrl === COMMAND_CODE_MODELS_URL) {
      const discoveryKey = spec.apiKey ?? (longcatOpenAiCatalog && !headers.authorization ? headers['x-api-key'] : undefined);
      delete headers['anthropic-version'];
      delete headers['anthropic-beta'];
      delete headers['x-api-key'];
      if (discoveryKey) headers['authorization'] = `Bearer ${discoveryKey}`;
    } else if (googleProtocol) {
      if (spec.apiKey) headers['x-goog-api-key'] = spec.apiKey;
    } else if (anthropicMessages) {
      headers['anthropic-version'] = headers['anthropic-version'] ?? '2023-06-01';
      if (spec.apiKey) {
        headers['x-api-key'] = spec.apiKey;
        headers['authorization'] = `Bearer ${spec.apiKey}`;
      }
    } else if (spec.apiKey) {
      headers['authorization'] = `Bearer ${spec.apiKey}`;
    }
    return {
      url: discoveryUrl,
      init: { method: 'GET', headers, ...(spec.redirect ? { redirect: spec.redirect } : {}) },
    };
  }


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

  async function fetchProviderModels(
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
      }
      const cls = classifyProviderError({ status: res.status, bodyText, isCatalogRequest: true });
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
    let { models, complete } = await collectModelDiscoveryPagesWithStatus(parsePage(json), url, async nextUrl => {
      if (spec.isCurrent?.() === false || Date.now() >= pageDeadline) throw new Error('catalog read no longer current');
      const page = await fetchImpl(nextUrl, { ...init, redirect: 'error', signal: AbortSignal.timeout(Math.max(1, Math.min(FETCH_TIMEOUT_MS, pageDeadline - Date.now()))) });
      if (!page.ok) { await page.body?.cancel(); throw new Error('catalog page failed'); }
      return parsePage(JSON.parse(await readLimitedBody(page, spec.responseByteLimit ?? 8 * 1024 * 1024)));
    }, discoverOpenRouterImages);
    const exactCatalogUrl = !res.redirected && (!res.url || res.url === url);
    const copilotCatalog = copilotModelsRequest(url);
    if (models && exactCatalogUrl && copilotCatalog && spec.agent === 'pi' &&
      spec.authMethod === 'oauth' && spec.catalogPresetId === 'github-copilot' &&
      new URL(spec.baseUrl).origin === new URL(copilotCatalog.url).origin) {
      models = withCopilotAutoModel(models, json);
    }
    const voightCatalog = exactCatalogUrl && url === 'https://gateway.voight.xyz/v1/models';
    const modelScopeCatalog = exactCatalogUrl && url === 'https://api-inference.modelscope.cn/v1/models';
    const arkaCatalog = exactCatalogUrl && url === 'https://api.builditomi.com/v1/models';
    const publicCatalog = voightCatalog || modelScopeCatalog || arkaCatalog;
    const emptyCatalogAllowed = publicCatalog || url === 'https://ollama.com/v1/models'
      || url === 'https://inference.hinoki.security/v1/models';
    const catalogError = emptyCatalogAllowed && json !== null && typeof json === 'object'
      && (('error' in json && json.error != null && json.error !== '')
        || (publicCatalog && 'error_code' in json && json.error_code !== 0));
    const rawCatalogEmpty = emptyCatalogAllowed && json !== null && typeof json === 'object'
      && 'data' in json && Array.isArray(json.data) && json.data.length === 0
      && (!publicCatalog || ('object' in json && json.object === 'list'));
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
      } catch { }
    }
    if (!models || catalogError || (models.length === 0 && !commandCode && (emptyCatalogAllowed ? !rawCatalogEmpty : !spec.allowEmpty && !magpieEmpty))) {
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
        } catch { }
        if (access === 'available') {
          flash = parseModelsListResponse({ data: [{ id: GLM_REALTIME_FLASH }] }, officialCatalog)?.[0];
          if (flash) models.push(flash);
        } else glmFlashProbe = access;
      }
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
      complete: !commandCode && !publicCatalog && complete,
    };
  }

  return { openAiModelsRequestKey, recentOpenAiModelList, invalidateOpenAiModelList, fetchSavedOAuthProviderModels, buildModelsFetchRequest, fetchProviderModels };
}
