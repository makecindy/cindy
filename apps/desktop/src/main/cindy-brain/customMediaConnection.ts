import { isLoopbackProviderUrl, isOfficialOpenRouterModelsEndpoint, providerOAuthContract, type AgentKind, type MediaCapability, type Provider, type ProviderMediaModel, type ProviderVideoApi } from '@cindy/model-providers';
import { withProviderAppAttribution } from '../maker-host/provider-app-attribution.js';
import { supportsMediaCapability } from '../cindy-media/mediaCapabilities.js';
import { createHash } from 'node:crypto';
import type { MediaGuideTarget } from '../cindy-media/localGuideStore.js';
import { GEMINI_IMAGE_API_BASE } from './geminiImageClient.js';

export function isCustomMediaGuideProvider(provider: Provider): boolean {
  return provider.source === 'user' && !provider.auth.native &&
    (['apiKey', 'none'].includes(provider.auth.method) ||
      (!!provider.auth.oauth && providerOAuthContract(provider.auth.oauth) === 'openrouter'));
}

export function mediaGuideTarget(provider: Provider | undefined, target: MediaGuideTarget): MediaGuideTarget {
  return provider && !isCustomMediaGuideProvider(provider) ? { ...target, agent: 'pi' } : target;
}

export function mediaGuideModel(provider: Provider | undefined, target: MediaGuideTarget) {
  if (!provider || provider.id === 'xd') return undefined;
  const declared = provider.models[target.agent]?.find(model => model.id === target.modelId);
  if (isCustomMediaGuideProvider(provider)) {
    const image = provider.imageModels?.find(model => model.id === target.modelId);
    return image && declared && declared.mode !== image.mode && customMediaMember(provider, image, target.agent) === declared
      ? { ...declared, mode: 'image_generation' as const } : declared;
  }
  const image = provider.imageModels?.find(model => model.id === target.modelId);
  const video = provider.videoModels?.find(model => model.id === target.modelId);
  const model = image ?? video;
  return model ? { ...model, mode: image ? 'image_generation' as const : 'video_generation' as const,
    modalities: model.modalities ?? { input: ['text', 'image'], output: [image ? 'image' : 'video'] } } : declared;
}

export function mediaGuideScope(provider: Provider | undefined, target: MediaGuideTarget): string | null {
  const model = mediaGuideModel(provider, target);
  if (!provider || !model || !['image_generation', 'video_generation'].includes(model.mode ?? '')) return null;
  if (!isCustomMediaGuideProvider(provider))
    return createHash('sha256').update(JSON.stringify(['native-media', provider.id, model.id, provider.auth])).digest('hex');
  const route = provider.routing[target.agent];
  const declared = provider.models[target.agent]?.find(candidate => candidate.id === target.modelId);
  if (!route) return null;
  return createHash('sha256').update(JSON.stringify([target, declared?.route?.baseUrl ?? route.upstream,
    route.authStrategy, declared?.route?.wireProtocol ?? route.wireProtocol])).digest('hex');
}

export interface CustomMediaConnection { agent: AgentKind; baseUrl: string; headers: Record<string, string>; videoApi?: ProviderVideoApi; imageProtocol?: 'gemini'; }
export interface CustomMediaConnectionOptions { getProvider(): Provider | undefined; readApiKey(agent: AgentKind): string | null; readOAuthToken?(agent: AgentKind): string | null; isOwnerBoundaryPending(): boolean; }

export function customMediaMember(provider: Provider, model: ProviderMediaModel, agent: AgentKind) {
  const route = provider.routing[agent];
  return provider.models[agent]?.find(candidate => candidate.id === model.id && (candidate.mode === model.mode ||
    (model.mode === 'image_generation' && (candidate.mode === 'chat' || candidate.mode === 'responses' || candidate.mode === undefined) &&
      candidate.modalities?.output.includes('text') && candidate.modalities.output.includes('image') &&
      (isOfficialOpenRouterModelsEndpoint(route?.modelsUrl) || isOfficialOpenRouterModelsEndpoint(route?.upstream)))));
}

export function customMediaAgents(provider: Provider, model: ProviderMediaModel, capabilities: readonly MediaCapability[] = []): AgentKind[] {
  return (model.sourceAgents ?? (model.sourceAgent ? [model.sourceAgent] : [])).filter(agent => {
    const route = provider.routing[agent];
    const member = customMediaMember(provider, model, agent);
    return !!route && !route.disabled && !!member && !member.disabled &&
      capabilities.every(capability => supportsMediaCapability(member.modalities ?? {
        input: ['text'], output: [model.mode === 'image_generation' ? 'image' : 'video'],
      }, capability));
  });
}

function isGeminiImageModel(modelId: string): boolean {
  return /^(?:gemini-|nano-banana(?:-|$))/.test(modelId.slice(modelId.lastIndexOf('/') + 1));
}

export function customMediaGuideProtocol(provider: Provider | undefined, modelId: string, agent: AgentKind): string | undefined {
  const route = provider?.routing[agent];
  const model = provider?.models[agent]?.find(candidate => candidate.id === modelId);
  if (model?.mode === 'image_generation') {
    if (provider?.auth.method === 'apiKey' && route && isGeminiImageModel(modelId) &&
        mediaBaseUrl(model.route?.baseUrl ?? route.upstream, true) === GEMINI_IMAGE_API_BASE) return 'gemini';
    return route?.imageApi === 'openai-images' ? 'openai' : undefined;
  }
  return model?.mode === 'video_generation' ? route?.videoApi : undefined;
}

