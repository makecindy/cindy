import type { ModelMetadata } from './modelMetadataLayers.js';
import type {
  AgentKind,
  CustomProviderRuntimeConfig,
  OAuthProviderDescriptor,
  ProviderRuntimeModelConfig,
} from './types.js';
import { defaultWireProtocol } from './wireProtocol.js';

const CHINA_PLAN_OAUTH_DEVICE_URL = 'https://api.minimaxi.com/oauth/code';
const CHINA_PLAN_OAUTH_TOKEN_URL = 'https://api.minimaxi.com/oauth/token';
const LEGACY_METERED_CONTEXT_WINDOW = 204_800;

const m31Flash: Readonly<ModelMetadata> = {
  contextWindow: 1_000_000,
  contextWindowMax: 1_000_000,
  maxOutputTokens: 524_288,
  modalities: { input: ['text', 'image', 'video'], output: ['text'] },
  supportsImageInput: true,
  supportsToolCalls: true,
  supportsFastMode: false,
};

const chinaPlanModels = new Map([
  ['MiniMax-M2.7', m31Flash],
  ['MiniMax-M2.7-highspeed', m31Flash],
]);

type PlanRoute = { baseUrl: string; wireProtocol?: string; requestPath?: string };

function isChinaPlanRoute(
  oauth: OAuthProviderDescriptor | undefined,
  route: PlanRoute,
): boolean {
  if (oauth?.flow !== 'device-code'
      || oauth.deviceAuthorizationUrl !== CHINA_PLAN_OAUTH_DEVICE_URL
      || oauth.tokenUrl !== CHINA_PLAN_OAUTH_TOKEN_URL) return false;
  const rawBaseUrl = route.baseUrl;
  let end = rawBaseUrl.length;
  while (end > 0 && rawBaseUrl[end - 1] === '/') end -= 1;
  const baseUrl = rawBaseUrl.slice(0, end);
  const isMessages = baseUrl === 'https://api.minimaxi.com/anthropic'
    && route.wireProtocol === 'anthropic-messages'
    && (!route.requestPath || route.requestPath === '/v1/messages');
  const isResponses = baseUrl === 'https://api.minimaxi.com/v1'
    && route.wireProtocol === 'openai-responses'
    && (!route.requestPath || route.requestPath === '/responses');
  return isMessages || isResponses;
}

export function miniMaxPlanModelMetadata(
  modelId: string,
  oauth: OAuthProviderDescriptor | undefined,
  route: PlanRoute,
): Readonly<ModelMetadata> | undefined {
  return isChinaPlanRoute(oauth, route) ? chinaPlanModels.get(modelId) : undefined;
}

export function isMiniMaxPlanDeepSeekFlash(
  modelId: string,
  oauth: OAuthProviderDescriptor | undefined,
  route: PlanRoute,
): boolean {
  return modelId === 'DeepSeek-Flash' && isChinaPlanRoute(oauth, route);
}

export function isMiniMaxChinaPlanModel(modelId: string): boolean {
  return chinaPlanModels.has(modelId);
}

export function stripLegacyMiniMaxPlanMetadata(metadata: ModelMetadata): ModelMetadata {
  if (metadata.contextWindow !== LEGACY_METERED_CONTEXT_WINDOW || metadata.supportsImageInput !== false) return metadata;
  const {
    name,
    contextWindow: _contextWindow,
    supportsImageInput: _supportsImageInput,
    ...overrides
  } = metadata;
  if (Object.keys(overrides).length > 0) return metadata;
  return name !== undefined ? { name } : {};
}

export function isLegacyMiniMaxPlanSeed(
  agent: AgentKind,
  oauth: OAuthProviderDescriptor | undefined,
  runtime: Pick<CustomProviderRuntimeConfig, 'catalogPresetId' | 'baseUrl' | 'wireProtocol' | 'requestPath'>,
  model: Pick<ProviderRuntimeModelConfig, 'id' | 'api' | 'piApi' | 'interfaceId' | 'route' | 'contextWindow' | 'supportsImageInput'>,
): boolean {
  if (runtime.catalogPresetId !== 'minimax-cn') return false;
  if (model.api !== 'anthropic-messages' || model.route !== undefined) return false;
  if (model.interfaceId !== undefined && model.interfaceId !== 'auto') return false;
  if (agent === 'pi' && model.piApi !== 'anthropic-messages') return false;
  if (model.contextWindow !== LEGACY_METERED_CONTEXT_WINDOW || model.supportsImageInput !== false) return false;
  const wireProtocol = runtime.wireProtocol ?? defaultWireProtocol(agent);
  if (wireProtocol !== 'anthropic-messages') return false;
  return miniMaxPlanModelMetadata(model.id, oauth, {
    baseUrl: runtime.baseUrl,
    wireProtocol,
    requestPath: runtime.requestPath,
  }) !== undefined;
}
