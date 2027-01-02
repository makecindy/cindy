import { createHash } from 'node:crypto';
import {
  isModelDisabled,
  isProviderDisabled,
  XAI_API_CUSTOM_PROVIDER_ID,
  xaiApiOfficialRuntimeAgents,
  type AgentKind,
  type MediaCapability,
  type Provider,
  type ProviderMediaModel,
} from '@cindy/model-providers';
import type { GhostMediaCapability } from '../../shared/ghost.js';
import { activeOwnerScopeKey, getActiveAppSession } from '../appSessionState.js';
import { videoConnectionRevision } from '../cindy-media/customVideoProtocol.js';
import { normalizeImageParameters } from '../cindy-media/imageParameters.js';
import { supportsMediaCapability } from '../cindy-media/mediaCapabilities.js';
import {
  listProviderMediaModels,
  type configureProviderMediaRuntime,
  type ProviderMediaRuntimeModel,
  type ProviderVideoConnection,
} from '../cindy-media/providerMediaRuntime.js';
import { canShareSubscriptionImage } from '../cindy-media/sharedSubscriptionImage.js';
import { createGatewayImageClient } from '../cindy-proxy-media/api/gatewayImageClient.js';
import { createXaiVideoProviders } from '../cindy-proxy-media/video/providers/xai.js';
import type { VideoProviderRegistry } from '../cindy-proxy-media/video/registry.js';
import { geminiImageAgent, resolveGeminiImageKey, savedGeminiRouteMatches } from '../maker-host/gemini-image-connection.js';
import { byokMediaModels, byokMediaOwnerScope, isByokMediaModelPaused, resolveByokMediaConnection } from '../model-access/byokMedia.js';
import { filterEnabledGatewayMediaModels, isMediaModelExecutable } from '../model-access/mediaModelsCore.js';
import { createByokImageChannel, pruneDynamicImageChannels, registerByokImageChannels } from './byokImageChannel.js';
import { selectExecutableCoreMediaModels, type CindyMediaCatalogConfig } from './cindyMediaCatalog.js';
import type { LegacyCindyMediaAction } from './cindyMediaCatalogConfigCore.js';
import { codexImageAccountKind, createAccountCodexImageChannel, getCodexImageAuthBinding } from './codexImageAuthBinding.js';
import { createCodexImageChannel } from './codexImageClient.js';
import { createCustomImageChannel, registerCustomImageChannels } from './customImageChannel.js';
import {
  customMediaAgents as declaredCustomMediaAgents,
  customMediaGuideProtocol,
  isCustomMediaGuideProvider,
  isCustomVideoProvider,
  mediaGuideScope,
  mediaGuideTarget,
  resolveCustomMediaConnection,
} from './customMediaConnection.js';
import { createGeminiImageChannel } from './geminiImageClient.js';
import { decodeImageResponse, ImageChannelRegistry } from './imageChannelRegistry.js';
import { createXaiImageChannel } from './xaiImageClient.js';

const MEDIA_PREFERENCE_PREFIX = 'media:';

export function encodeMediaPreference(providerId: string, modelId: string): string {
  return `${MEDIA_PREFERENCE_PREFIX}${encodeURIComponent(providerId)}:${encodeURIComponent(modelId)}`;
}

export function decodeMediaPreference(value: string): { providerId: string; modelId: string } | null {
  if (!value.startsWith(MEDIA_PREFERENCE_PREFIX)) return null;
  const encoded = value.slice(MEDIA_PREFERENCE_PREFIX.length);
  const separator = encoded.indexOf(':');
  if (separator <= 0 || separator === encoded.length - 1) return null;
  try {
    const providerId = decodeURIComponent(encoded.slice(0, separator));
    const modelId = decodeURIComponent(encoded.slice(separator + 1));
    return providerId && modelId ? { providerId, modelId } : null;
  } catch {
    return null;
  }
}

export type CindyMediaPreferenceModel = CindyMediaCatalogConfig['models'][number] & {
  modelId: string;
  modelName: string;
  providerName: string;
  group: string;
  routing?: import('@cindy/model-providers').Provider['routing'];
};

export interface CindyMediaPreferenceConfig {
  models: CindyMediaPreferenceModel[];
  defaults: { standard: string; draft: string; best: string } | null;
}

type ProviderMediaRuntime = Parameters<typeof configureProviderMediaRuntime>[0];

