import { copilotModelsUrl, isMiniMaxPlanDeepSeekFlash, providerPresetModelRecord, providerModelAdapterId, providerBaseUrlForApi, vertexPublisherModelsUrl } from '@cindy/model-providers';
import type { PiNativeApi, PiNativeModelSpec, PiNativeProviderSpec, PiNativeProvidersResult } from '@cindy/maker-core';
import { PI_REASONING_EFFORTS, discoveredVideoModelMaxOutput, resolvePiModelRoute, runtimeCustomProviderId } from '@cindy/model-providers';
import { catalogModelIdentity, providerCatalogForPi, providerModelRecord, providerModelGenerationRecord } from '@cindy/model-providers';
import type { Catalog, ModelCost, PiModelApi, PiReasoningEffort, ProviderRuntimeModelConfig, ProviderWireProtocol } from '@cindy/model-providers';
import { matchesManagedOllamaFingerprint } from '../../shared/localModelRuntime.js';
import { reasoningCapability } from '../../shared/modelReasoningOverride.js';
import { applyQwen38NativeOverlay, shouldApplyQwen38Overlay } from '../local-model-runtime/qwenProfile.js';
import { hostCredentialEndpointAllowed } from './pi-provider-transport.js';
import { withProviderAppAttribution } from './provider-app-attribution.js';
import type { ModelCatalogOverrides } from './model-plane/localCatalogOverrides.js';

export const PI_PROVIDER_HEADER = 'x-cindy-pi-provider-id';

function usesStepFunAdaptiveThinking(
  baseUrl: string,
  modelId: string,
  api: string | undefined,
): boolean {
  if (api !== 'anthropic-messages' || modelId !== 'step-5') return false;
  try {
    const endpoint = new URL(baseUrl);
    if (endpoint.origin !== 'https://api.stepfun.com') return false;
    return new Set(['', '/v1', '/step_plan', '/step_plan/v1']).has(
      endpoint.pathname.replace(/\/+$/, ''),
    );
  } catch {
    return false;
  }
}

export interface PiBundledModelInfo {
  id: string;
  api: PiNativeApi;
  baseUrl?: string;
  name: string;
  reasoning: boolean;
  thinkingLevelMap?: PiNativeModelSpec['thinkingLevelMap'];
  input: Array<'text' | 'image'>;
  contextWindow: number;
  maxTokens: number;
  cost?: PiNativeModelSpec['cost'];
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  samplingParams?: Record<string, unknown>;
}

export type PiBundledModelCatalog = ReadonlyMap<string, ReadonlyMap<string, PiBundledModelInfo>>;

export const PI_NATIVE_APIS = new Set<PiNativeApi>([
  'anthropic-messages',
  'openai-responses',
  'openai-completions',
  'google-generative-ai',
  'openai-codex-responses',
  'bedrock-converse-stream', 'azure-openai-responses', 'google-vertex', 'mistral-conversations',
]);

export function piSubscriptionHeaders(providerId: string): Record<string, string> {
  return {
    'x-cindy-pi-session-id': '$CINDY_PI_SESSION_ID',
    'x-cindy-pi-session-token': '$CINDY_PI_SESSION_TOKEN',
    [PI_PROVIDER_HEADER]: providerId,
  };
}

export function catalogCostForPiNative(cost: ModelCost | undefined): PiNativeModelSpec['cost'] {
  if (
    !cost ||
    (typeof cost.input !== 'number' &&
      typeof cost.output !== 'number' &&
      typeof cost.cacheRead !== 'number' &&
      typeof cost.cacheWrite !== 'number')
  ) {
    return undefined;
  }
  return {
    input: cost.input ?? 0,
    output: cost.output ?? 0,
    cacheRead: cost.cacheRead ?? 0,
    cacheWrite: cost.cacheWrite ?? 0,
    ...(cost.tiers ? { tiers: cost.tiers.map(tier => ({
      inputTokensAbove: tier.inputTokensAbove,
      input: tier.input ?? cost.input ?? 0,
      output: tier.output ?? cost.output ?? 0,
      cacheRead: tier.cacheRead ?? cost.cacheRead ?? 0,
      cacheWrite: tier.cacheWrite ?? cost.cacheWrite ?? 0,
    })) } : {}),
  };
}

function isPiReasoningEffort(effort: string): effort is PiReasoningEffort {
  return (PI_REASONING_EFFORTS as readonly string[]).includes(effort);
}

