import type { AgentKind, CatalogModel } from './types.js';
import { isModelSelectableForNewRoute } from './classification.js';
import {
  connectedProvidersForAgent,
  nativeDefaultSourceId,
  type ProviderView,
} from './registry.js';
import { reconcileInvocationEffort } from './effortResolution.js';

export interface InvocationPreferences {
  agentKind?: string | null;
  model?: string | null;
  effort?: string | null;
  providerId?: string | null;
  permissionMode?: string | null;
  fastMode?: boolean | 'ultrafast' | null;
}

export interface ScenarioDefaults {
  agentKind: AgentKind;
  modelFor: (agent: AgentKind) => string;
  effortFor?: (agent: AgentKind, modelId: string) => string | null;
  effortOverrides?: Readonly<Partial<Record<string, string>>>;
  noEffortFallback: string | null | undefined;
  noEffortsBehavior?: 'fallback-only' | 'requested-first' | 'override-first';
  permissionMode: string;
  providerIdFor?: (agent: AgentKind, modelId: string) => string | null;
  fastMode?: boolean | 'ultrafast';
  explicitModelPolicy?: 'fallback' | 'reject';
}

export interface InvocationCatalogContext {
  providers: readonly ProviderView[] | null;
  getCapabilityModels?: (
    agent: AgentKind,
  ) => readonly { id: string; efforts: readonly string[]; defaultEffort: string | null }[];
  getPermissionModes?: (agent: AgentKind) => readonly string[];
  isVisible?: (providerId: string, model: CatalogModel) => boolean;
}

export interface ResolvedInvocation {
  agentKind: AgentKind;
  model: string;
  effort: string | null | undefined;
  providerId: string | null;
  permissionMode: string;
  fastMode: boolean | 'ultrafast';
  fallbacksApplied: readonly string[];
  rejected?: { field: 'model'; value: string; reason: 'explicit-model-unavailable' };
}

interface AvailableModel {
  id: string;
  efforts: readonly string[];
  defaultEffort: string | null;
}

function availableModelsFor(
  agent: AgentKind,
  ctx: InvocationCatalogContext,
): AvailableModel[] | null {
  if (ctx.providers !== null) {
    const seen = new Set<string>();
    const out: AvailableModel[] = [];
    for (const provider of connectedProvidersForAgent([...ctx.providers], agent)) {
      for (const m of provider.models[agent] ?? []) {
        if (seen.has(m.id)) continue;
        if (!isModelSelectableForNewRoute(m, { userProvider: provider.source === 'user' }))
          continue;
        if (ctx.isVisible && !ctx.isVisible(provider.id, m)) continue;
        seen.add(m.id);
        out.push({ id: m.id, efforts: m.efforts, defaultEffort: m.defaultEffort });
      }
    }
    return out;
  }
  const caps = ctx.getCapabilityModels?.(agent);
  return caps ? [...caps] : null;
}

function isKnownAgent(v: string | null | undefined): v is AgentKind {
  return v === 'claude-code' || v === 'codex' || v === 'pi';
}