export interface ProviderMediaSourcePorts {
  getActiveCatalog(): { providers: Provider[] };
  getXdGatewayModels: typeof import('../maker-host/active-catalog.js').getXdGatewayModels;
  getCatalogMediaConfig(kind: 'image' | 'video', action?: LegacyCindyMediaAction, providerId?: string): Pick<CindyMediaCatalogConfig, 'models'>;
  getCindyVideoProviderRegistry(): VideoProviderRegistry | null;
  isVideoCatalogProviderReady(providerId: string): boolean;
  isCatalogMediaModelVisible: typeof import('./mediaDisplayVisibility.js').isCatalogMediaModelVisible;
  readModelDisableOverrides: typeof import('../maker-host/model-disable-store.js').readModelDisableOverrides;
  isAppSessionBoundaryPending(): boolean;
  readCustomProviderKey(providerId: string, agent: AgentKind): string | null;
  getCustomProvider: typeof import('../maker-host/custom-provider-store.js').getCustomProvider;
  getProviderSecretStore(): { get(id: 'openai-images' | 'gemini'): string | null };
  getProviderRouteCredentialRevision(providerId: string): unknown;
  isProviderRouteMutationInProgress(providerId: string): boolean;
  geminiImageConnectionId(): string | null;
  readByokCredential(providerId: string, purpose: 'image'): string | null;
  readByokInferenceBase(providerId: string): string | null;
  hasCodexOAuthLoginReadOnly(): boolean;
  hasGrokOAuthLogin(): boolean;
  getGrokAccessToken(): Promise<string>;
  getGrokOAuthCredentialGeneration(): number;
  invalidateXaiBridgeAuth(failure: { status: number; body: string; failedAccessToken: string }): Promise<unknown>;
  outboundFetch(input: Parameters<typeof fetch>[0], init?: RequestInit, beforeDispatch?: () => void): Promise<Response>;
  log: Parameters<typeof createGatewayImageClient>[0]['logger'];
}

