import type { AgentKind } from '@cindy/maker-core';
import {
  connectedProvidersForAgent,
  effectiveSourceIdForModel,
  findModelRegistryRoute,
  isModelSelectableForNewRoute,
  isModelVisible,
  isLocalOnlyProviderForAgent,
  type Catalog,
  type CatalogModel,
  type ProviderView,
} from '@cindy/model-providers';

import type { ProviderService } from '../maker-host/provider-service.js';
import {
  providerRouteRequiresExplicitSelection,
  type OrcaWorkerProviderRoutingContext,
  type OrcaWorkerProviderSnapshot,
} from './orcaWorkerCreationService.js';

type VisibilityOverride = (agent: AgentKind, providerId: string, modelId: string) => boolean | undefined;

export function visibleDiscoveryProviders(views: ProviderView[], override: VisibilityOverride): ProviderView[] {
  return views.filter(provider => provider.hidden !== true).map(provider => ({
    ...provider,
    models: Object.fromEntries(provider.agents.map(agent => [
      agent,
      (provider.models[agent] ?? []).filter(model =>
        isModelVisible(override(agent, provider.id, model.id), model.defaultEnabled)),
    ])),
  }));
}

export function sshCodexWorkerRoutingContext(views: ProviderView[]): OrcaWorkerProviderRoutingContext {
  const models = views[0]?.models.codex ?? [];
  return {
    remoteCodexModels: models,
    availability: {
      'claude-code': [], pi: [],
      codex: models.length ? [{
        id: 'openai', name: views[0]!.name, models: models.map((model) => model.id),
        fastModels: models.filter((model) => model.supportsFastMode).map((model) => model.id),
        ultrafastModels: models.filter((model) => model.supportsUltrafastMode).map((model) => model.id),
        effortMetaByModel: Object.fromEntries(models.map((model) =>
          [model.id, {
            efforts: model.efforts,
            defaultEffort: model.defaultEffort,
            ...(model.effortsUnknown === true ? { effortsUnknown: true } : {}),
          }])),
      }] : [],
    },
    resolveDefaultProviderIdForModel: (agent, model) =>
      agent === 'codex' && models.some((candidate) => candidate.id === model) ? 'openai' : null,
  };
}

export function deviceWorkerRoutingContext(views: ProviderView[], agent: AgentKind): OrcaWorkerProviderRoutingContext {
  const availabilityFor = (kind: AgentKind) =>
    connectedProvidersForAgent(views, kind).map((provider) => {
      const models = routableModels(provider, kind);
      return {
        id: provider.id,
        name: provider.name,
        models: models.map((model) => model.id),
        fastModels: models.filter((model) => model.supportsFastMode).map((model) => model.id),
        ultrafastModels: models.filter((model) => kind === 'codex' && model.supportsUltrafastMode).map((model) => model.id),
        effortMetaByModel: Object.fromEntries(
          models.map((model) => [model.id, { efforts: model.efforts, defaultEffort: model.defaultEffort }]),
        ),
      };
    });
  const availability = {
    'claude-code': availabilityFor('claude-code'),
    codex: availabilityFor('codex'),
    pi: availabilityFor('pi'),
  };
  const models = deviceRoutableModels(views, agent);
  return {
    remoteCodexModels: models,
    availability,
    remoteWorkerDefaults: (lead, kind) => {
      const sameAgent = lead.agentKind === kind;
      const leadModelOffered = sameAgent && models.some((model) => model.id === lead.model);
      return {
        model: leadModelOffered ? lead.model : undefined,
        providerId: leadModelOffered ? lead.providerId : null,
      };
    },
    resolveDefaultProviderIdForModel: (kind, model) => effectiveSourceIdForModel(views, null, model, kind),
  };
}

function routableModels(provider: ProviderView, kind: AgentKind): CatalogModel[] {
  return (provider.models[kind] ?? []).filter((model) =>
    isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' }),
  );
}

