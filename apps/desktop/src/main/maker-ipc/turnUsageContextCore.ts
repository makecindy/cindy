import { isCustomRoutedProvider, type AgentKind } from '@cindy/model-providers';
import {
  isOfficialAnthropicProviderConnection,
  normalizeModelIdForPricing,
  resolveOfficialAnthropicModelsForAgent,
  type BillingRoute,
} from '../usage/turnCostCalculator.js';
import { isSubscriptionDirectRoute, isExclusiveXaiModelId, XAI_MODEL_PREFIX } from '../../shared/subscriptionModels.js';
import { isUserProviderSession } from '../maker-host/provider-route.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { deviceSubscriptionKind, readKnownDeviceProvider } from '../maker-host/device-provider-facts.js';
import { getSessionProvider } from '../maker-host/session-provider-store.js';
import { getSessionFastMode } from '../maker-host/session-effort-store.js';
import { isOpenAiSubscriptionProviderId, loadDeviceProviders } from './turnUsagePorts.js';
import type { UsageBillingSource } from '@cindy/maker-shared/usage-cost-details';
import { isClaudeSubscriptionProviderId, isXaiSubscriptionProviderId } from '../maker-host/subscription-account-kind.js';

export function captureTurnUsageContext(
  sessionId: string,
  providerId = getSessionProvider(sessionId),
  agent?: 'codex' | 'claude-code' | 'pi',
  selectedModel?: string,
  agentDeviceId?: string | null,
) {
  const deviceProvider = agentDeviceId && providerId ? readKnownDeviceProvider(agentDeviceId, providerId) : undefined;
  const provider = agentDeviceId && providerId !== 'xd' ? deviceProvider
    : deviceProvider ?? (providerId ? getActiveCatalog().providers.find(item => item.id === providerId) : undefined);
  const deviceKind = agentDeviceId && providerId ? deviceSubscriptionKind(providerId, provider) : null;
  const deviceRouteUnknown = Boolean(agentDeviceId && providerId && providerId !== 'xd' && !provider && !deviceKind);
  const normalizedSelectedModel = selectedModel?.trim()
    ? normalizeModelIdForPricing(selectedModel)
    : undefined;
  const opaqueEntries: Array<[AgentKind, readonly string[]]> = [];
  for (const [entryAgent, models] of Object.entries(provider?.models ?? {})) {
    if (!Array.isArray(models)) continue;
    const ids = [...new Set(
      models
        .filter(model => model.opaqueModelId === true || model.discoveredSource?.kind === 'magpie')
        .map(model => normalizeModelIdForPricing(model.id)),
    )];
    if (ids.length > 0) opaqueEntries.push([entryAgent as AgentKind, ids]);
  }
  const opaqueModelIdsByAgent = opaqueEntries.length > 0
    ? Object.fromEntries(opaqueEntries) as Partial<Record<AgentKind, readonly string[]>>
    : undefined;
  const officialAnthropic = agent
    ? resolveOfficialAnthropicModelsForAgent(provider, providerId, agent)
    : {
        officialAnthropicApi: isOfficialAnthropicProviderConnection(providerId, provider),
      };
  return {
    providerId,
    ...(agent && provider?.routing?.[agent]?.usagePresetId ? { usagePresetId: provider.routing[agent]!.usagePresetId } : {}),
    providerName: provider?.name,
    accessKind: provider?.access?.kind ?? (deviceKind ? 'subscription' as const : undefined),
    ...(agentDeviceId && providerId && !deviceProvider ? { deviceProviderPending: true as const } : {}),
    ...(deviceRouteUnknown ? { deviceRouteUnknown: true as const } : {}),
    ...(normalizedSelectedModel && normalizedSelectedModel !== 'unknown'
      ? { selectedModel: normalizedSelectedModel }
      : {}),
    ...(opaqueModelIdsByAgent ? { opaqueModelIdsByAgent } : {}),
    ...(officialAnthropic.officialAnthropicApi || (provider && providerId !== 'anthropic')
      ? { officialAnthropicApi: officialAnthropic.officialAnthropicApi }
      : {}),
    ...(officialAnthropic.officialAnthropicModels
      ? { officialAnthropicModels: officialAnthropic.officialAnthropicModels }
      : {}),
    isUserProviderRoute: agentDeviceId ? isCustomRoutedProvider(provider) : isUserProviderSession(sessionId, providerId),
    subscriptionKind: agentDeviceId ? deviceKind : isOpenAiSubscriptionProviderId(providerId) ? 'codex' as const
      : isClaudeSubscriptionProviderId(providerId) ? 'claude' as const
        : isXaiSubscriptionProviderId(providerId) ? 'xai' as const : null,
    piFastMode: getSessionFastMode(sessionId),
  };
}
export type TurnUsageContext = ReturnType<typeof captureTurnUsageContext>;

