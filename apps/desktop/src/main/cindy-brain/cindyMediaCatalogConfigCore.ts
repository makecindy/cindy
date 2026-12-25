import {
  isModelDisabled,
  isModelDisabledWithUniqueLegacyBasename,
  isProviderDisabled,
  type MediaCapability,
  type ModelDisableOverrides,
} from '@cindy/model-providers';

import type { ModelAccessStatus } from '../../shared/modelAccess.js';
import {
  deriveCindyMediaConfig,
  type CindyCapabilityKind,
  type CindyMediaCatalogConfig,
  type CindyMediaProviderSlice,
} from './cindyMediaCatalog.js';

export type LegacyCindyMediaAction = 'generate' | 'edit';

export interface CindyMediaImageReadiness {
  isProviderReady(providerId: string, modelId: string): boolean;
  isProviderLegacyReady(providerId: string): boolean;
  isProviderEditReady(providerId: string): boolean;
}

export interface CindyMediaCatalogPorts {
  imageReadiness(): CindyMediaImageReadiness | null;
  disableOverrides(): ModelDisableOverrides;
  providers(): readonly CindyMediaProviderSlice[];
  xdGatewayModels(): readonly { id: string; mode?: string }[];
  videoAliases(): { hasAlias(modelId: string, providerId?: string): boolean } | null;
  isExecutableForLegacyInput(modelId: string, capability: MediaCapability): boolean;
  isKnownEmbeddingModel(modelId: string): boolean;
  isVideoProviderReady(providerId: string): boolean;
  isXdGatewayProviderReady(providerId: string): boolean;
  isMediaModelVisible(providerId: string, modelId: string, defaultEnabled: boolean | undefined, kind: 'image' | 'video'): boolean;
  warn(message: string, meta: Record<string, unknown>): void;
}

export function isXdGatewayProviderReadyWith(
  providerId: string,
  gateway: { canUseCindyGateway: boolean; baseUrl(): string },
): boolean {
  if (providerId !== 'xd') return true;
  return gateway.canUseCindyGateway && gateway.baseUrl().trim() !== '';
}

export function isModelAccessReadyWith(access: { canUseCindyGateway: boolean; credential(): string | null | undefined }): boolean {
  return access.canUseCindyGateway && Boolean(access.credential());
}

export function isModelAccessTransientState(state: ModelAccessStatus['state'] | undefined): boolean {
  return state === 'syncing' || state === 'failed';
}

export function isXdMediaModelExecutableForCatalog(
  kind: CindyCapabilityKind,
  modelId: string,
  action: LegacyCindyMediaAction | undefined,
  isExecutableForLegacyInput: CindyMediaCatalogPorts['isExecutableForLegacyInput'],
): boolean {
  if (kind === 'image') {
    if (action) {
      return isExecutableForLegacyInput(
        modelId,
        action === 'edit' ? 'image.edit' : 'image.generate',
      );
    }
    return (
      isExecutableForLegacyInput(modelId, 'image.generate') ||
      isExecutableForLegacyInput(modelId, 'image.edit')
    );
  }
  if (kind === 'video') {
    if (action) {
      return isExecutableForLegacyInput(
        modelId,
        action === 'edit' ? 'video.image_to_video' : 'video.generate',
      );
    }
    return (
      isExecutableForLegacyInput(modelId, 'video.generate') ||
      isExecutableForLegacyInput(modelId, 'video.image_to_video')
    );
  }
  return true;
}

export function readCindyMediaCatalogConfig(
  ports: CindyMediaCatalogPorts,
  kind: CindyCapabilityKind,
  action?: LegacyCindyMediaAction,
  selectedProviderId?: string,
): CindyMediaCatalogConfig {
  try {
    const imageRegistry = kind === 'image' ? ports.imageReadiness() : null;
    const access = ports.disableOverrides();
    const catalogProviders = ports.providers();
    const xdMediaModelIds = ports.xdGatewayModels()
      .filter((model) => model.mode === 'image_generation' || model.mode === 'video_generation')
      .map((model) => model.id);
    const orderedProviders =
      kind === 'embed'
        ? catalogProviders
        : [
            ...catalogProviders.filter((provider) => provider.id === 'xd'),
            ...catalogProviders.filter((provider) => provider.id !== 'xd'),
          ];
    const providers = selectedProviderId
      ? orderedProviders.filter((provider) => provider.id === selectedProviderId)
      : orderedProviders;
    const videoRegistry = kind === 'video' ? ports.videoAliases() : null;
    return deriveCindyMediaConfig(
      providers,
      kind,
      (providerId, modelId) =>
        isProviderDisabled(access, providerId) ||
        (providerId === 'xd' && kind !== 'embed'
          ? isModelDisabledWithUniqueLegacyBasename(access, providerId, modelId, xdMediaModelIds)
          : isModelDisabled(access, providerId, modelId)) ||
        (providerId === 'xd' &&
          !isXdMediaModelExecutableForCatalog(kind, modelId, action, ports.isExecutableForLegacyInput)) ||
        (kind === 'embed' && !ports.isKnownEmbeddingModel(modelId)) ||
        (kind === 'image' && providerId !== 'xd' && !imageRegistry?.isProviderReady(providerId, modelId)) ||
        (kind === 'video' && !(videoRegistry?.hasAlias(modelId, providerId) ?? false)),
      kind === 'image'
        ? (providerId) =>
            providerId === 'xd' ? ports.isXdGatewayProviderReady(providerId)
              : imageRegistry?.isProviderLegacyReady(providerId) ?? false
        : kind === 'video'
          ? (providerId) => ports.isVideoProviderReady(providerId)
          : (providerId) => ports.isXdGatewayProviderReady(providerId),
      kind === 'image'
        ? (providerId) => providerId === 'xd' || (imageRegistry?.isProviderEditReady(providerId) ?? false)
        : undefined,
      kind === 'image' || kind === 'video'
        ? (providerId, modelId, defaultEnabled) =>
            ports.isMediaModelVisible(providerId, modelId, defaultEnabled, kind)
        : undefined,
    );
  } catch (err) {
    ports.warn(`read catalog ${kind} config failed, treating capability as unavailable`, {
      error: err instanceof Error ? err.message : String(err),
    });
    return { models: [], defaults: null };
  }
}

export function humanizeImageChannelError(err: unknown): never {
  const raw = err instanceof Error ? err.message : String(err);
  if (/api key not found/i.test(raw)) {
    throw new Error('图像能力不可用:尚未获得模型额度,请先在「设置 → 账号」登录飞书后重试');
  }
  throw err instanceof Error ? err : new Error(raw);
}
