import { PI_GOOGLE_AI_ULTRA_PROVIDER } from '../../shared/piGoogleAiUltra.js';
import { connectionArtworkFields, type ConnectionArtwork } from '@cindy/model-providers/branding';
import type { ProviderPickerModel } from '@cindy/device-link';
import { createLogger } from '../logger.js';
import { mediaErrorForLog } from '../cindy-media/mediaRequestLog.js';
import { subscriptionProviderContainerName } from '../../shared/subscriptionProviderName.js';

import {
  buildRegistry,
  type Catalog,
  type ConnectionState,
  type ModelDisableOverrides,
  type ModelDiscoveryFailureState,
  type ProviderModelDiscoveryFailure,
  type ProviderView,
  type Provider,
  isCustomRoutedProvider,
  isOpenAiSubscriptionProvider,
  isProviderDisabled,
  isCindyDistributedProvider,
  isCindyAutoModelId,
  providerCatalogId,
  type AgentKind,
} from '@cindy/model-providers';

const log = createLogger('provider-service');

interface SubscriptionConnectionOptions {
  includeBoundAccounts?: boolean;
}

export interface ConnectionReadOptions extends SubscriptionConnectionOptions {
  allowSideEffects: boolean;
  snapshotOnly?: boolean;
  backgroundQuota?: { resetProviders?: ReadonlySet<string> };
  waitForDiscovery?: boolean;
  pickerPoolsReady?: boolean;
}

export interface ProviderListOptions extends ConnectionReadOptions {
  discoverySourceId?: string;
  includeAccountPresentation?: boolean;
  includeSubscriptionDisplayModels?: boolean;
  picker?: {
    scope: 'available' | ProviderPickerModel;
    describe?: (providerOrder: string[], deferredProviderIds: string[]) => void;
  };
  includeMediaReadiness?: boolean;
  catalog?: Catalog;
  getCatalog?: () => Catalog;
}

export interface ProviderConnectionReaders {
  xd: (opts: ConnectionReadOptions) => boolean | Promise<boolean>;
  anthropic: (opts: ConnectionReadOptions) => boolean | Promise<boolean>;
  openai: (opts: ConnectionReadOptions) => boolean | Promise<boolean>;
  xai: (opts: ConnectionReadOptions) => boolean | Promise<boolean>;
}

export interface ProviderServiceDeps {
  getModelContextLimits?: () => Readonly<Record<string, number>>;
  projectProvider?: (provider: ProviderView) => ProviderView;
  getOrganizationProviderLogoKind?: (provider: ProviderView) => ProviderView['logoKind'];
  getProviderConnectionIcons?: () => Readonly<Record<string, ConnectionArtwork>>;
  getProviderPresentation?: (providerId: string) => { name?: string; removed?: boolean; logoKind?: ProviderView['logoKind'] };
  hasModelAliasOverride?: (providerId: string, agent: AgentKind, modelId: string) => boolean;
  getCatalog: () => Catalog;
  projectCatalog?: (catalog: Catalog, routingCatalog: boolean, include?: (provider: Provider) => boolean, includeLastConfirmed?: boolean) => Catalog;
  refreshPickerPools?: (providers: readonly Provider[], options: ConnectionReadOptions) => Promise<void>;
  connection: ProviderConnectionReaders;
  genericOAuthConnected?: (providerId: string, options?: ConnectionReadOptions) => boolean;
  codexAccountConnected?: (providerId: string, options?: SubscriptionConnectionOptions) => boolean;
  subscriptionPoolConnected?: (providerId: string, options?: SubscriptionConnectionOptions) => boolean;
  subscriptionAccountConnected?: (providerId: string) => boolean;
  subscriptionReadUnavailable?: (providerId: string) => boolean;
  subscriptionReadUnreachable?: (providerId: string) => boolean;
  subscriptionModelsConfirmedAt?: (providerId: string) => number | undefined;
  subscriptionAccountInfo?: (providerId: string) => Promise<ProviderView['subscriptionAccount']>;
  openAiAccountInfo?: (providerId: string) => Promise<ProviderView['openAiAccount']>;
  builtinApiKeyConnected?: (providerId: string) => boolean;
  customApiKeyConnected?: (provider: Provider) => boolean;
  getAvailableMediaModels?: () => readonly { providerId: string; id: string }[];
  modelDiscoveryFailure?: (
    providerId: string,
    connected: boolean,
  ) => ProviderModelDiscoveryFailure | null;
  getModelAccess?: () => ModelDisableOverrides;
}

export interface ProviderService {
  discoverProviders?: (opts?: Partial<ProviderListOptions>) => Promise<ProviderView[]>;
  listProviders(opts?: Partial<ProviderListOptions>): Promise<ProviderView[]>;
}

