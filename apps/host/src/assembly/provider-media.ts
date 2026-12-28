import type { MediaCapability } from '@cindy/model-providers';
import { isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { codexImageAccountKind, getCodexImageAuthBinding } from '../../../desktop/src/main/cindy-brain/codexImageAuthBinding.js';
import { readCindyMediaCatalogConfig } from '../../../desktop/src/main/cindy-brain/cindyMediaCatalogConfigCore.js';
import { isCatalogMediaModelVisible } from '../../../desktop/src/main/cindy-brain/mediaDisplayVisibility.js';
import { createProviderMediaSources } from '../../../desktop/src/main/cindy-brain/providerMediaSourcesCore.js';
import { VideoProviderRegistry } from '../../../desktop/src/main/cindy-proxy-media/video/registry.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { getActiveCatalog, getXdGatewayModels } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { getCustomProvider } from '../../../desktop/src/main/maker-host/custom-provider-store.js';
import { geminiImageConnectionId } from '../../../desktop/src/main/maker-host/gemini-image-connection.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { getProviderRouteCredentialRevision, isProviderRouteMutationInProgress } from '../../../desktop/src/main/maker-host/provider-route.js';
import { createXaiAuthInvalidationHost } from '../../../desktop/src/main/maker-host/xaiAuthInvalidationCore.js';
import { readByokCredential, readByokInferenceBase } from '../../../desktop/src/main/model-access/byokCredentials.js';
import { PROVIDER_SHARE_AGENT_DEVICE_PREFIX } from '../../../desktop/src/shared/providerShare.js';
import type { createHostProviderConfig } from '../agent/provider-config.js';
import { hostPluginCatalogSources } from './plugin-cindy-images.js';

type ProviderConfig = Pick<ReturnType<typeof createHostProviderConfig>, 'builtinStore' | 'readKey' | 'grok'>;

export interface HostProviderMediaPorts {
  providerConfig(): ProviderConfig | null;
  gateway(): { endpoint: string } | null;
  outboundFetch: Parameters<typeof createProviderMediaSources>[0]['outboundFetch'];
}

const log = createLogger('host-provider-media');

function hasHostCodexImageLogin(): boolean {
  try {
    return getCodexImageAuthBinding().hasAuth?.('openai') === true;
  } catch {
    return false;
  }
}

export function unsupportedHostMediaSource(providerId: string): string | null {
  if (providerId.startsWith(PROVIDER_SHARE_AGENT_DEVICE_PREFIX)) {
    return 'Host 暂不支持使用别人共享的订阅生成图片，本次没有提交。请换用自己的连接或 Cindy AI';
  }
  if (codexImageAccountKind(getActiveCatalog().providers.find(provider => provider.id === providerId))) {
    return 'Host 暂不支持用额外添加的 ChatGPT 账号生成图片，本次没有提交。请换用主 ChatGPT 账号或其他图片来源';
  }
  return null;
}

export function unsupportedHostMediaNote(capability?: MediaCapability): string | null {
  if (capability && !capability.startsWith('image.')) return null;
  const names = getActiveCatalog().providers.filter(provider => codexImageAccountKind(provider)).map(provider => provider.name);
  return names.length ? `Host 暂不支持用额外添加的 ChatGPT 账号生成图片，未列出：${names.join('、')}` : null;
}

export function createHostProviderMediaSources(ports: HostProviderMediaPorts) {
  const config = () => {
    const current = ports.providerConfig();
    if (!current) throw new Error('当前账号的模型连接尚未就绪，请稍后重试');
    return current;
  };
  const readOr = <T>(source: string, fallback: T, read: () => T): T => {
    try {
      return read();
    } catch (error) {
      log.warn('saved credential is unreadable, its media source stays unavailable', { source, error: String(error) });
      return fallback;
    }
  };
  const hasGrokOAuthLogin = () => !isAppSessionBoundaryPending() &&
    readOr('xai', false, () => ports.providerConfig()?.grok.hasGrokOAuthLogin('xai') === true);
  const isVideoCatalogProviderReady = (providerId: string) => providerId === 'xai' && hasGrokOAuthLogin();
  const videoRegistry = new VideoProviderRegistry();
  const catalog = hostPluginCatalogSources(() => {
    const gateway = ports.gateway();
    return gateway && { gateway };
  });
  const sources: ReturnType<typeof createProviderMediaSources> = createProviderMediaSources({
    getActiveCatalog,
    getXdGatewayModels,
    getCatalogMediaConfig: (kind, action, providerId) => readCindyMediaCatalogConfig({
      ...catalog,
      imageReadiness: () => sources.getImageChannelRegistry(),
      videoAliases: () => sources.getVideoProviderRegistry(),
      isVideoProviderReady: isVideoCatalogProviderReady,
    }, kind, action, providerId),
    getCindyVideoProviderRegistry: () => videoRegistry,
    isVideoCatalogProviderReady,
    isCatalogMediaModelVisible,
    readModelDisableOverrides,
    isAppSessionBoundaryPending,
    readCustomProviderKey: (providerId, agent) => readOr(providerId, null, () => ports.providerConfig()?.readKey(providerId, agent) ?? null),
    getCustomProvider,
    getProviderSecretStore: () => ({ get: id => readOr(id, null, () => ports.providerConfig()?.builtinStore.get(id) ?? null) }),
    getProviderRouteCredentialRevision,
    isProviderRouteMutationInProgress,
    geminiImageConnectionId,
    readByokCredential,
    readByokInferenceBase,
    hasCodexOAuthLoginReadOnly: hasHostCodexImageLogin,
    hasGrokOAuthLogin,
    getGrokAccessToken: () => config().grok.getGrokAccessToken('xai'),
    getGrokOAuthCredentialGeneration: () => config().grok.getGrokOAuthCredentialGeneration('xai'),
    invalidateXaiBridgeAuth: failure => createXaiAuthInvalidationHost(config().grok).invalidateXaiBridgeAuth(failure),
    outboundFetch: (...args) => ports.outboundFetch(...args),
    log,
  });
  return sources.runtime;
}