export function catalogThinkingLevelMap(
  efforts: readonly string[],
  bundled: PiNativeModelSpec['thinkingLevelMap'] | undefined,
): NonNullable<PiNativeModelSpec['thinkingLevelMap']> {
  return Object.fromEntries(
    PI_REASONING_EFFORTS.map((effort) => [
      effort,
      efforts.includes(effort) ? (bundled?.[effort] ?? effort) : null,
    ]),
  );
}

export function wireProtocolToPiApi(wp: ProviderWireProtocol): PiNativeApi {
  switch (wp) {
    case 'google-generative-ai':
      return 'google-generative-ai';
    case 'anthropic-messages':
      return 'anthropic-messages';
    case 'openai-responses':
      return 'openai-responses';
    case 'openai-chat':
      return 'openai-completions';
    default:
      throw new Error(`Unsupported PI wire protocol: ${String(wp)}`);
  }
}

export function urlOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function isOfficialGoogleChatEndpoint(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    return url.origin === 'https://generativelanguage.googleapis.com' &&
      /^\/v1(?:beta)?\/openai\/*$/.test(url.pathname);
  } catch {
    return false;
  }
}

function isOfficialOpenAIChatEndpoint(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    return url.origin === 'https://api.openai.com' && /^\/v1\/?$/.test(url.pathname)
      && !url.search && !url.hash;
  } catch { return false; }
}

function isOfficialCommandCodeEndpoint(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    return url.origin === 'https://api.commandcode.ai' &&
      /^\/provider(?:\/v1)?\/?$/.test(url.pathname) &&
      !url.search && !url.hash && !url.username && !url.password;
  } catch {
    return false;
  }
}

const COPILOT_NATIVE_APIS = new Set<PiNativeApi>([
  'anthropic-messages',
  'openai-completions',
  'openai-responses',
]);

function isOfficialCopilotEndpoint(baseUrl: string): boolean {
  if (!copilotModelsUrl(baseUrl)) return false;
  try {
    const url = new URL(baseUrl);
    return !url.search && !url.hash && /^\/(?:v1\/?)?$/.test(url.pathname);
  } catch {
    return false;
  }
}

export function resolvePiBundledModelById(
  catalog: PiBundledModelCatalog | undefined,
  modelId: string,
  sourceBaseUrl?: string,
): PiBundledModelInfo | undefined {
  const candidates: PiBundledModelInfo[] = [];
  for (const models of catalog?.values() ?? []) {
    const model = models.get(modelId);
    if (model) candidates.push(model);
  }
  if (candidates.length === 0) return undefined;
  const sourceOrigin = urlOrigin(sourceBaseUrl);
  if (!sourceOrigin) return undefined;
  const sameOrigin = candidates.filter((model) => urlOrigin(model.baseUrl) === sourceOrigin);
  const exactBaseUrl = sameOrigin.filter((model) => model.baseUrl === sourceBaseUrl);
  if (exactBaseUrl.length === 1) return exactBaseUrl[0];
  return sameOrigin.length === 1 ? sameOrigin[0] : undefined;
}

export function piNativeKeyEnvVar(providerId: string): string {
  return `CINDY_PI_KEY_${providerId.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
}

export interface PiCatalogModel extends PiNativeModelSpec {
  provider: string;
  baseUrl: string;
}

export const piModelCatalog = providerCatalogForPi() as unknown as {
  generatedAt: string;
  providers: Record<string, PiCatalogModel[]>;
};

export function officialPiModels(providerId: string): PiNativeModelSpec[] | null {
  const models = piModelCatalog.providers[providerId];
  if (!models) return null;
  return models.map((model) => ({
    id: model.id,
    name: model.name,
    ...(model.headers && Object.keys(model.headers).length > 0 ? { headers: model.headers } : {}),
    api: model.api,
    reasoning: model.reasoning,
    thinkingLevelMap: model.thinkingLevelMap,
    input: model.input,
    cost: model.cost,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    compat: model.compat,
    samplingParams: model.samplingParams,
  }));
}

export function officialPiRouteMatches(
  providerId: string,
  baseUrl: string,
  wireProtocol: ProviderWireProtocol | undefined,
): boolean {
  const models = piModelCatalog.providers[providerId];
  if (!models?.length) return false;
  const baseUrls = new Set(models.map((model) => model.baseUrl.replace(/\/+$/, '')));
  const apis = new Set(models.map((model) => model.api));
  return (
    baseUrls.size === 1 &&
    baseUrls.has(baseUrl.trim().replace(/\/+$/, '')) &&
    apis.size === 1 &&
    (wireProtocol === undefined || apis.has(wireProtocolToPiApi(wireProtocol)))
  );
}

function rootForV1Endpoint(baseUrl: string): string | undefined {
  try {
    const url = new URL(baseUrl);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') ||
        !/\/v1\/?$/.test(url.pathname) || url.search || url.hash || url.username || url.password) {
      return undefined;
    }
    return url.origin + url.pathname.replace(/\/v1\/?$/, '');
  } catch {
    return undefined;
  }
}

export { rootForV1Endpoint as anthropicRootForV1Endpoint };

export function buildPiNativeProvidersFromConfigs(
  configs: Array<{
    id: string;
    name: string;
    auth?: { method?: string; oauth?: unknown };
    runtimes: {
      pi?: {
        baseUrl: string;
        wireProtocol?: ProviderWireProtocol;
        requestPath?: string;
        modelsUrl?: string;
        headers?: Record<string, string>;
        headersState?: 'configured' | 'unknown';
        piCatalogProviderId?: string;
        catalogPresetId?: string;
        models: Array<{
          id: string;
          name?: string;
          nameExplicit?: boolean;
          contextWindow?: number;
          supportsImageInput?: boolean;
          reasoning?: boolean;
          reasoningEfforts?: ProviderRuntimeModelConfig['reasoningEfforts'];
          api?: PiModelApi;
          piApi?: PiModelApi;
          selectedInterface?: import('@cindy/model-providers').ModelInterfaceSnapshot;
          route?: {
            baseUrl: string;
            wireProtocol: ProviderWireProtocol;
            requestPath?: string;
          };
        }>;
      };
    };
  }>,
  readKey: (providerId: string, agent: string) => string | null,
  onSkip?: (id: string, reason: string) => void,
  bundledModelsByProvider?: PiBundledModelCatalog,
  resolvedCatalog?: Catalog,
  oauthProxyEndpoint?: string,
  patches?: ModelCatalogOverrides['patches'],
): PiNativeProvidersResult {
  const providers: PiNativeProviderSpec[] = [];
  const env: Record<string, string> = {};
  const modelIdentity = resolvedCatalog ? catalogModelIdentity(resolvedCatalog) : undefined;
  const usedEnvVars = new Set<string>();
  const uniqueEnvVar = (id: string): string => {
    const base = piNativeKeyEnvVar(id);
    if (!usedEnvVars.has(base)) {
      usedEnvVars.add(base);
      return base;
    }
    for (let n = 2; ; n++) {
      const candidate = `${base}_${n}`;
      if (!usedEnvVars.has(candidate)) {
        usedEnvVars.add(candidate);
        return candidate;
      }
    }
  };
  for (const cfg of configs) {
    const savedRuntime = cfg.runtimes.pi;
    if (!savedRuntime) continue;
    const resolvedProvider = resolvedCatalog?.providers.find(p => p.id === runtimeCustomProviderId(cfg.id));
    const openCodeInferenceBase = savedRuntime.catalogPresetId === 'opencode'
      ? 'https://opencode.ai/inference/openai/v1'
      : savedRuntime.catalogPresetId === 'opencode-go' ? 'https://opencode.ai/inference/go/openai/v1' : undefined;
    const rt = { ...savedRuntime, models: savedRuntime.models.flatMap(model => {
      const resolved = resolvedProvider?.models.pi?.find(item => item.id === model.id);
      if (openCodeInferenceBase && resolved?.interfaceUnavailable) return [];
      const restoredOpenCodeRoute = openCodeInferenceBase && resolved?.route?.baseUrl === openCodeInferenceBase &&
        !savedRuntime.requestPath && !model.route && !model.api && !model.piApi;
      return resolved && (resolved.selectedInterface || restoredOpenCodeRoute)
        ? [{ ...model, api: resolved.api, piApi: resolved.piApi,
            route: resolved.route, selectedInterface: resolved.selectedInterface }]
        : [model];
    }) };
    if (savedRuntime.models.length > 0 && rt.models.length === 0) continue;

    const authMethod = cfg.auth?.method ?? 'apiKey';
    if (authMethod === 'oauth' && (!cfg.auth?.oauth || !oauthProxyEndpoint)) {
      onSkip?.(cfg.id, 'oauth proxy not ready for pi native');
      continue;
    }
    const managedOllama = matchesManagedOllamaFingerprint({
      id: cfg.id,
      authMethod,
      runtimes: cfg.runtimes,
    });
    const runtimeApi =
      rt.wireProtocol === undefined ? undefined : wireProtocolToPiApi(rt.wireProtocol);
    const vertexCatalog = vertexPublisherModelsUrl(rt.baseUrl);
    const implicitVertex = rt.wireProtocol === 'google-generative-ai' && !rt.requestPath && vertexCatalog &&
      (!rt.modelsUrl || rt.modelsUrl.trim() === vertexCatalog);
    const resolvedCatalogProvider = resolvedCatalog?.providers.find(provider => provider.id === cfg.id);
    const resolvedModelApis = rt.models.map(
      (model) =>
        model.api ?? model.piApi ??
        (model.route ? wireProtocolToPiApi(model.route.wireProtocol) : undefined) ??
        (implicitVertex ? 'google-vertex' : undefined) ??
        resolvedCatalogProvider?.models.pi?.find(item => item.id === model.id)?.api,
    );
    const bundledModels = rt.models.map((model, index) => {
      if (model.piApi) return undefined;
      const bundled = resolvePiBundledModelById(bundledModelsByProvider, model.id, rt.baseUrl);
      const expectedApi = resolvedModelApis[index] ?? runtimeApi;
      if (!bundled || !expectedApi || bundled.api === expectedApi) return bundled;
      return undefined;
    });
    const official =
      rt.piCatalogProviderId &&
      officialPiRouteMatches(rt.piCatalogProviderId, rt.baseUrl, rt.wireProtocol)
        ? officialPiModels(rt.piCatalogProviderId)
        : null;
    const officialById = new Map((official ?? []).map((model) => [model.id, model]));
    const openaiAddition = !rt.piCatalogProviderId &&
      runtimeApi === 'openai-responses' &&
      officialPiRouteMatches('openai', rt.baseUrl, rt.wireProtocol)
        ? officialPiModels('openai')?.find((model) => model.id === 'gpt-6-astra')
        : undefined;
    const catalogUpstreams = rt.models.map((model, index) => {
      const upstream = model.route?.baseUrl ?? rt.baseUrl;
      const api = resolvedModelApis[index] ?? model.route?.wireProtocol ?? rt.wireProtocol;
      return api === 'anthropic-messages' && authMethod !== 'oauth' && !rt.requestPath && !model.route
        ? rootForV1Endpoint(upstream) ?? upstream : upstream;
    });
    const standardModels = rt.models.map((model, index) => {
      if (model.route?.requestPath || rt.requestPath) return undefined;
      const upstream = catalogUpstreams[index]!;
      const explicitApi = model.api ?? model.piApi;
      const resolvedApi = resolvedModelApis[index];
      const lookupProtocol = resolvedApi ?? (model.route ? model.route.wireProtocol : rt.wireProtocol);
      const row = providerModelRecord(model.id, upstream, lookupProtocol, !resolvedApi && !model.route)
        ?? (explicitApi ? providerPresetModelRecord(rt.catalogPresetId, model.id, explicitApi, upstream) : undefined)
        ?? providerModelGenerationRecord(model.id, upstream, lookupProtocol, rt.catalogPresetId, modelIdentity);
      if (!row || !PI_NATIVE_APIS.has(row.execution.pi.api as PiNativeApi)) return undefined;
      if (resolvedApi && row.execution.pi.api !== resolvedApi) return undefined;
      return {
        id: row.id, name: row.name, baseUrl: row.upstream,
        ...row.execution.pi, api: row.execution.pi.api as PiModelApi,
        contextWindow: row.contextWindow, maxTokens: row.maxOutput,
        input: (row.modalities?.input ?? ['text']).filter((value): value is 'text' | 'image' => value === 'text' || value === 'image'),
        reasoning: row.reasoning,
        cost: row.cost?.input !== undefined && row.cost.output !== undefined
          ? { input: row.cost.input, output: row.cost.output,
              cacheRead: row.cost.cacheRead ?? 0, cacheWrite: row.cost.cacheWrite ?? 0 }
          : undefined,
      };
    });
    const metadataModels = rt.models.map(
      (model, index) => standardModels[index] ?? bundledModels[index] ?? officialById.get(model.id) ??
        (model.id === openaiAddition?.id && !model.route &&
          (!model.piApi || model.piApi === openaiAddition.api) ? openaiAddition : undefined),
    );
    const modelApis = rt.models.map(
      (_model, index) =>
        resolvedModelApis[index] ??
        standardModels[index]?.api ??
        runtimeApi ??
        metadataModels[index]?.api,
    );
    const unresolvedModelIndex = modelApis.findIndex((api) => api === undefined);
    if (unresolvedModelIndex >= 0) {
      onSkip?.(
        cfg.id,
        `pi protocol not configured for model '${rt.models[unresolvedModelIndex]!.id}'`,
      );
      continue;
    }
    const providerApi = runtimeApi ?? modelApis[0];
    if (!providerApi) {
      onSkip?.(cfg.id, 'pi protocol not configured for provider default');
      continue;
    }
    if (rt.headersState === 'unknown') {
      onSkip?.(cfg.id, 'custom headers are unreadable');
      continue;
    }
    const headers =
      rt.headers && Object.keys(rt.headers).length > 0
        ? Object.fromEntries(
            Object.entries(rt.headers).map(([name, value]) => {
              const envVar = uniqueEnvVar(`${cfg.id}_HEADER_${name}`);
              env[envVar] = value;
              return [name, `$${envVar}`];
            }),
          )
        : undefined;
    let apiKeyEnvVar: string | undefined;
    if (authMethod === 'apiKey') {
      const key = readKey(cfg.id, 'pi');
      if (!key && !headers) {
        onSkip?.(cfg.id, 'apiKey provider missing pi key and custom headers');
        continue;
      }
      if (key) {
        apiKeyEnvVar = uniqueEnvVar(cfg.id);
        env[apiKeyEnvVar] = key;
      }
    }
    if (rt.models.some((model, index) => {
      const api = modelApis[index]!;
      if (api !== 'google-vertex' && api !== 'bedrock-converse-stream') return false;
      if (api === 'google-vertex' && apiKeyEnvVar) return false;
      return !hostCredentialEndpointAllowed(api, model.route?.baseUrl ?? rt.baseUrl);
    })) {
      onSkip?.(cfg.id, 'native SDK requires an approved cloud endpoint');
      continue;
    }
    const adapterIds = new Set(rt.models.flatMap((model, index) => {
      const api = modelApis[index];
      if (!api || api === 'openai-codex-responses') return [];
      const upstream = catalogUpstreams[index]!;
      const row = providerModelRecord(model.id, upstream, api)
        ?? providerPresetModelRecord(rt.catalogPresetId, model.id, api, upstream)
        ?? providerModelGenerationRecord(model.id, upstream, api, rt.catalogPresetId, modelIdentity);
      const adapter = row ? providerModelAdapterId(row, rt.catalogPresetId, modelIdentity) : undefined;
      return adapter ? [adapter] : [];
    }));
    const canUseCopilotAdapter =
      rt.models.length > 0 &&
      !rt.requestPath &&
      isOfficialCopilotEndpoint(rt.baseUrl) &&
      rt.models.every((model, index) => {
        const api = modelApis[index];
        if (!api || !COPILOT_NATIVE_APIS.has(api)) return false;
        const activeRoute = resolvePiModelRoute(model, {
          baseUrl: rt.baseUrl,
          wireProtocol: rt.wireProtocol,
        });
        if (activeRoute ? activeRoute.requestPath : model.route?.requestPath) return false;
        const effectiveBaseUrl = activeRoute?.baseUrl ?? model.route?.baseUrl ?? rt.baseUrl;
        return isOfficialCopilotEndpoint(effectiveBaseUrl);
      });
    const matchedAdapter = adapterIds.size === 1 ? [...adapterIds][0] : undefined;
    const adapterProvider =
      matchedAdapter === 'github-copilot'
        ? (canUseCopilotAdapter ? 'github-copilot' : undefined)
        : matchedAdapter ?? (adapterIds.size === 0 && canUseCopilotAdapter ? 'github-copilot' : undefined);
    providers.push({
      ...(adapterProvider ? { adapterProvider } : {}),
      id: runtimeCustomProviderId(cfg.id),
      name: cfg.name,
      baseUrl: authMethod === 'oauth' ? oauthProxyEndpoint! : rt.baseUrl,
      ...(authMethod === 'oauth' ? { cacheIdentityBaseUrl: rt.baseUrl } : {}),
      api: providerApi,
      apiKeyEnvVar,
      ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
      ...(authMethod === 'oauth' ? { headers: piSubscriptionHeaders(cfg.id) } : {}),
      models: rt.models.map((configuredModel, index) => {
        const runtimeProvider = resolvedCatalog?.providers.find(p => p.id === runtimeCustomProviderId(cfg.id));
        const catalogProvider = resolvedCatalog?.providers.find(p => p.id === cfg.id);
        const runtimeModel = runtimeProvider?.models.pi?.find(model => model.id === configuredModel.id);
        const catalogModel = catalogProvider?.models.pi?.find(model => model.id === configuredModel.id);
        const resolved = runtimeModel ?? catalogModel;
        const resolvedProvider = runtimeModel ? runtimeProvider : catalogProvider;
        const m = resolved ? {
          ...configuredModel,
          name: configuredModel.nameExplicit === true || !resolved.name
            ? configuredModel.name
            : resolved.name,
          contextWindow: resolved.contextWindow,
          supportsImageInput: resolvedProvider?.source === 'user'
            ? resolved.supportsImageInput ?? configuredModel.supportsImageInput ?? catalogModel?.supportsImageInput
            : configuredModel.supportsImageInput ?? resolved.supportsImageInput,
          reasoning: resolved.reasoningOverride === 'omit' ? false : resolved.efforts.length > 0 ||
            (resolved.supportsReasoning !== undefined &&
              (configuredModel.reasoning ?? resolved.supportsReasoning)),
          reasoningEfforts: resolved.efforts.filter(isPiReasoningEffort),
        } : {
          ...configuredModel,
          reasoningEfforts: configuredModel.reasoningEfforts?.filter(isPiReasoningEffort),
        };
        const supportedEfforts = new Set(m.reasoningEfforts ?? []);
        const modelApi = modelApis[index]!;
        const bundledModel = metadataModels[index];
        const explicitRoute = resolvePiModelRoute(m, {
          baseUrl: rt.baseUrl,
          wireProtocol: rt.wireProtocol,
        });
        const explicitRouteApi = explicitRoute
          ? wireProtocolToPiApi(explicitRoute.wireProtocol)
          : undefined;
        const matchingModelRoute = m.route && (!explicitRoute ||
          m.route.wireProtocol === explicitRoute.wireProtocol) ? m.route : undefined;
        const inheritedOpenAiRoot = modelApi === 'google-generative-ai' &&
          (runtimeApi === 'openai-completions' || runtimeApi === 'openai-responses') &&
          authMethod !== 'oauth' && !m.route && !rt.requestPath
          ? rootForV1Endpoint(rt.baseUrl) : undefined;
        const nativeGoogleBaseUrl = inheritedOpenAiRoot && inheritedOpenAiRoot !== 'https://generativelanguage.googleapis.com'
          ? `${inheritedOpenAiRoot}/v1beta` :
          modelApi === 'google-generative-ai' && !m.route?.requestPath && !rt.requestPath
            ? providerBaseUrlForApi(rt.baseUrl, modelApi) : undefined;
        const nativeAnthropicBaseUrl =
          modelApi === 'anthropic-messages' &&
          authMethod !== 'oauth' && !rt.requestPath && !matchingModelRoute
            ? rootForV1Endpoint(rt.baseUrl) : undefined;
        const modelBaseUrl =
          nativeAnthropicBaseUrl ?? (m.api && matchingModelRoute ? matchingModelRoute.baseUrl :
            m.route && explicitRouteApi === modelApi ? explicitRoute?.baseUrl : nativeGoogleBaseUrl);
        const modelHeaders = authMethod === 'oauth' ? bundledModel?.headers
          : withProviderAppAttribution(modelBaseUrl ?? rt.baseUrl, headers, bundledModel?.headers);
        const reasoningOffEffort = m.reasoning && modelApi === 'openai-completions' &&
          (!bundledModel?.compat?.thinkingFormat || bundledModel.compat.thinkingFormat === 'openai') &&
          /^https:\/\/opencode\.ai\/(zen|inference)\/go\/v1\/?$/.test(modelBaseUrl ?? rt.baseUrl)
          ? resolved?.reasoningOffEffort : undefined;
        const maxTokens =
          resolved?.maxOutput ??
          bundledModel?.maxTokens ??
          discoveredVideoModelMaxOutput(m.id) ??
          (m.selectedInterface?.wireModelId
            ? discoveredVideoModelMaxOutput(m.selectedInterface.wireModelId)
            : undefined);
        const spec: PiNativeModelSpec = {
          id: m.id,
          ...(m.selectedInterface ? { wireId: m.selectedInterface.wireModelId } : {}),
          ...(authMethod === 'oauth' ? { cacheIdentityBaseUrl: modelBaseUrl ?? rt.baseUrl } : {}),
          ...(resolved?.supportsFastMode !== undefined ? { supportsFastMode: resolved.supportsFastMode } : {}),
          ...(m.api || m.piApi || modelApi !== providerApi ? { api: modelApi } : {}),
          ...(authMethod === 'oauth'
            ? { baseUrl: oauthProxyEndpoint! }
            : modelBaseUrl && modelBaseUrl !== rt.baseUrl ? { baseUrl: modelBaseUrl } : {}),
          name: m.name ?? bundledModel?.name,
          contextWindow: m.contextWindow ?? bundledModel?.contextWindow,
          ...(maxTokens !== undefined ? { maxTokens } : {}),
          ...(m.supportsImageInput !== undefined
            ? { input: (m.supportsImageInput ? ['text', 'image'] : ['text']) as Array<'text' | 'image'> }
            : bundledModel?.input ? { input: [...bundledModel.input] } : {}),
          ...(resolved?.thinkingToggle && resolved.reasoningOffEffort === 'none' && modelApi === 'openai-completions'
            ? { reasoning: true, thinkingLevelMap: { ...catalogThinkingLevelMap([], undefined), xhigh: 'medium', off: 'none' } }
            : resolved?.thinkingToggle && resolved.efforts.length === 0 && bundledModel?.reasoning
            ? {
                reasoning: true,
                ...(bundledModel.thinkingLevelMap
                  ? { thinkingLevelMap: { ...bundledModel.thinkingLevelMap } } : {}),
              }
            : m.reasoning !== undefined || m.reasoningEfforts !== undefined
            ? {
                reasoning: m.reasoning ?? (m.reasoningEfforts?.length ?? 0) > 0,
                ...(m.reasoningEfforts !== undefined
                  ? { thinkingLevelMap: {
                      ...catalogThinkingLevelMap(m.reasoningEfforts, bundledModel?.thinkingLevelMap),
                      ...(resolved?.reasoningRequired ? { off: null }
                        : reasoningOffEffort ? { off: reasoningOffEffort } : {}),
                    } }
                  : {}),
              }
            : bundledModel
            ? {
                reasoning: bundledModel.reasoning,
                ...(bundledModel.reasoning && bundledModel.thinkingLevelMap
                  ? { thinkingLevelMap: { ...bundledModel.thinkingLevelMap } }
                  : {}),
              }
            : m.reasoning === true
              ? {
                  reasoning: true,
                  thinkingLevelMap: Object.fromEntries(
                    PI_REASONING_EFFORTS.map((effort) => [
                      effort,
                      supportedEfforts.has(effort) ? effort : null,
                    ]),
                  ),
                }
              : {}),
          ...(resolved?.cost ? { cost: catalogCostForPiNative(resolved.cost) }
            : bundledModel?.cost ? { cost: { ...bundledModel.cost } } : {}),
          ...(modelHeaders && Object.keys(modelHeaders).length > 0 ? { headers: modelHeaders } : {}),
          ...(bundledModel?.compat
            ? { compat: structuredClone(bundledModel.compat) }
            : !bundledModel && modelApi === 'openai-completions'
              ?
                { compat: { supportsDeveloperRole: false } }
              : {}),
          ...(bundledModel?.samplingParams
            ? { samplingParams: structuredClone(bundledModel.samplingParams) }
            : {}),
        };
        if (authMethod === 'oauth' && modelApi === 'anthropic-messages' && spec.reasoning &&
            isMiniMaxPlanDeepSeekFlash(spec.wireId ?? spec.id, resolvedProvider?.auth.oauth, {
              baseUrl: modelBaseUrl ?? rt.baseUrl,
              wireProtocol: modelApi,
              requestPath: explicitRoute?.requestPath ?? m.route?.requestPath ?? rt.requestPath,
            })) {
          spec.compat = { ...spec.compat, forceAdaptiveThinking: true };
        }
        if ((spec.wireId ?? spec.id) === 'MiniMax-M4' && modelApi === 'anthropic-messages' &&
            !explicitRoute?.requestPath && !rt.requestPath) {
          const upstream = modelBaseUrl ?? rt.baseUrl;
          const mainland = officialPiRouteMatches('minimax-cn', upstream, 'anthropic-messages');
          if (mainland || officialPiRouteMatches('minimax', upstream, 'anthropic-messages')) {
            const selectedLevels = m.reasoningEfforts?.filter(level => level !== 'minimal');
            const levels = selectedLevels?.length ? selectedLevels : ['low', 'medium', 'high', 'xhigh', 'max'] as const;
            spec.reasoning = true;
            spec.compat = { ...spec.compat, forceAdaptiveThinking: true };
            spec.thinkingLevelMap = { ...catalogThinkingLevelMap(levels, undefined), off: null };
            const preferred = resolved?.defaultEffort ?? 'max';
            spec.requiredThinkingDefault = levels.find(level => level === preferred) ?? levels[0];
          }
          if (mainland && spec.maxTokens !== undefined && spec.maxTokens > 262_144) {
            spec.maxTokens = 262_144;
          }
        }
        if (
          !explicitRoute?.requestPath &&
          !rt.requestPath &&
          usesStepFunAdaptiveThinking(
            modelBaseUrl ?? rt.baseUrl,
            m.selectedInterface?.wireModelId ?? m.id,
            modelApi,
          )
        ) {
          spec.compat = { ...spec.compat, forceAdaptiveThinking: true };
          if (spec.thinkingLevelMap) {
            spec.thinkingLevelMap = {
              ...spec.thinkingLevelMap,
              minimal: spec.thinkingLevelMap.minimal ? 'low' : null,
            };
          }
        }
        if (modelApi === 'openai-completions' && !explicitRoute?.requestPath && !rt.requestPath &&
          isOfficialGoogleChatEndpoint(modelBaseUrl ?? rt.baseUrl)) {
          spec.compat = { ...spec.compat, supportsStore: false };
        }
        if (modelApi === 'openai-completions' && resolved?.supportsStore !== undefined) {
          spec.compat = { ...spec.compat, supportsStore: resolved.supportsStore };
        }
        if ((modelApi === 'openai-completions' || modelApi === 'openai-responses') && resolved?.supportsLongCacheRetention === false) {
          spec.compat = { ...spec.compat, supportsLongCacheRetention: false };
        }
        if (modelApi === 'openai-completions') {
          if (!explicitRoute?.requestPath && !rt.requestPath &&
            isOfficialOpenAIChatEndpoint(modelBaseUrl ?? rt.baseUrl)) {
            spec.compat = { ...spec.compat, maxToolCallIdLength: 64 };
          }
          if (resolved?.maxToolCallIdLength !== undefined) {
            spec.compat = { ...spec.compat, maxToolCallIdLength: resolved.maxToolCallIdLength };
          }
        }
        if (
          (modelApi === 'openai-completions' || modelApi === 'anthropic-messages') &&
          !explicitRoute?.requestPath &&
          !rt.requestPath &&
          isOfficialCommandCodeEndpoint(modelBaseUrl ?? rt.baseUrl)
        ) {
          spec.compat = { ...spec.compat, sendSessionAffinityHeaders: true };
        }
        if (resolvedProvider?.routing.pi?.usagePresetId === 'magpie' &&
          (modelApi === 'openai-completions' || modelApi === 'anthropic-messages')) {
          spec.compat = { ...spec.compat, sendSessionAffinityHeaders: true };
        }
        const budget = resolvedProvider?.source === 'user' && resolved?.userModelConfig
          ? patches?.[encodeURIComponent(resolvedProvider.id) + ':' + m.id]?.perAgent?.pi?.thinkingTokenBudget
          : undefined;
        if (budget !== undefined && modelApi === 'openai-completions' && resolved &&
            resolved.userModelConfig?.reasoning !== false && reasoningCapability(resolved) !== 'unsupported') {
          spec.samplingParams = { ...spec.samplingParams, thinking_token_budget: budget };
        } else if (
          savedRuntime.catalogPresetId === 'vllm' &&
          modelApi === 'openai-completions' &&
          spec.reasoning &&
          spec.compat?.thinkingTokenBudgetField === undefined &&
          spec.compat?.supportsThinkingTokenBudget === undefined
        ) {
          spec.compat = { ...spec.compat, thinkingTokenBudgetField: 'thinking_token_budget' };
        }
        return managedOllama && shouldApplyQwen38Overlay(m.id)
          ? applyQwen38NativeOverlay(spec, resolved?.reasoningOverride)
          : spec;
      }),
    });
  }
  return { providers, env };
}
