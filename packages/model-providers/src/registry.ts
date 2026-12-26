import type { Catalog, Provider, CatalogModel, AgentKind, RoutingDescriptor } from './types.js';
import {
  isAgentSelectableModel,
  isModelSelectableForNewRoute,
} from './classification.js';
import type { ProviderLogoKind } from './providerBranding.js';
import { isCindyAutoModelId, isCindyDistributedProvider } from './provider-identity.js';
import {
  isModelDisabled,
  isProviderDisabled,
  isProviderHidden,
  type ModelDisableOverrides,
} from './disableOverrides.js';

export type ConnectionState = Record<string, boolean>;

export interface ProviderModelDiscoveryFailure {
  kind:
    | 'network'
    | 'timeout'
    | 'upstream'
    | 'regionBlocked'
    | 'unauthorized'
    | 'forbidden'
    | 'rejected'
    | 'empty';
  detail?: string;
  at: string;
}

export type ProviderModelDiscoveryFailureView = Omit<ProviderModelDiscoveryFailure, 'detail'>;

export type ModelDiscoveryFailureState = Partial<
  Record<string, ProviderModelDiscoveryFailure | null>
>;

export interface ProviderView extends Provider {
  subscriptionAccountKeys?: string[];
  subscriptionReadUnavailable?: true;
  subscriptionReadUnreachable?: true;
  subscriptionModelsConfirmedAt?: number;
  subscriptionDisplayModels?: Provider['models'];
  subscriptionFastPolicy?: { allowFast: boolean; groupAllowsFast: boolean };
  remoteInvocationEnabled?: boolean;
  remoteModelIds?: string[];
  removed?: boolean;
  subscriptionPoolAlias?: true;
  subscriptionPoolTarget?: string;
  subscriptionAccountPool?: 'openai' | 'anthropic';
  subscriptionAccount?: { source: 'local' | 'oauth' | 'unknown'; identity?: string; reconnectRequired?: boolean };
  openAiAccount?: { source: 'local' | 'oauth' | 'unknown'; identity?: string; reconnectRequired?: boolean; accountKey?: string };
  connected: boolean;
  availableMediaModelIds?: string[];
  geminiImageSettingsConnectionId?: string;
  logoKind?: ProviderLogoKind;
  customName?: true;
  modelDiscoveryFailure?: ProviderModelDiscoveryFailureView;
  suspended?: boolean;
  hidden?: boolean;
  disableOverrideCount?: number;
}

function stripDiscoveryFailureDetail(
  failure: ProviderModelDiscoveryFailure,
): ProviderModelDiscoveryFailureView {
  const { detail: _detail, ...view } = failure;
  return view;
}

export function buildRegistry(
  catalog: Catalog,
  connected: ConnectionState,
  discoveryFailures: ModelDiscoveryFailureState = {},
  access?: ModelDisableOverrides,
): ProviderView[] {
  const disabledKeys = access?.disabledModels ? Object.keys(access.disabledModels) : [];
  return catalog.providers.map((p) => {
    const failure = discoveryFailures[p.id];
    const failureView = failure ? stripDiscoveryFailureDetail(failure) : null;
    const suspended = isProviderDisabled(access, p.id);
    const disableOverrideCount =
      (suspended ? 1 : 0) + disabledKeys.filter((k) => k.startsWith(`${p.id}:`)).length;
    let models = p.models;
    let mediaOverrides: Pick<Provider, 'imageModels' | 'videoModels' | 'audioModels' | 'embeddingModels' | 'evaluationModels'> = {};
    if (disabledKeys.length > 0 && disabledKeys.some((k) => k.startsWith(`${p.id}:`))) {
      const mapped: Provider['models'] = {};
      for (const agent of Object.keys(p.models) as AgentKind[]) {
        mapped[agent] = (p.models[agent] ?? []).map((m) =>
          isModelDisabled(access, p.id, m.id) ? { ...m, disabled: true } : m,
        );
      }
      models = mapped;
      const mapMedia = (list: NonNullable<Provider['imageModels']>) =>
        list.map((m) => (isModelDisabled(access, p.id, m.id) ? { ...m, disabled: true } : m));
      mediaOverrides = {
        ...(p.imageModels ? { imageModels: mapMedia(p.imageModels) } : {}),
        ...(p.videoModels ? { videoModels: mapMedia(p.videoModels) } : {}),
        ...(p.audioModels ? { audioModels: mapMedia(p.audioModels) } : {}),
        ...(p.evaluationModels ? { evaluationModels: mapMedia(p.evaluationModels) } : {}),
        ...(p.embeddingModels ? { embeddingModels: mapMedia(p.embeddingModels) } : {}),
      };
    }
    return {
      ...p,
      models,
      ...(p.byokPluginModels ? { byokPluginModels: p.byokPluginModels.map(model =>
        isModelDisabled(access, p.id, model.id) ? { ...model, disabled: true } : model) } : {}),
      ...(p.byokMediaModels ? { byokMediaModels: p.byokMediaModels.map(model =>
        isModelDisabled(access, p.id, model.id) ? { ...model, disabled: true } : model) } : {}),
      ...mediaOverrides,
      connected: connected[p.id] ?? false,
      ...(suspended ? { suspended: true } : {}),
      ...(isProviderHidden(access, p.id) ? { hidden: true } : {}),
      ...(disableOverrideCount > 0 ? { disableOverrideCount } : {}),
      ...(failureView ? { modelDiscoveryFailure: failureView } : {}),
    };
  });
}