function mediaBaseUrl(raw: string, preservePath = false): string | null {
  try {
    const url = new URL(raw);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return null;
    const path = url.pathname.replace(/\/+$/, '');
    url.pathname = preservePath || path.endsWith('/v1') ? path : `${path}/v1`;
    return url.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function isCustomImageProvider(provider: Provider): boolean {
  return (
    provider.source === 'user' &&
    !provider.auth.native &&
    (provider.auth.method === 'apiKey' || provider.auth.method === 'none') &&
    (provider.imageModels?.length ?? 0) > 0 &&
    Object.values(provider.routing).some((route) => route?.imageApi === 'openai-images')
  );
}

export function resolveCustomMediaConnection(
  opts: CustomMediaConnectionOptions,
  modelId: string,
  kind: 'image' | 'video' = 'image',
  selection?: { guideDriven?: true; agent: AgentKind },
): CustomMediaConnection | null {
  const provider = opts.getProvider();
  if (opts.isOwnerBoundaryPending() || !provider) return null;
  const guideDriven = selection?.guideDriven === true;
  if (guideDriven ? !isCustomMediaGuideProvider(provider)
    : !(kind === 'image' ? isCustomImageProvider(provider) : isCustomVideoProvider(provider))) return null;
  const media = (kind === 'image' ? provider.imageModels : provider.videoModels)?.find((model) => model.id === modelId);
  const agent = selection?.agent ?? media?.sourceAgent;
  if (!agent) return null;
  const route = provider.routing[agent];
  const model = provider.models[agent]?.find((model) => model.id === modelId);
  if (
    !route ||
    route.disabled ||
    (!guideDriven && (kind === 'image' ? route.imageApi !== 'openai-images' : !route.videoApi)) ||
    !model ||
    (selection && model.mode !== (kind === 'image' ? 'image_generation' : 'video_generation') &&
      !(kind === 'image' && media?.mode === 'image_generation' && customMediaMember(provider, media, agent) === model)) ||
    route.headerOverrideState === 'unknown'
  )
    return null;
  const upstream = model.route?.baseUrl ?? route.upstream;
  const v1BaseUrl = mediaBaseUrl(upstream, guideDriven);
  const baseUrl = !guideDriven && kind === 'video' && route.videoApi === 'minimax-videos' ? v1BaseUrl?.replace(/\/v1$/, '') : v1BaseUrl;
  if (!baseUrl || !mediaBaseUrl(route.upstream)) return null;
  if (new URL(upstream).origin !== new URL(route.upstream).origin) return null;
  const nativeGeminiImage = guideDriven && kind === 'image' && baseUrl === GEMINI_IMAGE_API_BASE;
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(withProviderAppAttribution(baseUrl, route.headerOverride, {}, route.headerDelete))) {
    const lower = name.toLowerCase();
    if (
      [
        'authorization',
        'x-api-key',
        'api-key',
        'cookie',
        'host',
        'content-type',
        'content-length',
        'connection',
        'chatgpt-account-id',
        'openai-account-id',
        'openai-beta',
        'originator',
        'session_id',
      ].includes(lower)
    )
      continue;
    headers[lower] = value;
  }
  for (const name of route.headerDelete ?? []) delete headers[name.toLowerCase()];
  if (provider.auth.method === 'none') {
    if (route.authStrategy !== 'none' || !isLoopbackProviderUrl(baseUrl)) return null;
  } else if (provider.auth.method === 'oauth') {
    if (!provider.auth.oauth || providerOAuthContract(provider.auth.oauth) !== 'openrouter' ||
        route.authStrategy !== 'oauth-token') return null;
    const token = opts.readOAuthToken?.(agent)?.trim();
    if (!token) return null;
    headers.authorization = `Bearer ${token}`;
  } else {
    if (route.authStrategy !== 'api-key-header') return null;
    const key = opts.readApiKey(agent)?.trim();
    if (!key) return null;
    if (nativeGeminiImage) {
      headers['x-goog-api-key'] = key;
    } else {
      headers.authorization = `Bearer ${key}`;
    }
    if (guideDriven && !nativeGeminiImage) {
      const configured = new Headers(route.headerOverride);
      const protocol = model.route?.wireProtocol ?? route.wireProtocol;
      if (configured.has('api-key')) headers['api-key'] = configured.get('api-key')!;
      if (configured.has('x-api-key') || protocol === 'anthropic-messages') headers['x-api-key'] = key;
      if (configured.has('x-goog-api-key') || protocol === 'google-generative-ai') headers['x-goog-api-key'] = key;
    }
  }
  return { agent, baseUrl, headers, ...(kind === 'video' ? { videoApi: route.videoApi } : {}),
    ...(nativeGeminiImage && isGeminiImageModel(modelId) ? { imageProtocol: 'gemini' as const } : {}) };
}

export function isCustomVideoProvider(provider: Provider): boolean {
  return provider.source === 'user' && !provider.auth.native &&
    (provider.auth.method === 'apiKey' || provider.auth.method === 'none') &&
    (provider.videoModels?.length ?? 0) > 0 &&
    Object.values(provider.routing).some(route => route?.videoApi !== undefined);
}