export async function readProvidersForSessionModelRecovery(
  service: ProviderService,
  getCatalog: () => Catalog,
  providerId: string,
  agent: AgentKind,
): Promise<ProviderView[]> {
  const providers = await service.listProviders({
    allowSideEffects: false,
    snapshotOnly: true,
    includeMediaReadiness: false,
    getCatalog,
  });
  const provider = providers.find(candidate => candidate.id === providerId);
  if (provider?.suspended === true || (provider?.models[agent]?.length && !provider.subscriptionReadUnavailable))
    return providers;
  const catalogProvider = provider?.auth
    ? provider
    : getCatalog()?.providers?.find(candidate => candidate.id === providerId);
  return (service.discoverProviders ?? service.listProviders).call(service, {
    allowSideEffects: false,
    includeAccountPresentation: false,
    includeMediaReadiness: false,
    waitForDiscovery: true,
    getCatalog,
    discoverySourceId: providerCatalogId(
      catalogProvider?.auth
        ? catalogProvider
        : {
            id: provider?.id ?? providerId,
            auth: provider?.subscriptionPool ? { method: 'oauth' } : { method: 'none' },
            ...(provider?.subscriptionPool ? { subscriptionPool: provider.subscriptionPool } : {}),
          },
    ),
  });
}

export function createProviderService(deps: ProviderServiceDeps): ProviderService {
  async function readProviders(opts?: Partial<ProviderListOptions>, discovery = false): Promise<ProviderView[]> {
    const routingCatalog = Boolean(opts?.getCatalog || opts?.catalog);
    const subscriptionOptions = routingCatalog ? { includeBoundAccounts: true } : undefined;
    const readOpts: ConnectionReadOptions = {
      allowSideEffects: opts?.allowSideEffects === true && opts?.snapshotOnly !== true,
      snapshotOnly: opts?.snapshotOnly === true,
      waitForDiscovery: opts?.snapshotOnly !== true && (discovery ||
        (opts?.allowSideEffects === true && opts?.waitForDiscovery === true)),
      ...subscriptionOptions,
      ...(opts?.backgroundQuota ? { backgroundQuota: opts.backgroundQuota } : {}),
    };
    const picker = opts?.picker;
    const access = picker ? deps.getModelAccess?.() : undefined;
    let pickerCatalog: Catalog | undefined;
    const autoSourceIdentities: ProviderView[] = [];
    if (picker) {
      const base = deps.getCatalog();
      const scope = picker.scope;
      const include = (p: Provider) => scope === 'available'
        ? !isProviderDisabled(access, p.id)
        : isProviderDisabled(access, p.id) && (scope.providerId === null || scope.providerId === p.id);
      const deferred = scope === 'available' ? base.providers.filter(p => !include(p)) : base.providers.filter(include);
      picker.describe?.(scope === 'available' ? base.providers.map(p => p.id) : [], deferred.map(p => p.id));
      if (scope === 'available') {
        for (const p of deferred) {
          if (isCindyDistributedProvider(p)) autoSourceIdentities.push({
            id: p.id, name: p.name, source: p.source, agents: p.agents, auth: { method: p.auth.method },
            routing: {}, connected: false, suspended: true,
            models: Object.fromEntries(p.agents.map(agent => [agent,
              p.models[agent]?.filter(m => isCindyAutoModelId(m.id)).map(m => ({
                id: m.id, name: m.name, efforts: m.efforts, defaultEffort: m.defaultEffort, contextWindow: m.contextWindow,
                defaultEnabled: m.defaultEnabled, availability: m.availability,
              })) ?? [],
            ])),
          });
        }
      }
      const implicitAgent = scope !== 'available' && scope.providerId === null ? scope.agent : undefined;
      const pools = base.providers.filter(p => include(p) && (!implicitAgent || p.agents.includes(implicitAgent))
        && (p.id === 'openai' || p.id === 'anthropic' || p.subscriptionPool !== undefined || p.auth.native === 'codex'));
      if (!readOpts.snapshotOnly) {
        const refresh = deps.refreshPickerPools?.(pools, readOpts);
        if (readOpts.allowSideEffects || readOpts.waitForDiscovery) await refresh;
        else void refresh?.catch(() => log.warn('Background picker pool refresh unavailable'));
      }
      readOpts.pickerPoolsReady = true;
      const projected = deps.projectCatalog?.(base, false, include) ?? base;
      let providers = projected.providers.filter(include);
      if (scope !== 'available') {
        providers = providers.flatMap(p => {
          const model = p.models[scope.agent]?.find(m => m.id === scope.modelId);
          return model ? [{ ...p, models: { [scope.agent]: [model] }, imageModels: undefined, videoModels: undefined,
            audioModels: undefined, evaluationModels: undefined, embeddingModels: undefined }] : [];
        });
      }
      pickerCatalog = { ...projected, providers };
    }
    const optionsFor = (sourceId: keyof ProviderConnectionReaders): ConnectionReadOptions =>
      opts?.discoverySourceId !== undefined && opts.discoverySourceId !== sourceId
        ? { ...readOpts, allowSideEffects: false, snapshotOnly: true, waitForDiscovery: false }
        : readOpts;
    const readConnection = (id: keyof ProviderConnectionReaders) =>
      !pickerCatalog || pickerCatalog.providers.some(p => p.id === id) ? deps.connection[id](optionsFor(id)) : false;
    const [xd, anthropic, openai, xai] = await Promise.all([
      readConnection('xd'), readConnection('anthropic'), readConnection('openai'), readConnection('xai'),
    ]);
    const sourceCatalog = pickerCatalog ?? opts?.getCatalog?.() ?? opts?.catalog ?? deps.getCatalog();
    const catalog = pickerCatalog ?? deps.projectCatalog?.(sourceCatalog, routingCatalog) ?? sourceCatalog;
    const connected: ConnectionState = { xd, anthropic, openai, xai };
    for (const p of catalog.providers) {
      if (p.auth.method === 'none') {
        connected[p.id] = p.agents.some((agent) => {
          const routing = p.routing[agent];
          return routing !== undefined && routing.disabled !== true;
        });
      }
      else if (p.subscriptionPool) {
        connected[p.id] = deps.subscriptionPoolConnected?.(p.id, subscriptionOptions) ?? false;
      }
      else if (p.auth.native === 'claude' || p.auth.native === 'xai') {
        connected[p.id] = deps.subscriptionAccountConnected?.(p.id) ?? false;
      } else if (p.auth.native === 'codex') {
        connected[p.id] = deps.codexAccountConnected?.(p.id, subscriptionOptions) ?? false;
      } else if ((p.id === PI_GOOGLE_AI_ULTRA_PROVIDER || (p.auth.method === 'oauth' && p.auth.oauth)) && !(p.id in connected)) {
        connected[p.id] = deps.genericOAuthConnected?.(p.id, readOpts) ?? false;
      } else if (isCustomRoutedProvider(p)) {
        connected[p.id] = deps.customApiKeyConnected?.(p) ?? false;
      }
      else if (p.auth.method === 'apiKey' && !(p.id in connected)) {
        connected[p.id] = deps.builtinApiKeyConnected?.(p.id) ?? false;
      }
    }
    const unavailableSubscriptions = new Set<string>();
    const confirmedTimes = new Map<string, number>();
    const includeDisplay = !routingCatalog && !picker && opts?.includeSubscriptionDisplayModels;
    for (const provider of catalog.providers) {
      const unavailable = deps.subscriptionReadUnavailable?.(provider.id);
      if (unavailable) unavailableSubscriptions.add(provider.id);
      if (unavailable || (includeDisplay && isOpenAiSubscriptionProvider(provider))) {
        const confirmedAt = deps.subscriptionModelsConfirmedAt?.(provider.id);
        if (confirmedAt !== undefined) confirmedTimes.set(provider.id, confirmedAt);
      }
    }
    const displayCatalog = includeDisplay && confirmedTimes.size
      ? deps.projectCatalog?.(sourceCatalog, false, provider => confirmedTimes.has(provider.id), true)
      : undefined;
    const discoveryFailures: ModelDiscoveryFailureState = {};
    if (deps.modelDiscoveryFailure) {
      for (const p of catalog.providers) {
        const failure = deps.modelDiscoveryFailure(p.id, connected[p.id] === true);
        if (failure) discoveryFailures[p.id] = failure;
      }
    }
    let media: readonly { providerId: string; id: string }[] | undefined;
    try {
      if (!picker && opts?.includeMediaReadiness !== false) media = deps.getAvailableMediaModels?.();
    } catch (error) {
      media = [];
      log.warn(
        'Media readiness unavailable; returning provider configuration without media readiness',
        { error: mediaErrorForLog(error) },
      );
    }
    const accountInfo = new Map<string, ProviderView['openAiAccount']>();
    if (!readOpts.snapshotOnly && opts?.includeAccountPresentation !== false && deps.openAiAccountInfo) {
      await Promise.all(catalog.providers.filter((p) => p.id === 'openai' || p.auth.native === 'codex').map(async (p) => {
        accountInfo.set(p.id, await deps.openAiAccountInfo!(p.id));
      }));
    }
    const subscriptionInfo = new Map<string, ProviderView['subscriptionAccount']>();
    if (!readOpts.snapshotOnly && opts?.includeAccountPresentation !== false && deps.subscriptionAccountInfo) await Promise.all(catalog.providers
      .filter(p => p.id === 'anthropic' || p.id === 'xai' || p.auth.native === 'claude' || p.auth.native === 'xai')
      .map(async p => subscriptionInfo.set(p.id, await deps.subscriptionAccountInfo!(p.id))));
    const contextLimits = deps.getModelContextLimits?.() ?? {};
    const modelAccess = picker ? access : deps.getModelAccess?.();
    const formatModels = (provider: ProviderView): ProviderView => {
      const withContext: ProviderView = {
        ...provider,
        models: Object.fromEntries(Object.entries(provider.models).map(([agent, models]) => [
          agent, models?.map((model) => {
            const { contextWindowOverride: _previous, ...base } = model;
            const limit = contextLimits[`${agent}:${provider.id}:${model.id}`];
            return typeof limit === 'number' && Number.isFinite(limit) && limit > 0
              ? { ...base, contextWindowOverride: limit } : base;
          }),
        ])),
      };
      provider = withContext;
      if (!deps.hasModelAliasOverride) return provider;
      const blocked = new Set(Object.entries(provider.models).flatMap(([agent, models]) =>
        (models ?? []).filter((m) => m.selectionAliasKey &&
          deps.hasModelAliasOverride!(provider.id, agent as AgentKind, m.id))
          .map((m) => m.selectionAliasKey!)));
      if (!blocked.size) return provider;
      return { ...provider, models: Object.fromEntries(Object.entries(provider.models).map(([agent, models]) =>
        [agent, models?.map((m) => {
          if (!m.selectionAliasKey || !blocked.has(m.selectionAliasKey)) return m;
          const { selectionAliasKey: _marker, ...original } = m;
          return original;
        })])) };
    };
    const displayModels = new Map(displayCatalog
      ? buildRegistry({
          ...displayCatalog,
          providers: displayCatalog.providers.filter(provider =>
            confirmedTimes.has(provider.id)),
        }, connected, {}, modelAccess).map(provider => [provider.id, formatModels(provider).models] as const)
      : []);
    const icons = deps.getProviderConnectionIcons?.() ?? {};
    return buildRegistry(catalog, connected, discoveryFailures, modelAccess).map(formatModels).map((provider) => {
      const presentation = deps.getProviderPresentation?.(provider.id);
      const builtinPresentation = provider.source === 'builtin' ? presentation : undefined;
      const hasCustomName = provider.source === 'builtin'
        ? Boolean(builtinPresentation?.name && provider.id !== 'xd')
        : provider.source === 'user' && Boolean(presentation?.name && presentation.name === provider.name);
      return {
      ...(subscriptionInfo.get(provider.id) ? { subscriptionAccount: subscriptionInfo.get(provider.id) } : {}),
      ...provider, ...(builtinPresentation ?? {}), ...(hasCustomName ? { customName: true as const } : {}), ...(accountInfo.get(provider.id) ? { openAiAccount: accountInfo.get(provider.id) } : {}),
      ...(provider.source === 'user' && Object.hasOwn(icons, provider.id) ? connectionArtworkFields(icons[provider.id]) : {}),
      ...(provider.source === 'organization' ? { logoKind: deps.getOrganizationProviderLogoKind?.(provider) } : {}),
      ...(provider.connected ? { removed: false } : {}),
      ...(confirmedTimes.has(provider.id) ? { subscriptionModelsConfirmedAt: confirmedTimes.get(provider.id) } : {}),
      ...(unavailableSubscriptions.has(provider.id)
        ? { subscriptionReadUnavailable: true as const,
          ...(deps.subscriptionReadUnreachable?.(provider.id) ? { subscriptionReadUnreachable: true as const } : {}) } : {}),
      ...(displayModels.has(provider.id) ? { subscriptionDisplayModels: displayModels.get(provider.id) } : {}),
    };
    }).map(
      (provider) =>
        media === undefined
          ? provider
          : {
              ...provider,
              availableMediaModelIds: provider.suspended
                ? []
                : [
                    ...new Set(
                      media
                        .filter((model) => model.providerId === provider.id)
                        .map((model) => model.id),
                    ),
                  ],
            },
    ).map((provider) => {
      const projected = deps.projectProvider?.(provider) ?? provider;
      if (
        !projected.customName
        && !projected.subscriptionPoolAlias
        && (projected.subscriptionAccountKeys?.length ?? 0) >= 2
        && (projected.subscriptionAccountPool || projected.subscriptionPool)
      ) {
        const cleaned = subscriptionProviderContainerName(projected);
        if (cleaned && cleaned !== projected.name) return { ...projected, name: cleaned };
      }
      return projected;
    }).concat(autoSourceIdentities);
  }

  return {
    listProviders: opts => readProviders(opts),
    discoverProviders: opts => readProviders(opts, true),
  };
}