function hasEnabledAgentRuntime(provider: Provider, agent: AgentKind): boolean {
  const routing = provider.routing?.[agent];
  return provider.agents.includes(agent) && routing !== undefined && routing.disabled !== true;
}

export function providersForAgent(views: ProviderView[], agent: AgentKind): ProviderView[] {
  return views.filter((p) => hasEnabledAgentRuntime(p, agent));
}

export function connectedProvidersForAgent(
  views: ProviderView[],
  agent: AgentKind,
  opts: { includeSuspended?: boolean } = {},
): ProviderView[] {
  return views.filter(
    (p) =>
      p.connected &&
      (opts.includeSuspended === true || !p.suspended) &&
      hasEnabledAgentRuntime(p, agent),
  );
}

const selectionIndex = Symbol('selectionIndex');
type SelectionIndex = Map<AgentKind, Map<string, CatalogModel>>;

export function providerForSelectionPass(provider: ProviderView): ProviderView {
  const index: SelectionIndex = new Map();
  const indexed = { ...provider, [selectionIndex]: index };
  return indexed;
}

export function providerOffersModel(provider: Provider, modelId: string, agent: AgentKind): boolean {
  return getModel(provider, modelId, agent) !== undefined;
}

export function getModel(
  provider: Provider,
  modelId: string,
  agent: AgentKind,
): CatalogModel | undefined {
  const indexed: Provider & { [selectionIndex]?: SelectionIndex } = provider;
  const index = indexed[selectionIndex];
  if (!index) return (provider.models[agent] ?? []).find((m) => m.id === modelId);
  let models = index.get(agent);
  if (!models) {
    models = new Map<string, CatalogModel>();
    for (const model of provider.models[agent] ?? []) {
      const id = model.id;
      if (!models.has(id)) models.set(id, model);
    }
    index.set(agent, models);
  }
  return models.get(modelId);
}

export function sourcesForModel(
  views: ProviderView[],
  modelId: string,
  agent: AgentKind,
  opts: { onlyConnected?: boolean; includeDisabled?: boolean } = {},
): ProviderView[] {
  const onlyConnected = opts.onlyConnected ?? true;
  const includeDisabled = opts.includeDisabled === true;
  return views.filter(
    (p) =>
      (includeDisabled || !p.suspended) &&
      (!onlyConnected || p.connected) &&
      hasEnabledAgentRuntime(p, agent) &&
      providerOffersModel(p, modelId, agent) &&
      (includeDisabled || getModel(p, modelId, agent)?.disabled !== true),
  );
}

export function chatEligibleSourcesForModel(
  views: ProviderView[],
  modelId: string,
  agent: AgentKind,
  opts: { onlyConnected?: boolean; includeDisabled?: boolean } = {},
): ProviderView[] {
  return sourcesForModel(views, modelId, agent, opts).filter((provider) => {
    const model = getModel(provider, modelId, agent);
    return (
      model !== undefined &&
      isAgentSelectableModel(model, { userProvider: provider.source === 'user' })
    );
  });
}