const DEVICE_PROVIDER_WAIT_MS = 10_000;
const deviceProviderLoads = new WeakMap<TurnUsageContext, Promise<unknown>>();

function loadDeviceProvidersWithin(deviceId: string): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>(resolve => {
    timer = setTimeout(resolve, DEVICE_PROVIDER_WAIT_MS);
    timer.unref?.();
  });
  return Promise.race([loadDeviceProviders(deviceId).catch(() => undefined), expired])
    .finally(() => clearTimeout(timer));
}

type UsageSession = { id: string; model?: string; agentDeviceId?: string | null };

export function captureSessionTurnUsageContext(
  session: UsageSession,
  agent: 'codex' | 'claude-code' | 'pi',
): TurnUsageContext {
  const context = captureTurnUsageContext(session.id, undefined, agent, session.model, session.agentDeviceId);
  if (context.deviceProviderPending && session.agentDeviceId) {
    deviceProviderLoads.set(context, loadDeviceProvidersWithin(session.agentDeviceId));
  }
  return context;
}

export function settleSessionTurnUsageContext(
  session: UsageSession,
  agent: 'codex' | 'claude-code' | 'pi',
  captured: TurnUsageContext | undefined,
): TurnUsageContext {
  if (!captured) return captureTurnUsageContext(session.id, undefined, agent, session.model, session.agentDeviceId);
  if (!captured.deviceProviderPending) return captured;
  const settled = captureTurnUsageContext(
    session.id, captured.providerId, agent, captured.selectedModel, session.agentDeviceId,
  );
  return { ...settled, piFastMode: captured.piFastMode };
}

export function awaitSessionTurnUsageContext(
  session: UsageSession,
  agent: 'codex' | 'claude-code' | 'pi',
  captured: TurnUsageContext | undefined,
): TurnUsageContext | Promise<TurnUsageContext> {
  const settled = settleSessionTurnUsageContext(session, agent, captured);
  if (!settled.deviceProviderPending || !session.agentDeviceId) return settled;
  const load = (captured && deviceProviderLoads.get(captured)) ?? loadDeviceProvidersWithin(session.agentDeviceId);
  if (captured) deviceProviderLoads.set(captured, load);
  return load.then(() => settleSessionTurnUsageContext(session, agent, settled));
}

export function turnBillingSource(context: TurnUsageContext, route: string): UsageBillingSource {
  if (route === 'xd-gateway' && context.providerId !== 'xd') {
    return { providerId: 'xd', billingSource: 'cindy-ai' };
  }
  return {
    ...(context.providerId ? { providerId: context.providerId } : {}),
    ...(context.providerName ? { providerName: context.providerName } : {}),
    billingSource: route === 'subscription' ? 'subscription' : route === 'xd-gateway' ? 'cindy-ai'
      : route === 'provider-api' ? 'provider' : 'unknown',
  };
}

export function tokenAttribution(billing: UsageBillingSource, context: TurnUsageContext) {
  const family = context.subscriptionKind === 'claude' ? 'anthropic'
    : context.subscriptionKind === 'codex' ? 'openai' : context.subscriptionKind;
  const provider = billing.billingSource === 'subscription' && family && billing.providerId === context.providerId
    ? family : billing.billingSource === 'provider' && billing.providerId === context.providerId && context.usagePresetId
      ? `preset:${context.usagePresetId}` : billing.providerId;
  return { provider: provider ?? '', billingSource: billing.billingSource ?? 'unknown' };
}

export const sshTokenAttribution = { provider: 'unknown', billingSource: 'unknown' } as const;

export function piModelBilling(context: TurnUsageContext, model: string) {
  const direct = !context.isUserProviderRoute && isSubscriptionDirectRoute(model);
  const subscription = direct || context.subscriptionKind !== null || context.accessKind === 'subscription';
  const route: BillingRoute = subscription ? 'subscription' : context.deviceRouteUnknown ? 'unknown' : context.isUserProviderRoute ? 'provider-api' : 'xd-gateway';
  const billing = turnBillingSource(context, route);
  if (direct && (!context.providerId || context.providerId === 'xd')) {
    return { route, billing: { billingSource: 'subscription' as const, providerId: model.startsWith(XAI_MODEL_PREFIX) || isExclusiveXaiModelId(model) ? 'xai' : 'openai' } };
  }
  return { route, billing };
}