function modelDetails(model: CatalogModel): NonNullable<OrcaWorkerProviderSnapshot['modelDetailsByModel']>[string] {
  const { description, contextWindow, efforts, defaultEffort, effortsUnknown, supportsFastMode,
    supportsUltrafastMode, supportsToolCalls, cost, currency, costDiscount, displayPricing, membershipSource } = model;
  return { description, contextWindow, efforts, defaultEffort, effortsUnknown, supportsFastMode,
    supportsUltrafastMode, supportsToolCalls, cost, currency, costDiscount, displayPricing, membershipSource };
}

function deviceRoutableModels(views: ProviderView[], agent: AgentKind): CatalogModel[] {
  const seen = new Set<string>();
  return connectedProvidersForAgent(views, agent)
    .flatMap((provider) => routableModels(provider, agent))
    .filter((model) => (seen.has(model.id) ? false : (seen.add(model.id), true)));
}

export function deviceAvailableModels(views: ProviderView[], agent: AgentKind): Array<{
  id: string;
  label: string;
  providers: Array<{ id: string; name: string; access?: OrcaWorkerProviderSnapshot['access']; modelDetails?: ReturnType<typeof modelDetails> }>;
  defaultProviderId: string | null;
}> {
  const visibleViews = views.filter(provider => provider.hidden !== true);
  const providers = connectedProvidersForAgent(visibleViews, agent);
  return deviceRoutableModels(visibleViews, agent).map((model) => ({
    id: model.id,
    label: model.name || model.id,
    providers: providers
      .filter((provider) => routableModels(provider, agent).some((entry) => entry.id === model.id))
      .map((provider) => ({ id: provider.id, name: provider.name,
        access: provider.access,
        modelDetails: modelDetails(routableModels(provider, agent).find((entry) => entry.id === model.id)!),
      })),
    defaultProviderId: effectiveSourceIdForModel(visibleViews, null, model.id, agent),
  }));
}

export function deviceAvailableModelCatalog(
  views: ProviderView[],
  available: readonly AgentKind[],
  agent?: AgentKind,
) {
  return Object.fromEntries((agent ? [agent] : available).map(kind => [
    kind === 'claude-code' ? 'claude_code' : kind,
    available.includes(kind) ? deviceAvailableModels(views, kind) : [],
  ]));
}

export function localAvailableModels(
  availableModels: ReadonlyArray<{ id: string; displayName: string }>,
  providers: ReadonlyArray<OrcaWorkerProviderSnapshot>,
  resolveDefaultProviderIdForModel: (agent: AgentKind, model: string) => string | null,
  agent: AgentKind,
): Array<{
  id: string;
  label: string;
  providers: Array<{ id: string; name: string; access?: OrcaWorkerProviderSnapshot['access']; modelDetails?: ReturnType<typeof modelDetails> }>;
  defaultProviderId: string | null;
}> {
  return availableModels.flatMap((m) => {
    const modelProviders = providers
      .filter((provider) => provider.models.includes(m.id))
      .map((provider) => ({ id: provider.id, name: provider.name,
        ...(provider.access ? { access: provider.access } : {}),
        ...(provider.modelDetailsByModel?.[m.id] ? { modelDetails: provider.modelDetailsByModel[m.id] } : {}),
      }));
    return modelProviders.length === 0 ? [] : [{
      id: m.id,
      label: m.displayName,
      providers: modelProviders,
      defaultProviderId: resolveDefaultProviderIdForModel(agent, m.id),
    }];
  });
}

