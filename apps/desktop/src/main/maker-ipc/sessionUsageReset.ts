import type { AgentKind, NativeSubscriptionAuth, ProviderView } from '@cindy/model-providers';
import { effectiveSourceIdForModel, NATIVE_SUBSCRIPTION_DEFAULT_PROVIDER_IDS } from '@cindy/model-providers';
import type { AccountUsageLimit } from '../../shared/accountUsageLimit.js';
import { readTurnUsageResetAt } from '../goal-host/usageLimit.js';
import { readSessionSubscriptionAccountBinding } from '../subscription-accounts/session.js';
import type { InterruptedTurnErrorSignals } from './interruptedTurnAutoResume.js';

export interface SessionUsageRoute {
  sessionId: string;
  agentKind: AgentKind;
  providerId: string | null;
  modelId: string | null;
  agentDeviceId: string | null;
  remoteHostId: string | null;
  sdkSessionId: string | null;
}

export type SessionUsageReset = number | null | { resetAt: number | null; recheckAccountSwitch: true };

export interface SessionUsageResetDeps {
  now(): number;
  scopeKey(): string;
  localFamilyOf(agent: AgentKind, providerId: string | null): NativeSubscriptionAuth | null;
  readRemoteProviders(deviceId: string): Promise<ProviderView[]>;
  readLocalPlanLimit?(route: SessionUsageRoute & { providerId: string }): Promise<AccountUsageLimit | undefined>;
  readLocalLimit(route: SessionUsageRoute, family: NativeSubscriptionAuth): Promise<AccountUsageLimit | null | undefined>;
  readRemoteLimit(route: SessionUsageRoute & { providerId: string; agentDeviceId: string }, family: NativeSubscriptionAuth): Promise<AccountUsageLimit | null>;
  readPoolReset?(route: SessionUsageRoute, family: NativeSubscriptionAuth, onAvailable?: () => void): Promise<number | null>;
  unavailable(error: unknown): void;
}

function defaultSubscriptionFamily(providerId: string | null): NativeSubscriptionAuth | null {
  return (Object.entries(NATIVE_SUBSCRIPTION_DEFAULT_PROVIDER_IDS)
    .find(([, id]) => id === providerId)?.[0] as NativeSubscriptionAuth | undefined) ?? null;
}

function localClaudeBinding(sessionId: string) {
  try {
    const binding = readSessionSubscriptionAccountBinding(sessionId);
    return binding && !binding.deviceHosted && !binding.abort.signal.aborted
      && binding.account.contextProviderId === NATIVE_SUBSCRIPTION_DEFAULT_PROVIDER_IDS.claude
      ? binding : undefined;
  } catch {
    return undefined;
  }
}

export async function resolveSessionUsageReset(
  route: SessionUsageRoute,
  signals: InterruptedTurnErrorSignals,
  deps: SessionUsageResetDeps,
): Promise<SessionUsageReset> {
  if (signals.providerGroupUsageLimit) return signals.providerGroupUsageLimit.resetAtMs;
  const scope = deps.scopeKey();
  const binding = route.providerId === null && route.agentKind === 'claude-code' && !route.agentDeviceId && !route.remoteHostId
    ? localClaudeBinding(route.sessionId) : undefined;
  const isCurrent = () => scope === deps.scopeKey() && (!binding || localClaudeBinding(route.sessionId) === binding);
  let providerId = route.providerId ?? binding?.account.contextProviderId ?? null;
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
        if (!provider) return null;
        const subscription = provider.auth.method === 'oauth'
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
    if (!route.remoteHostId && route.providerId && deps.readLocalPlanLimit && signals.usageResetAt === undefined) {
      try {
        const plan = await deps.readLocalPlanLimit({ ...route, providerId: route.providerId });
        if (!isCurrent()) return null;
        if (plan?.limited && plan.resetAtMs !== null) return plan.resetAtMs;
      } catch (error) {
        deps.unavailable(error);
      }
    }
    family = deps.localFamilyOf(route.agentKind, providerId);
  }
  if (!isCurrent()) return null;
  const local = !route.remoteHostId && !route.agentDeviceId;
  const codexLimit = Boolean(providerId && route.agentKind === 'codex'
    && signals.codexErrorInfo === 'usageLimitExceeded');
  if (!family && !codexLimit) return null;
  const fromError = readTurnUsageResetAt(signals, deps.now(), {
    localTimeZoneTrusted: local,
  });
  if (!family) return fromError;
  let boundReset = fromError;
  if (fromError === null || signals.usageResetAt === undefined) {
    try {
      const limit = route.remoteHostId ? null : route.agentDeviceId
        ? providerId ? await deps.readRemoteLimit({ ...route, providerId, agentDeviceId: route.agentDeviceId }, family) : null
        : await deps.readLocalLimit({ ...route, providerId }, family);
      if (limit?.limited && limit.resetAtMs !== null) boundReset = limit.resetAtMs;
    } catch (error) {
      deps.unavailable(error);
    }
    if (!isCurrent()) return null;
  }
  if (deps.readPoolReset && !route.remoteHostId) {
    try {
      let poolAvailable = false;
      const poolRoute = { ...route, providerId };
      const poolReset = local && family === 'codex' && route.agentKind === 'codex'
        ? await deps.readPoolReset(poolRoute, family, () => { poolAvailable = true; })
        : await deps.readPoolReset(poolRoute, family);
      if (poolAvailable && isCurrent()) return { resetAt: boundReset, recheckAccountSwitch: true };
      if (typeof poolReset === 'number' && Number.isFinite(poolReset) && poolReset > deps.now()) {
        boundReset = boundReset === null ? poolReset : Math.min(boundReset, poolReset);
      }
    } catch (error) {
      deps.unavailable(error);
    }
  }
  return isCurrent() ? boundReset : null;
}
