import type { AgentKind, NativeSubscriptionAuth, ProviderView } from '@cindy/model-providers';
import { effectiveSourceIdForModel, NATIVE_SUBSCRIPTION_DEFAULT_PROVIDER_IDS } from '@cindy/model-providers';
import type { AccountUsageLimit } from '../../shared/accountUsageLimit.js';
import { readTurnUsageResetAt } from '../goal-host/usageLimit.js';
import type { InterruptedTurnErrorSignals } from './interruptedTurnAutoResume.js';

export interface SessionUsageRoute {
  agentKind: AgentKind;
  providerId: string | null;
  modelId: string | null;
  agentDeviceId: string | null;
  remoteHostId: string | null;
  sdkSessionId: string | null;
}

export interface SessionUsageResetDeps {
  now(): number;
  scopeKey(): string;
  localFamilyOf(agent: AgentKind, providerId: string | null): NativeSubscriptionAuth | null;
  readRemoteProviders(deviceId: string): Promise<ProviderView[]>;
  readLocalPlanLimit?(agent: AgentKind, providerId: string, modelId: string | null): Promise<AccountUsageLimit | null | undefined>;
  readLocalLimit(route: SessionUsageRoute, family: NativeSubscriptionAuth): Promise<AccountUsageLimit | null | undefined>;
  readRemoteLimit(route: SessionUsageRoute & { providerId: string; agentDeviceId: string }, family: NativeSubscriptionAuth): Promise<AccountUsageLimit | null>;
  readPoolReset?(route: SessionUsageRoute & { providerId: string | null }, family: NativeSubscriptionAuth): Promise<number | null>;
  unavailable(error: unknown): void;
}

function defaultSubscriptionFamily(providerId: string | null): NativeSubscriptionAuth | null {
  return (Object.entries(NATIVE_SUBSCRIPTION_DEFAULT_PROVIDER_IDS)
    .find(([, id]) => id === providerId)?.[0] as NativeSubscriptionAuth | undefined) ?? null;
}

export async function resolveSessionUsageReset(
  route: SessionUsageRoute,
  signals: InterruptedTurnErrorSignals,
  deps: SessionUsageResetDeps,
): Promise<number | null> {
  if (signals.providerGroupUsageLimit) return signals.providerGroupUsageLimit.resetAtMs;
  const scope = deps.scopeKey();
  let { providerId } = route;
  let family: NativeSubscriptionAuth | null;
  if (route.agentDeviceId && !route.remoteHostId) {
    family = defaultSubscriptionFamily(providerId);
    if (!family) {
      try {
        const views = await deps.readRemoteProviders(route.agentDeviceId);
        if (scope !== deps.scopeKey()) return null;
        providerId ??= route.modelId
          ? effectiveSourceIdForModel(views, null, route.modelId, route.agentKind) : null;
        const provider = views.find(view => view.id === providerId);
        const subscription = provider?.auth.method === 'oauth'
          && (!provider.access || provider.access.kind === 'subscription');
        family = subscription
          ? provider.auth.native
            ?? (provider.subscriptionPool === 'anthropic' ? 'claude'
              : provider.subscriptionPool === 'openai' ? 'codex' : null)
            ?? defaultSubscriptionFamily(provider.id)
          : null;
      } catch (error) {
        deps.unavailable(error);
        return null;
      }
    }
  } else {
    if (providerId && !route.remoteHostId && deps.readLocalPlanLimit) {
      try {
        const plan = await deps.readLocalPlanLimit(route.agentKind, providerId, route.modelId);
        if (scope !== deps.scopeKey()) return null;
        if (plan !== undefined) return plan?.limited ? plan.resetAtMs : null;
      } catch (error) {
        deps.unavailable(error);
        return null;
      }
    }
    family = deps.localFamilyOf(route.agentKind, providerId);
  }
  if (!family || scope !== deps.scopeKey()) return null;
  const fromError = readTurnUsageResetAt(signals, deps.now(), {
    localTimeZoneTrusted: !route.remoteHostId && !route.agentDeviceId,
  });
  let boundReset: number | null;
  if (fromError !== null && signals.usageResetAt !== undefined) {
    boundReset = fromError;
  } else {
    boundReset = fromError;
    try {
      const limit = route.remoteHostId ? null : route.agentDeviceId
        ? providerId ? await deps.readRemoteLimit({ ...route, providerId, agentDeviceId: route.agentDeviceId }, family) : null
        : await deps.readLocalLimit({ ...route, providerId }, family);
      if (scope !== deps.scopeKey()) return null;
      if (limit?.limited && limit.resetAtMs !== null) boundReset = limit.resetAtMs;
    } catch (error) {
      deps.unavailable(error);
    }
  }
  if (scope !== deps.scopeKey()) return null;
  if (deps.readPoolReset && !route.remoteHostId) {
    try {
      const poolReset = await deps.readPoolReset({ ...route, providerId }, family);
      if (scope !== deps.scopeKey()) return null;
      if (typeof poolReset === 'number' && Number.isFinite(poolReset) && poolReset > deps.now()) {
        return boundReset === null ? poolReset : Math.min(boundReset, poolReset);
      }
    } catch (error) {
      deps.unavailable(error);
    }
  }
  return scope === deps.scopeKey() ? boundReset : null;
}