export async function readOrcaWorkerProviderRoutingContext(deps: {
  providerService: ProviderService;
  getCatalog: () => Catalog;
  discoveryVisibility?: VisibilityOverride;
  prepareImplicitProviderViews?: (views: ProviderView[]) => Promise<ProviderView[]>;
}): Promise<OrcaWorkerProviderRoutingContext> {
  let postClaimCatalog: Catalog | undefined;
  const views = await deps.providerService.listProviders({
    allowSideEffects: true,
    waitForDiscovery: true,
    getCatalog: () => {
      postClaimCatalog = deps.getCatalog();
      return postClaimCatalog;
    },
  });
  const catalog = postClaimCatalog ?? deps.getCatalog();
  return buildLocalProviderRoutingContext(
    deps.discoveryVisibility ? visibleDiscoveryProviders(views, deps.discoveryVisibility) : views,
    catalog.modelRegistry,
    deps.prepareImplicitProviderViews,
  );
}

export async function readOrcaWorkerProviderRoutingContextSnapshot(deps: {
  providerService: ProviderService;
  getCatalog: () => Catalog;
  discoveryVisibility?: VisibilityOverride;
}): Promise<OrcaWorkerProviderRoutingContext> {
  let snapshotCatalog: Catalog | undefined;
  const views = await deps.providerService.listProviders({
    allowSideEffects: false,
    snapshotOnly: true,
    getCatalog: () => {
      snapshotCatalog = deps.getCatalog();
      return snapshotCatalog;
    },
  });
  const catalog = snapshotCatalog ?? deps.getCatalog();
  return buildLocalProviderRoutingContext(
    deps.discoveryVisibility ? visibleDiscoveryProviders(views, deps.discoveryVisibility) : views,
    catalog.modelRegistry,
  );
}

export function buildLocalProviderRoutingContext(
  views: ProviderView[], modelRegistry?: Catalog['modelRegistry'],
  prepareImplicitProviderViews?: (views: ProviderView[]) => Promise<ProviderView[]>,
): OrcaWorkerProviderRoutingContext {

  const routableModels = (provider: ProviderView, agent: AgentKind) =>
    (provider.models[agent] ?? []).filter((model) =>
      isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' }),
    );
  const availabilityFor = (agent: AgentKind) =>
    connectedProvidersForAgent(views, agent).map((provider) => {
      const models = routableModels(provider, agent);
      const registryIdentityByModel = Object.fromEntries(
        models.flatMap((model) => {
          const matched = findModelRegistryRoute(
            modelRegistry,
            provider.id,
            model.id,
            agent === 'pi' ? undefined : agent,
          );
          return matched ? [[model.id, matched.entry.id]] : [];
        }),
      );
      return {
        id: provider.id,
        name: provider.name,
        models: models.map((model) => model.id),
        registryIdentityByModel,
        access: provider.access,
        modelDetailsByModel: Object.fromEntries(models.map((model) => [model.id, modelDetails(model)])),
        fastModels: models.filter((model) => model.supportsFastMode).map((model) => model.id),
        ultrafastModels: models.filter((model) => agent === 'codex' && model.supportsUltrafastMode).map((model) => model.id),
        effortMetaByModel: Object.fromEntries(
          models.map((model) => [
            model.id,
            {
              efforts: model.efforts,
              defaultEffort: model.defaultEffort,
              ...(model.effortsUnknown === true ? { effortsUnknown: true } : {}),
            },
          ]),
        ),
        requiresExplicitRoute: providerRouteRequiresExplicitSelection(
          provider.routing[agent]?.authStrategy,
        ),
        localOnlyForSsh:
          isLocalOnlyProviderForAgent(provider, agent),
      };
    });

  return {
    availability: {
      'claude-code': availabilityFor('claude-code'),
      codex: availabilityFor('codex'),
      pi: availabilityFor('pi'),
    },
    ...(prepareImplicitProviderViews && {
      getVisibleProviderResolver: async (agent: AgentKind) => {
        const visible = await prepareImplicitProviderViews(views);
        return (model: string) => effectiveSourceIdForModel(visible, null, model, agent);
      },
    }),
    resolveDefaultProviderIdForModel: (agent, model) =>
      effectiveSourceIdForModel(views, null, model, agent),
  };
}