export function nativeDefaultSourceId(rail: readonly Pick<ProviderView, 'id'>[], agent: AgentKind | null): string | null {
  if (rail.length === 0) return null;
  const has = (id: string) => rail.some((p) => p.id === id);
  if (agent === 'codex') return has('openai') ? 'openai' : has('xd') ? 'xd' : rail[0].id;
  return has('xd') ? 'xd' : rail[0].id;
}

export function effectiveSourceIdForModel(
  views: ProviderView[],
  providerId: string | null | undefined,
  modelId: string,
  agent: AgentKind,
): string | null {
  const sources = chatEligibleSourcesForModel(views, modelId, agent).filter((provider) => {
    const model = getModel(provider, modelId, agent);
    return (
      model !== undefined &&
      isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' })
    );
  });
  if (providerId) {
    return sources.some((provider) => provider.id === providerId)
      ? providerId
      : relocatedAutoSourceId(views, providerId, modelId, agent, sources);
  }
  return nativeDefaultSourceId(sources, agent);
}

export function fallbackSourceIdForCreditsCheck(
  providers: readonly ProviderView[] | undefined,
  draft: { providerId?: string | null; model: string; agentKind: AgentKind },
): string | null {
  if (draft.providerId) return draft.providerId;
  if (providers?.length) return effectiveSourceIdForModel([...providers], null, draft.model, draft.agentKind);
  // 目录尚未就绪时，Codex 仍可通过原生默认来源使用订阅。
  return draft.agentKind === 'codex' ? 'openai' : null;
}

function relocatedAutoSourceId(
  views: readonly ProviderView[],
  providerId: string,
  modelId: string,
  agent: AgentKind,
  sources: ProviderView[],
): string | null {
  if (!isCindyAutoModelId(modelId)) return null;
  const remembered = views.find((provider) => provider.id === providerId);
  if (!remembered || !isCindyDistributedProvider(remembered)) return null;
  if (providerOffersModel(remembered, modelId, agent)) return null;
  return nativeDefaultSourceId(sources.filter(isCindyDistributedProvider), agent);
}

export function movedCindyAutoSourceId(
  views: readonly ProviderView[],
  route: { agent: AgentKind; model: string; providerId: string | null },
): string | null {
  if (!isCindyAutoModelId(route.model)) return null;
  const remembered = route.providerId ?? (route.agent === 'pi' ? 'xd' : null);
  if (!remembered) return null;
  const effective = effectiveSourceIdForModel([...views], remembered, route.model, route.agent);
  return effective && effective !== remembered ? effective : null;
}

export function actualSourceIdForModel(
  views: ProviderView[],
  providerId: string | null | undefined,
  modelId: string,
  agent: AgentKind,
): string | null {
  const sources = chatEligibleSourcesForModel(views, modelId, agent, { includeDisabled: true });
  if (providerId) return sources.some((provider) => provider.id === providerId) ? providerId : null;
  return nativeDefaultSourceId(sources, agent);
}

export function modelSupportsFastMode(
  provider: ProviderView | Provider | undefined,
  modelId: string,
  agent: AgentKind,
): boolean {
  if (!provider) return false;
  return !!getModel(provider, modelId, agent)?.supportsFastMode;
}

export function sessionModelSupportsFastMode(
  views: ProviderView[],
  providerId: string | null | undefined,
  modelId: string,
  agent: AgentKind,
): boolean {
  const sourceId = effectiveSourceIdForModel(views, providerId, modelId, agent);
  const effective = sourceId ? views.find((provider) => provider.id === sourceId) : undefined;
  return modelSupportsFastMode(effective, modelId, agent);
}

export interface ResolvedRoute {
  provider: ProviderView;
  model: CatalogModel;
  routing: RoutingDescriptor;
}

export function resolveRoute(
  views: ProviderView[],
  providerId: string,
  modelId: string,
  agent: AgentKind,
): ResolvedRoute | null {
  const provider = views.find((p) => p.id === providerId);
  if (!provider) return null;
  if (!provider.agents.includes(agent)) return null;
  const model = getModel(provider, modelId, agent);
  if (!model) return null;
  const routing = provider.routing[agent];
  if (!routing || routing.disabled) return null;
  return { provider, model, routing };
}