export function resolveModelInvocation(
  prefs: InvocationPreferences,
  scenario: ScenarioDefaults,
  ctx: InvocationCatalogContext,
): ResolvedInvocation {
  const fallbacks: string[] = [];

  let agentKind: AgentKind;
  if (isKnownAgent(prefs.agentKind)) {
    agentKind = prefs.agentKind;
  } else {
    agentKind = scenario.agentKind;
    if (prefs.agentKind != null) fallbacks.push('agent:scenario-default');
  }

  let available = availableModelsFor(agentKind, ctx);
  let modelPref = prefs.model ?? null;
  let effortPref = prefs.effort ?? null;
  let providerPref = prefs.providerId ?? null;
  if (
    isKnownAgent(prefs.agentKind) &&
    agentKind !== scenario.agentKind &&
    available !== null &&
    available.length === 0
  ) {
    const scenarioAvailable = availableModelsFor(scenario.agentKind, ctx);
    if (scenarioAvailable !== null && scenarioAvailable.length > 0) {
      agentKind = scenario.agentKind;
      available = scenarioAvailable;
      fallbacks.push('agent:model-less-fallback');
      modelPref = null;
      effortPref = null;
      providerPref = null;
    }
  }

  const has = (id: string | null | undefined): id is string =>
    !!id && (available === null || available.some((m) => m.id === id));
  const scenarioModel = scenario.modelFor(agentKind);
  let model: string;
  let rejected: ResolvedInvocation['rejected'];
  if (has(modelPref)) {
    model = modelPref;
    if (available === null) fallbacks.push('model:explicit-unverified');
  } else {
    if (modelPref != null && scenario.explicitModelPolicy === 'reject') {
      rejected = { field: 'model', value: modelPref, reason: 'explicit-model-unavailable' };
      fallbacks.push('model:explicit-rejected');
    }
    if (has(scenarioModel)) {
      model = scenarioModel;
      if (modelPref != null) fallbacks.push('model:scenario-default');
      if (available === null) fallbacks.push('model:scenario-default-unverified');
    } else if (available !== null && available.length > 0) {
      let fromNative: string | null = null;
      if (ctx.providers !== null) {
        const rail = connectedProvidersForAgent([...ctx.providers], agentKind);
        const nativeId = nativeDefaultSourceId(rail, agentKind);
        const native = rail.find((p) => p.id === nativeId);
        const availableIds = new Set(available.map((m) => m.id));
        fromNative =
          native?.models[agentKind]?.find(
            (m) =>
              availableIds.has(m.id) &&
              isModelSelectableForNewRoute(m, { userProvider: native.source === 'user' }) &&
              (!ctx.isVisible || ctx.isVisible(native.id, m)),
          )?.id ?? null;
      }
      model = fromNative ?? available[0].id;
      fallbacks.push('model:first-available');
    } else {
      model = scenarioModel;
      fallbacks.push(
        available === null
          ? 'model:scenario-default-unverified'
          : 'model:no-available-models',
      );
    }
  }

  const descriptor = available?.find((m) => m.id === model);
  const scenarioEffort = scenario.effortFor?.(agentKind, model) ?? null;
  let requestedEffort: string | null | undefined;
  if (descriptor && descriptor.efforts.length > 0) {
    requestedEffort =
      [effortPref, scenarioEffort].find((c) => !!c && descriptor.efforts.includes(c)) ??
      effortPref;
  } else {
    requestedEffort = effortPref ?? scenarioEffort;
  }
  const effort = reconcileInvocationEffort({
    requested: requestedEffort,
    model: descriptor,
    overrides: scenario.effortOverrides,
    modelId: model,
    noEffortFallback: scenario.noEffortFallback,
    ...(scenario.noEffortsBehavior !== undefined
      ? { noEffortsBehavior: scenario.noEffortsBehavior }
      : {}),
  });
  if (effortPref != null && effort !== effortPref) fallbacks.push('effort:reconciled');

  const requestedProvider = providerPref ?? scenario.providerIdFor?.(agentKind, model) ?? null;
  let providerId: string | null = null;
  if (ctx.providers === null) {
    if (requestedProvider) {
      providerId = requestedProvider;
      fallbacks.push('provider:unverified-passthrough');
    }
  } else if (requestedProvider || ctx.isVisible) {
    const rail = connectedProvidersForAgent([...ctx.providers], agentKind);
    const chatModelOn = (p: (typeof rail)[number]): CatalogModel | undefined => {
      const cm = p.models[agentKind]?.find((m) => m.id === model);
      return cm !== undefined &&
        isModelSelectableForNewRoute(cm, { userProvider: p.source === 'user' })
        ? cm
        : undefined;
    };
    const visiblyOffers = (p: (typeof rail)[number]): boolean => {
      const cm = chatModelOn(p);
      if (cm === undefined) return false;
      if (!ctx.isVisible) return true;
      return ctx.isVisible(p.id, cm);
    };
    const named = requestedProvider ? rail.find((p) => p.id === requestedProvider) : undefined;
    if (requestedProvider && named !== undefined && visiblyOffers(named)) {
      providerId = requestedProvider;
    } else if (requestedProvider) {
      const alternatives = rail.filter(visiblyOffers);
      if (alternatives.length > 0) {
        providerId = nativeDefaultSourceId(alternatives, agentKind) ?? alternatives[0].id;
        fallbacks.push('provider:visible-fallback');
      } else {
        providerId = null;
        fallbacks.push('provider:default-route');
      }
    } else {
      const offering = rail.filter((p) => chatModelOn(p) !== undefined);
      const downstream = offering.find((p) => p.id === nativeDefaultSourceId(offering, agentKind));
      if (downstream !== undefined && !visiblyOffers(downstream)) {
        const alternatives = rail.filter(visiblyOffers);
        if (alternatives.length > 0) {
          providerId = nativeDefaultSourceId(alternatives, agentKind) ?? alternatives[0].id;
          fallbacks.push('provider:visible-fallback');
        }
      }
    }
  }

  const supportedModes = ctx.getPermissionModes?.(agentKind);
  let permissionMode: string;
  if (prefs.permissionMode != null) {
    if (!supportedModes || supportedModes.length === 0) {
      permissionMode = prefs.permissionMode;
      if (supportedModes) fallbacks.push('permission:modes-unavailable');
    } else if (supportedModes.includes(prefs.permissionMode)) {
      permissionMode = prefs.permissionMode;
    } else {
      permissionMode = supportedModes[0];
      fallbacks.push('permission:strictest-fallback');
    }
  } else {
    permissionMode = scenario.permissionMode;
    if (
      supportedModes !== undefined &&
      supportedModes.length > 0 &&
      !supportedModes.includes(permissionMode)
    ) {
      permissionMode = supportedModes[0];
      fallbacks.push('permission:scenario-strictest-fallback');
    }
  }

  const fastMode = prefs.fastMode ?? scenario.fastMode ?? false;

  return {
    agentKind,
    model,
    effort,
    providerId,
    permissionMode,
    fastMode,
    fallbacksApplied: fallbacks,
    ...(rejected !== undefined ? { rejected } : {}),
  };
}