export function createProviderMediaSources(ports: ProviderMediaSourcePorts) {
  const {
    getActiveCatalog, getXdGatewayModels, getCatalogMediaConfig, getCindyVideoProviderRegistry, isVideoCatalogProviderReady,
    isCatalogMediaModelVisible, readModelDisableOverrides, isAppSessionBoundaryPending, readCustomProviderKey, getCustomProvider,
    getProviderSecretStore, getProviderRouteCredentialRevision, isProviderRouteMutationInProgress, geminiImageConnectionId,
    readByokCredential, readByokInferenceBase, hasCodexOAuthLoginReadOnly, hasGrokOAuthLogin, getGrokAccessToken,
    getGrokOAuthCredentialGeneration, invalidateXaiBridgeAuth, outboundFetch, log,
  } = ports;
  const isGhostBoundaryPending = isAppSessionBoundaryPending;

  function getVideoProviderRegistry() {
    const registry = getCindyVideoProviderRegistry();
    if (!registry) return null;
    const xaiCatalogProvider = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
    const xaiCatalogProviderId = xaiCatalogProvider?.id;
    const xaiAliases = xaiCatalogProvider?.videoModels?.map((model) => model.id) ?? [];
    const routableXaiAliases = xaiCatalogProviderId
      ? xaiAliases.filter(
          (alias) => !registry.hasAlias(alias) || registry.hasAlias(alias, xaiCatalogProviderId),
        )
      : [];
    if (xaiCatalogProviderId && routableXaiAliases.some((alias) => !registry.hasAlias(alias))) {
      const providers = createXaiVideoProviders({
        modelAliases: routableXaiAliases,
        hasOAuthLogin: () => hasGrokOAuthLogin(),
        getAccessToken: () => getGrokAccessToken(),
        getCredentialGeneration: () => getGrokOAuthCredentialGeneration(),
        getOwnerScopeKey: () => activeOwnerScopeKey(),
        isOwnerBoundaryPending: () => isAppSessionBoundaryPending(),
        fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
        beforeDispatch: (model) => assertMediaModelStillEnabled('video', model),
        onAuthRejected: (failure) => invalidateXaiBridgeAuth(failure),
      });
      for (const provider of providers) registry.registerOrExtend(provider, xaiCatalogProviderId);
    }
    return registry;
  }

  function getMediaPreferenceConfig(capability: GhostMediaCapability): CindyMediaPreferenceConfig {
    const kind = capability.startsWith('image.') ? 'image' : 'video';
    const coreCapability: MediaCapability =
      capability === 'video.edit' ? 'video.image_to_video' : capability;
    const providers = new Map(
      getActiveCatalog().providers.map((provider) => [provider.id, provider] as const),
    );
    const providerModels: CindyMediaPreferenceModel[] = selectExecutableCoreMediaModels(
      kind === 'video'
        ? [
            ...listLocalProviderVideoModels(true),
            ...listGuideMediaModels(true, [coreCapability]).filter((model) => model.mode === 'video_generation'),
          ]
        : listProviderMediaModels(),
      kind,
      (model) => supportsMediaCapability(model.modalities, coreCapability),
    ).map((model) => {
      const provider = providers.get(model.providerId);
      const providerName = provider?.name ?? model.providerId;
      return {
        id: encodeMediaPreference(model.providerId, model.id),
        modelId: model.id,
        label: model.name,
        modelName: model.name,
        providerId: model.providerId,
        providerName,
        group: providerName,
        ...(provider?.routing ? { routing: provider.routing } : {}),
        supportsEdit: supportsMediaCapability(model.modalities, kind === 'image' ? 'image.edit' : 'video.image_to_video'),
      };
    });
    const gatewayModels: CindyMediaPreferenceModel[] = selectExecutableCoreMediaModels(
      filterEnabledGatewayMediaModels(
        getXdGatewayModels(),
        coreCapability,
        readModelDisableOverrides(),
      ).filter((model) =>
        isCatalogMediaModelVisible(
          'xd',
          model.id,
          'defaultEnabled' in model ? model.defaultEnabled : undefined,
          undefined,
          kind,
        ),
      ),
      kind,
      (model) => isMediaModelExecutable(model.id, coreCapability),
    ).map((model) => {
      const provider = providers.get('xd');
      const providerName = provider?.name ?? 'Cindy AI';
      const modelName = model.name ?? model.id;
      return {
        id: encodeMediaPreference('xd', model.id),
        modelId: model.id,
        label: modelName,
        modelName,
        providerId: 'xd',
        providerName,
        group: providerName,
        ...(provider?.routing ? { routing: provider.routing } : {}),
        supportsEdit: isMediaModelExecutable(
          model.id,
          kind === 'image' ? 'image.edit' : 'video.image_to_video',
        ),
      };
    });
    const models = [...gatewayModels, ...providerModels];
    const standard = gatewayModels[0]?.id ?? providerModels[0]?.id;
    return {
      models,
      defaults: standard ? { standard, draft: standard, best: standard } : null,
    };
  }

  function assertMediaModelStillEnabled(
    kind: 'image' | 'video',
    model: string,
    providerId?: string,
    action: LegacyCindyMediaAction = 'generate',
  ): void {
    const capability: GhostMediaCapability = `${kind}.${action}`;
    const available =
      providerId && kind === 'image' && providerId !== 'xd'
        ? getMediaPreferenceConfig(capability).models.some(
            (candidate) => candidate.providerId === providerId && candidate.modelId === model,
          )
        : getCatalogMediaConfig(kind, action, providerId).models.some(
            (candidate) =>
              candidate.id === model && (!providerId || candidate.providerId === providerId),
          );
    if (!available) {
      throw new Error(
        kind === 'image'
          ? '图像模型不可用(可能已停用或来源凭证未就绪),本次生成已取消'
          : '视频模型不可用(可能已停用或来源凭证未就绪),本次生成已取消',
      );
    }
  }

  const registeredCodexImageAccounts = new Set<string>();
  const registeredByokImageAccounts = new Set<string>();
  const registeredCustomImageAccounts = new Set<string>();
  let imageChannelRegistrySingleton: ImageChannelRegistry | null = null;
  function getImageChannelRegistry(): ImageChannelRegistry {
    if (!imageChannelRegistrySingleton) {
      const registry = new ImageChannelRegistry();
      const readXaiApiImageKey = (): string | null => {
        const provider = getActiveCatalog().providers.find(
          (candidate) => candidate.id === XAI_API_CUSTOM_PROVIDER_ID,
        );
        for (const agent of xaiApiOfficialRuntimeAgents(provider)) {
          const value = readCustomProviderKey(XAI_API_CUSTOM_PROVIDER_ID, agent)?.trim();
          if (value) return value;
        }
        return null;
      };
      const hasXaiApiImageKey = (): boolean =>
        getActiveCatalog().providers.some((provider) => provider.id === XAI_API_CUSTOM_PROVIDER_ID) &&
        readXaiApiImageKey() !== null;
      registry.register(
        'xai-api',
        createXaiImageChannel({
          hasApiKey: hasXaiApiImageKey,
          getApiKey: readXaiApiImageKey,
          hasOAuthLogin: () => false,
          getCredentialGeneration: () => 0,
          getOwnerScopeKey: () => activeOwnerScopeKey(),
          isOwnerBoundaryPending: () => isGhostBoundaryPending(),
          fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
          beforeDispatch: (model) => assertMediaModelStillEnabled('image', model, 'xai-api'),
        }),
      );
      registry.register(
        'xai',
        createXaiImageChannel({
          hasOAuthLogin: () => hasGrokOAuthLogin(),
          getAccessToken: () => getGrokAccessToken(),
          getCredentialGeneration: () => getGrokOAuthCredentialGeneration(),
          getOwnerScopeKey: () => activeOwnerScopeKey(),
          isOwnerBoundaryPending: () => isGhostBoundaryPending(),
          fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
          beforeDispatch: (model) => assertMediaModelStillEnabled('image', model),
          onAuthRejected: (failure) => invalidateXaiBridgeAuth(failure),
        }),
      );
      registry.register(
        'gemini',
        createGeminiImageChannel({
          credentialScope: () => {
            const id = geminiImageConnectionId();
            return JSON.stringify([activeOwnerScopeKey(), id, id && getProviderRouteCredentialRevision(id)]);
          },
          getApiKey: () => resolveGeminiImageKey(
            geminiImageConnectionId(),
            id => isProviderRouteMutationInProgress(id) || isProviderDisabled(readModelDisableOverrides(), id) ? undefined
              : getActiveCatalog().providers.find(provider => provider.id === id),
            readCustomProviderKey,
            () => getProviderSecretStore().get('gemini'),
          ),
          fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
          beforeDispatch: model => {
            assertMediaModelStillEnabled('image', model);
            const id = geminiImageConnectionId();
            if (!id) return;
            const agent = geminiImageAgent(getActiveCatalog().providers.find(provider => provider.id === id));
            return getCustomProvider(id).then(config => {
              if (!savedGeminiRouteMatches(config, agent)) throw new Error('Gemini API 连接已变更，请重新选择连接');
              assertMediaModelStillEnabled('image', model);
            });
          },
        }),
      );
      const openaiImagesClient = createGatewayImageClient({
        getApiKey: () => getProviderSecretStore().get('openai-images'),
        logger: log,
        fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
        proxy: {
          baseUrl: 'https://api.openai.com',
          generatePath: '/v1/images/generations',
          editPath: '/v1/images/edits',
        },
        brandLabel: 'OpenAI',
        missingKeyMessage: 'OpenAI 图像 API key 未配置,请到「设置 → 模型供应商 → OpenAI」填入后重试',
        beforeDispatch: (model) => assertMediaModelStillEnabled('image', `openai/${model}`, 'openai'),
      });
      const stripOpenaiPrefix = (id: string) =>
        id.startsWith('openai/') ? id.slice('openai/'.length) : id;
      const hasOpenaiPlatformKey = () =>
        (getProviderSecretStore().get('openai-images')?.trim() ?? '') !== '';
      const codexImagesClient = createCodexImageChannel({
        hasOAuthLogin: hasCodexOAuthLoginReadOnly,
        getAuth: () => getCodexImageAuthBinding().getAuth(),
        onAuthFailure: async (failure) => {
          await getCodexImageAuthBinding().onAuthFailure(failure);
        },
        fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
        beforeDispatch: (model) => assertMediaModelStillEnabled('image', model, 'openai'),
      });
      registry.register('openai', {
        imageProtocol: 'openai',
        ready: () => hasOpenaiPlatformKey() || codexImagesClient.ready(),
        generateImage: (params) =>
          hasOpenaiPlatformKey()
            ? openaiImagesClient.generateImage(
                {
                  model: stripOpenaiPrefix(params.model),
                  prompt: params.prompt,
                  ...normalizeImageParameters('openai', params.model, params),
                },
                params.signal,
              )
            : codexImagesClient.generateImage(params),
        editImage: (params) =>
          hasOpenaiPlatformKey()
            ? openaiImagesClient.editImage(
                {
                  model: stripOpenaiPrefix(params.model),
                  prompt: params.prompt,
                  imagePaths: params.imagePaths,
                  ...normalizeImageParameters('openai', params.model, params),
                },
                params.signal,
              )
            : codexImagesClient.editImage(params),
      });
      imageChannelRegistrySingleton = registry;
    }
    const imageProviders = getActiveCatalog().providers;
    pruneDynamicImageChannels(
      imageChannelRegistrySingleton,
      imageProviders,
      registeredCodexImageAccounts,
      registeredByokImageAccounts,
      registeredCustomImageAccounts,
    );
    for (const provider of imageProviders) {
      if (!codexImageAccountKind(provider) || registeredCodexImageAccounts.has(provider.id)) continue;
      const providerId = provider.id;
      imageChannelRegistrySingleton.register(
        providerId,
        createAccountCodexImageChannel(providerId, () => getActiveCatalog().providers.find(p => p.id === providerId), {
          fetchImplementation: outboundFetch,
          beforeDispatch: (model) => assertMediaModelStillEnabled('image', model, providerId),
        }),
      );
      registeredCodexImageAccounts.add(providerId);
    }
    registerByokImageChannels(
      imageChannelRegistrySingleton,
      imageProviders,
      registeredByokImageAccounts,
      (provider) => {
        const providerId = provider.id;
        return createByokImageChannel({
          brandLabel: provider.name,
          getApiKey: () => readByokCredential(providerId, 'image'),
          getBaseUrl: () => readByokInferenceBase(providerId),
          getSupportsEdit: () => {
            const current = getActiveCatalog().providers.find(
              (candidate) => candidate.id === providerId,
            );
            return (current?.imageModels ?? []).some(
              (model) => model.modalities?.input.includes('image') === true,
            );
          },
          fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
          beforeDispatch: (model) => assertMediaModelStillEnabled('image', model, providerId),
          logger: log,
        });
      },
    );
    registerCustomImageChannels(
      imageChannelRegistrySingleton,
      imageProviders,
      registeredCustomImageAccounts,
      (providerId) => createCustomImageChannel({
        getProvider: () => getActiveCatalog().providers.find(provider => provider.id === providerId),
        readApiKey: agent => readCustomProviderKey(providerId, agent),
        getOwnerScopeKey: activeOwnerScopeKey,
        isOwnerBoundaryPending: isGhostBoundaryPending,
        fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
        beforeDispatch: model => assertMediaModelStillEnabled('image', model, providerId),
        logger: log,
      }),
    );
    return imageChannelRegistrySingleton;
  }

  function resolveImageChannelForModel(
    model: string,
    operation: 'generate' | 'edit' = 'generate',
    providerId?: string,
  ) {
    if (providerId) {
      const capability: MediaCapability = operation === 'edit' ? 'image.edit' : 'image.generate';
      const exact = getMediaPreferenceConfig(capability).models.find(
        (candidate) => candidate.providerId === providerId && candidate.modelId === model,
      );
      if (!exact) throw new Error('图像模型或来源不可用,本次生成已取消');
      if (operation === 'edit' && !exact.supportsEdit) {
        throw new Error(`图像来源 ${providerId} 不支持图像编辑,请在设置中选择支持编辑的来源`);
      }
      return getImageChannelRegistry().resolve(providerId, model);
    }
    const entry = getCatalogMediaConfig('image').models.find((m) => m.id === model);
    if (!entry) {
      const slash = model.indexOf('/');
      if (slash > 0) getImageChannelRegistry().resolve(model.slice(0, slash));
      throw new Error('图像模型不可用,本次生成已取消');
    }
    if (operation === 'edit' && !entry.supportsEdit) {
      throw new Error(`图像来源 ${entry.providerId} 不支持图像编辑,请在设置中选择支持编辑的来源`);
    }
    return getImageChannelRegistry().resolve(entry.providerId, model);
  }

  function customMediaAgents(provider: Provider, model: ProviderMediaModel, respectDisplaySwitch: boolean, capabilities: readonly MediaCapability[] = []): AgentKind[] {
    return declaredCustomMediaAgents(provider, model, capabilities).filter(agent => !respectDisplaySwitch ||
      isCatalogMediaModelVisible(provider.id, model.id, provider.models[agent]?.find(member => member.id === model.id && member.mode === model.mode)?.defaultEnabled, agent, model.mode === 'video_generation' ? 'video' : model.mode === 'audio_speech' ? 'audio' : 'image'));
  }

  function listGuideMediaModels(respectDisplaySwitch: boolean, capabilities: readonly MediaCapability[] = []): ProviderMediaRuntimeModel[] {
    const access = readModelDisableOverrides();
    return getActiveCatalog().providers.flatMap((provider): ProviderMediaRuntimeModel[] => {
      if (isProviderDisabled(access, provider.id)) return [];
      if (provider.source === 'organization') {
        return byokMediaModels(provider).filter(model => !isModelDisabled(access, provider.id, model.id) &&
          capabilities.every(capability => supportsMediaCapability(model.modalities, capability)));
      }
      if (!isCustomMediaGuideProvider(provider)) return [];
      return (provider.audioModels ?? []).flatMap((model): ProviderMediaRuntimeModel[] => {
        if (model.mode !== 'audio_speech' || model.disabled || isModelDisabled(access, provider.id, model.id)) return [];
        const sourceAgents = customMediaAgents(provider, model, respectDisplaySwitch, capabilities)
          .filter(agent => provider.models[agent]?.some(member => member.id === model.id && member.presetMedia));
        if (!sourceAgents.length) return [];
        return [{ providerId: provider.id, id: model.id, name: model.name, mode: 'audio_speech', guideDriven: true,
          modalities: model.modalities ?? { input: ['text'], output: ['audio'] }, sourceAgent: sourceAgents[0], sourceAgents }];
      });
    });
  }

  function listLocalProviderMediaModels(respectDisplaySwitch = false, capabilities: readonly MediaCapability[] = []) {
    const access = readModelDisableOverrides();
    return getActiveCatalog().providers.flatMap((provider) => {
      if (!provider.imageModels?.length || provider.id === 'xd' || isProviderDisabled(access, provider.id)) {
        return [];
      }
      const guideDriven = provider.source === 'user' && !provider.auth.native && ['apiKey', 'none'].includes(provider.auth.method);
      const channel = getImageChannelRegistry().readyChannel(provider.id);
      if (!guideDriven && !channel) return [];
      return provider.imageModels.flatMap((model) => {
        if (isModelDisabled(access, provider.id, model.id)) return [];
        const sourceAgents = guideDriven ? customMediaAgents(provider, model, respectDisplaySwitch, capabilities) : [];
        if (guideDriven && !sourceAgents.length) return [];
        const modelReady = channel !== undefined && channel.isModelReady?.(model.id) !== false;
        if (
          (!guideDriven && !modelReady) ||
          (respectDisplaySwitch && !guideDriven &&
            !isCatalogMediaModelVisible(provider.id, model.id, model.defaultEnabled, undefined, 'image'))
        ) {
          return [];
        }
        const supportsEdit = guideDriven ? sourceAgents.some(agent => provider.models[agent]?.find(candidate => candidate.id === model.id)?.modalities?.input.includes('image')) : channel?.supportsEdit !== false;
        const modalities = guideDriven ? {
          input: [...new Set(sourceAgents.flatMap(agent => provider.models[agent]?.find(candidate => candidate.id === model.id)?.modalities?.input ?? ['text']))],
          output: ['image'],
        } : model.modalities ?? {
          input: supportsEdit ? ['text', 'image'] : ['text'],
          output: ['image'],
        };
        if (!modalities.output.includes('image')) return [];
        const input = supportsEdit
          ? [...modalities.input]
          : modalities.input.filter((modality) => modality !== 'image');
        return [
          {
            id: model.id,
            name: model.name,
            providerId: provider.id,
            mode: 'image_generation' as const,
            ...(guideDriven ? { guideDriven, sourceAgent: model.sourceAgent && sourceAgents.includes(model.sourceAgent) ? model.sourceAgent : sourceAgents.length === 1 ? sourceAgents[0] : undefined, sourceAgents } : {}),
            imageProtocol: modelReady ? channel.imageProtocol : undefined,
            modalities: { input, output: [...modalities.output] },
            ...(model.officialDocs ? { officialDocs: model.officialDocs } : {}),
          },
        ];
      });
    });
  }

  function listLocalProviderVideoModels(respectDisplaySwitch = false, capabilities: readonly MediaCapability[] = []): ProviderMediaRuntimeModel[] {
    const access = readModelDisableOverrides();
    const registry = getVideoProviderRegistry();
    return getActiveCatalog().providers.flatMap((provider) => {
      if (
        provider.id === 'xd' ||
        isProviderDisabled(access, provider.id) ||
        (!isVideoCatalogProviderReady(provider.id) &&
          !(provider.source === 'user' && !provider.auth.native && ['apiKey', 'none'].includes(provider.auth.method)))
      ) {
        return [];
      }
      return (provider.videoModels ?? []).flatMap((model) => {
        const guideDriven = provider.source === 'user' && !provider.auth.native && ['apiKey', 'none'].includes(provider.auth.method);
        const sourceAgents = guideDriven ? customMediaAgents(provider, model, respectDisplaySwitch, capabilities) : [];
        if (
          (guideDriven && !sourceAgents.length) ||
          isModelDisabled(access, provider.id, model.id) ||
          (!guideDriven && (isCustomVideoProvider(provider)
            ? !resolveCustomVideoConnection(provider.id, model.id)
            : !registry?.hasAlias(model.id, provider.id))) ||
          (respectDisplaySwitch && !guideDriven &&
            !isCatalogMediaModelVisible(provider.id, model.id, model.defaultEnabled, undefined, 'video'))
        ) {
          return [];
        }
        const modalities = guideDriven ? {
          input: [...new Set(sourceAgents.flatMap(agent => provider.models[agent]?.find(candidate => candidate.id === model.id)?.modalities?.input ?? ['text']))],
          output: ['video'],
        } : model.modalities ?? {
          input: ['text', 'image'],
          output: ['video'],
        };
        if (!modalities.output.includes('video')) return [];
        return [
          {
            id: model.id,
            name: model.name,
            providerId: provider.id,
            mode: 'video_generation' as const,
            ...(guideDriven ? { guideDriven, sourceAgent: model.sourceAgent && sourceAgents.includes(model.sourceAgent) ? model.sourceAgent : sourceAgents.length === 1 ? sourceAgents[0] : undefined, sourceAgents } : {}),
            ...(isCustomVideoProvider(provider) && model.sourceAgent
              ? { videoProtocol: provider.routing[model.sourceAgent]?.videoApi }
              : provider.id === 'xai' ? { videoProtocol: 'xai-videos' as const } : {}),
            modalities: { input: [...modalities.input], output: [...modalities.output] },
            ...(model.officialDocs ? { officialDocs: model.officialDocs } : {}),
          },
        ];
      });
    });
  }

  async function resolveNativeVideoConnection(providerId: string, modelId: string): Promise<ProviderVideoConnection | null> {
    const registry = getVideoProviderRegistry();
    if (providerId !== 'xai' || !registry?.hasAlias(modelId, providerId) || !isVideoCatalogProviderReady(providerId)) return null;
    const owner = activeOwnerScopeKey();
    const generation = getGrokOAuthCredentialGeneration();
    const assertCurrent = () => {
      if (isGhostBoundaryPending() || activeOwnerScopeKey() !== owner ||
          getGrokOAuthCredentialGeneration() !== generation || !hasGrokOAuthLogin()) {
        throw new Error('视频来源或账号已改变，本次操作已停止；不要重新生成');
      }
    };
    let token = await getGrokAccessToken();
    assertCurrent();
    const headers = { Authorization: `Bearer ${token}` };
    return {
      baseUrl: 'https://api.x.ai/v1', headers,
      revision: createHash('sha256').update(JSON.stringify([providerId, modelId, owner, generation])).digest('hex'),
      requestModelId: registry.resolveByAlias(modelId).internalModel,
      assertCurrent,
      onAuthRejected: async failure => {
        const failedAccessToken = token;
        await invalidateXaiBridgeAuth({ ...failure, failedAccessToken });
        assertCurrent();
        token = await getGrokAccessToken();
        assertCurrent();
        headers.Authorization = `Bearer ${token}`;
        return token !== failedAccessToken;
      },
    };
  }

  function resolveCustomVideoConnection(providerId: string, modelId: string, agent?: AgentKind): ProviderVideoConnection | null {
    const options = {
      getProvider: () => getActiveCatalog().providers.find(provider => provider.id === providerId),
      readApiKey: (agent: AgentKind) => readCustomProviderKey(providerId, agent),
      isOwnerBoundaryPending: () => isGhostBoundaryPending(),
    };
    const selection = agent ? { agent } : undefined;
    const binding = resolveCustomMediaConnection(options, modelId, 'video', selection);
    if (!binding) return null;
    const owner = activeOwnerScopeKey();
    const revision = videoConnectionRevision(providerId, modelId, binding);
    return {
      baseUrl: binding.baseUrl,
      headers: binding.headers,
      revision,
      assertCurrent: () => {
        const current = resolveCustomMediaConnection(options, modelId, 'video', selection);
        if (isGhostBoundaryPending() || owner !== activeOwnerScopeKey() || !current ||
            revision !== videoConnectionRevision(providerId, modelId, current)) {
          throw new Error('视频连接或账号已改变，本次操作已停止；请恢复原连接后查询原任务');
        }
      },
    };
  }

  const runtime: ProviderMediaRuntime = {
    async generateSharedSubscriptionImage(request, assertAllowed, signal) {
      const { providerId, model, prompt, size, aspectRatio, quality, resolution, nativeParameters } = request;
      const beforeDispatch = () => {
        assertAllowed();
        const provider = getActiveCatalog().providers.find(candidate => candidate.id === providerId);
        if (!provider || !canShareSubscriptionImage(provider, model)
          || !listLocalProviderMediaModels(false, ['image.generate']).some(candidate =>
            candidate.providerId === providerId && candidate.id === model)) {
          throw new Error('SHARED_IMAGE_UNAVAILABLE');
        }
      };
      beforeDispatch();
      const remoteAuth = await getCodexImageAuthBinding().acquireAuth?.(providerId, model, true);
      if (!remoteAuth) throw new Error('SHARED_IMAGE_UNAVAILABLE');
      try {
        const channel = createCodexImageChannel({
          providerId,
          hasOAuthLogin: () => true,
          getAuth: remoteAuth.getAuth,
          onAuthFailure: async failure => { await remoteAuth.onAuthFailure(failure); },
          fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
          beforeDispatch: () => { beforeDispatch(); remoteAuth.assertDispatchable(); },
        });
        return decodeImageResponse(await channel.generateImage({ model, prompt, size, aspectRatio, quality, resolution, nativeParameters, signal }));
      } finally {
        remoteAuth.release();
      }
    },
    guideTarget: target => mediaGuideTarget(getActiveCatalog().providers.find(provider => provider.id === target.providerId), target),
    guideOfficialOnly: target => getActiveCatalog().providers.some(provider => provider.source === 'organization' &&
      provider.id === target.providerId && provider.byokMediaModels?.some(model => model.id === target.modelId)),
    pausedModel: (providerId, modelId) => getActiveCatalog().providers.some(provider => provider.source === 'organization' &&
      (providerId === undefined || provider.id === providerId) && isByokMediaModelPaused(provider.byokMediaModels, modelId)),
    guideProtocol: target => {
      const provider = getActiveCatalog().providers.find(provider => provider.id === target.providerId);
      if (provider?.source === 'organization') {
        const model = provider.byokMediaModels?.find(item => item.id === target.modelId);
        if (model) return model.nativeApi;
      }
      if (provider && isCustomMediaGuideProvider(provider)) return customMediaGuideProtocol(provider, target.modelId, target.agent);
      return customMediaGuideProtocol(provider, target.modelId, target.agent) ??
        (provider?.imageModels?.some(model => model.id === target.modelId)
          ? getImageChannelRegistry().protocolForProvider(target.providerId)
          : target.providerId === 'xai' ? 'xai-videos' : undefined);
    },
    resolveHttpConnection: (providerId, modelId, capability, agent) => {
      if (getActiveCatalog().providers.some(provider => provider.id === providerId && provider.source === 'organization')) {
        return resolveByokMediaConnection(providerId, modelId, capability, agent,
          () => byokMediaOwnerScope(getActiveAppSession(), isGhostBoundaryPending()));
      }
      const kind = capability.startsWith('image.') ? 'image' : capability === 'audio.generate' ? 'audio' : 'video';
      const options = {
        getProvider: () => getActiveCatalog().providers.find(provider => provider.id === providerId),
        readApiKey: (runtime: AgentKind) => readCustomProviderKey(providerId, runtime),
        isOwnerBoundaryPending: () => isGhostBoundaryPending(),
      };
      const declaration = options.getProvider()?.models[agent]?.find(model => model.id === modelId);
      if (!declaration || !supportsMediaCapability(declaration.modalities ?? { input: ['text'], output: [kind] }, capability)) return null;
      const binding = resolveCustomMediaConnection(options, modelId, kind, { guideDriven: true, agent });
      if (!binding) return null;
      const owner = activeOwnerScopeKey();
      const revision = videoConnectionRevision(providerId, modelId, binding);
      return { baseUrl: binding.baseUrl, headers: binding.headers, revision, imageProtocol: binding.imageProtocol,
        assertCurrent: () => {
          const current = resolveCustomMediaConnection(options, modelId, kind, { guideDriven: true, agent });
          if (isGhostBoundaryPending() || owner !== activeOwnerScopeKey() || !current ||
              revision !== videoConnectionRevision(providerId, modelId, current)) throw new Error('媒体连接或账号已改变，请恢复原连接后查询原任务；不要重新生成');
        },
      };
    },
    guideScope: target => {
      const provider = getActiveCatalog().providers.find(provider => provider.id === target.providerId);
      return mediaGuideScope(provider, target);
    },
    resolveVideoConnection: (providerId, modelId, agent) => providerId === 'xai'
      ? resolveNativeVideoConnection(providerId, modelId)
      : resolveCustomVideoConnection(providerId, modelId, agent),
    listModels: capabilities => listLocalProviderMediaModels(true, capabilities),
    listGuideModels: capabilities => listGuideMediaModels(true, capabilities),
    listVideoModels: capabilities => listLocalProviderVideoModels(true, capabilities),
    listExecutableModels: () => listLocalProviderMediaModels(false),
    listExecutableGuideModels: () => listGuideMediaModels(false),
    listExecutableVideoModels: () => listLocalProviderVideoModels(false),
    invoke: async (request) => {
      if (request.capability !== 'image.generate' && request.capability !== 'image.edit') {
        throw new Error('当前第三方 Provider 执行通道不支持该媒体能力');
      }
      const operation = request.capability === 'image.edit' ? 'edit' : 'generate';
      const channel = resolveImageChannelForModel(request.modelId, operation, request.providerId);
      if (
        operation === 'edit' &&
        channel.maxEditImages !== undefined &&
        request.imagePaths.length > channel.maxEditImages
      ) {
        throw new Error(`当前图像来源最多支持 ${channel.maxEditImages} 张参考图`);
      }
      const response =
        operation === 'edit'
          ? await channel.editImage({
              model: request.modelId,
              prompt: request.prompt,
              imagePaths: request.imagePaths,
              ...normalizeImageParameters(channel.imageProtocol, request.modelId, request),
              signal: request.signal,
            })
          : await channel.generateImage({
              model: request.modelId,
              prompt: request.prompt,
              ...normalizeImageParameters(channel.imageProtocol, request.modelId, request),
              signal: request.signal,
            });
      const first = response.data[0];
      if (!first?.b64_json && first?.url) return { url: first.url };
      return decodeImageResponse(response);
    },
  };

  return {
    getVideoProviderRegistry, getMediaPreferenceConfig, assertMediaModelStillEnabled, getImageChannelRegistry, resolveImageChannelForModel,
    listLocalProviderVideoModels, runtime,
  };
}
