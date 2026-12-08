import {
  isModelDisabled,
  isProviderDisabled,
  modelSupportsFastMode,
  sourcesForModel,
  type AgentKind,
  type ModelDisableOverrides,
  type ProviderView,
} from '@cindy/model-providers';
import { getActiveCatalog, isXdGatewayPaymentRequiredRoute } from './active-catalog.js';
import { readModelDisableOverrides } from './model-disable-store.js';
import { isRegistryTombstoneForConsumer, MODEL_PLANE_POLICIES } from './model-plane/modelPlanePolicy.js';
import {
  checkModelRoute,
  materializeExclusiveProviderRoute,
  resolveLenientRoute,
  shouldApplyExclusiveProviderReroute,
  type ModelRouteGuardOptions,
  type ModelRouteVerdict,
} from './model-route-guard.js';

export function shouldApplyExclusiveProviderRerouteLive(
  providerId: string | null | undefined,
): boolean {
  return shouldApplyExclusiveProviderReroute(providerId, getActiveCatalog().providers);
}

export function tombstoneGuardOptions(
  catalog: ReturnType<typeof getActiveCatalog>,
): ModelRouteGuardOptions {
  return {
    isPaymentRequiredTombstone: (providerId, modelId, agent) =>
      (providerId === null || providerId === 'xd') &&
      isXdGatewayPaymentRequiredRoute(modelId, agent),
    isRetiredTombstone: (providerId, modelId, agent) => {
      const providerIds = providerId ? [providerId] : MODEL_PLANE_POLICIES.keys();
      return [...providerIds].some((id) =>
        isRegistryTombstoneForConsumer(catalog.modelRegistry, id, modelId, agent),
      );
    },
  };
}

export function staticNativeDefaults(agent: AgentKind): readonly string[] {
  return agent === 'codex' ? ['openai', 'xd'] : ['xd'];
}

export function overrideOnlyVerdict(
  agent: AgentKind,
  model: string,
  providerId: string | null,
): ModelRouteVerdict {
  let overrides: ModelDisableOverrides;
  try {
    overrides = readModelDisableOverrides();
  } catch {
    return { kind: 'pass' };
  }
  if (providerId) {
    return isProviderDisabled(overrides, providerId) ||
      isModelDisabled(overrides, providerId, model)
      ? { kind: 'reject', reason: 'explicit-source-disabled' }
      : { kind: 'pass' };
  }
  const modelMentioned = Object.keys(overrides.disabledModels ?? {}).some((key) =>
    key.endsWith(`:${model}`),
  );
  const defaultSuspended = staticNativeDefaults(agent).some((id) =>
    isProviderDisabled(overrides, id),
  );
  return modelMentioned || defaultSuspended
    ? { kind: 'reject', reason: 'model-disabled' }
    : { kind: 'pass' };
}

export async function verdictForModelRouteWithProviders(
  listRouteGuardProviders: (catalog: ReturnType<typeof getActiveCatalog>) => Promise<ProviderView[]>,
  agent: AgentKind,
  model: string,
  providerId: string | null,
): Promise<ModelRouteVerdict> {
  const catalog = getActiveCatalog();
  const guardOptions = tombstoneGuardOptions(catalog);
  let views: ProviderView[];
  try {
    views = await listRouteGuardProviders(catalog);
  } catch {
    const tombstoneVerdict = checkModelRoute([], agent, model, providerId, guardOptions);
    if (tombstoneVerdict.kind === 'reject') return tombstoneVerdict;
    return overrideOnlyVerdict(agent, model, providerId);
  }
  return checkModelRoute(views, agent, model, providerId, guardOptions);
}

export async function pinExclusiveSessionProviderWithProviders(
  listRouteGuardProviders: () => Promise<ProviderView[]>,
  agent: AgentKind,
  model: string,
  providerId: string | null,
): Promise<string | undefined> {
  let views: ProviderView[];
  try {
    views = await listRouteGuardProviders();
  } catch {
    return undefined;
  }
  const exclusive = materializeExclusiveProviderRoute(views, agent, model, providerId);
  return exclusive.kind === 'pin' ? exclusive.providerId : undefined;
}

export async function resolveLenientSessionRouteWithProviders(
  listRouteGuardProviders: (catalog: ReturnType<typeof getActiveCatalog>) => Promise<ProviderView[]>,
  agent: AgentKind,
  model: string | undefined,
  providerId: string | null,
  opts: { fallbackModel?: string; desiredEffort?: string; desiredFastMode?: boolean | 'ultrafast' } = {},
): Promise<{
  model?: string;
  providerId: string | null;
  degraded: boolean;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
}> {
  const catalog = getActiveCatalog();
  const guardOptions = tombstoneGuardOptions(catalog);
  let views: ProviderView[];
  try {
    views = await listRouteGuardProviders(catalog);
  } catch {
    if (!model) return { model, providerId, degraded: false };
    const exclusive = materializeExclusiveProviderRoute([], agent, model, providerId);
    if (exclusive.kind === 'reject') {
      return { model: undefined, providerId: null, degraded: true };
    }
    if (exclusive.kind === 'pin') {
      return { model, providerId: exclusive.providerId, degraded: false };
    }
    if (checkModelRoute([], agent, model, providerId, guardOptions).kind === 'reject') {
      return { model: undefined, providerId: null, degraded: true };
    }
    if (overrideOnlyVerdict(agent, model, providerId).kind === 'pass') {
      return { model, providerId, degraded: false };
    }
    if (providerId && overrideOnlyVerdict(agent, model, null).kind === 'pass') {
      return { model, providerId: null, degraded: true };
    }
    return { model: undefined, providerId: null, degraded: true };
  }
  const route: {
    model?: string;
    providerId: string | null;
    degraded: boolean;
    effort?: string;
    fastMode?: boolean | 'ultrafast';
  } = resolveLenientRoute(views, agent, model, providerId, { ...opts, ...guardOptions });
  if (opts.desiredFastMode && route.model) {
    const routeChanged = route.model !== model || route.providerId !== providerId;
    if (routeChanged) {
      const provider = route.providerId
        ? views.find((p) => p.id === route.providerId)
        : sourcesForModel([...views], route.model, agent)[0];
      route.fastMode = provider && modelSupportsFastMode(provider, route.model, agent)
        && (opts.desiredFastMode !== 'ultrafast' || (agent === 'codex' && provider.models.codex?.some(m => m.id === route.model && m.supportsUltrafastMode)))
        ? opts.desiredFastMode : false;
    }
  }
  return route;
}
