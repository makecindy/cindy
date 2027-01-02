import { modelGroupCandidateKey, type ModelGroupCandidate } from '../../shared/modelGroups.js';
import type { ModelGroupStartRetryOptions, ModelGroupStartRoute } from './sessionStart.js';
import { recordRouteSourceFailure } from './sourceCooldown.js';

export type ModelGroupStartFailure = Pick<
  ModelGroupStartRetryOptions,
  'accountUnavailable' | 'connectionUnreachable' | 'unavailableDeviceId'
>;

export function modelGroupStartRouteKey(route: ModelGroupStartRoute): string {
  return modelGroupCandidateKey({
    agentKind: route.agentKind,
    model: route.model,
    providerId: route.providerId,
    agentDeviceId: route.agentDeviceId ?? undefined,
    accountId: route.accountId,
  });
}

export function recordModelGroupStartFailure(
  scope: string,
  target: ModelGroupStartRoute,
  failure: ModelGroupStartFailure = {},
): void {
  const diagnostic = {
    origin: 'start-retry' as const,
    trigger: failure.unavailableDeviceId ? 'device-unavailable'
      : failure.connectionUnreachable ? 'connection-unreachable'
        : failure.accountUnavailable ? 'account-unavailable' : undefined,
  };
  if (failure.unavailableDeviceId) {
    recordRouteSourceFailure(scope, { agentDeviceId: failure.unavailableDeviceId }, 'device', { diagnostic });
  } else if (failure.connectionUnreachable) {
    recordRouteSourceFailure(scope, target, 'connection', { providerWide: true, diagnostic });
  } else if (failure.accountUnavailable) {
    recordRouteSourceFailure(scope, target, 'connection', { diagnostic });
  } else {
    recordRouteSourceFailure(scope, target, 'model', { diagnostic });
  }
}

export function createModelGroupRetryFilter(
  failed: ModelGroupStartRoute | undefined,
  attempted: ReadonlySet<string>,
  failure: ModelGroupStartFailure = {},
): (candidate: ModelGroupCandidate) => boolean {
  const failedKey = failed ? modelGroupStartRouteKey(failed) : null;
  const failedLocation = failed?.agentDeviceId ?? undefined;
  return (candidate) => {
    const key = modelGroupCandidateKey(candidate);
    if (attempted.has(key) || key === failedKey) return false;
    if (failure.unavailableDeviceId && candidate.agentDeviceId === failure.unavailableDeviceId) return false;
    if (!failed || (candidate.agentDeviceId ?? undefined) !== failedLocation
      || candidate.providerId !== failed.providerId) return true;
    if (failure.connectionUnreachable) return false;
    return !failure.accountUnavailable
      || (!!failed.accountId && !!candidate.accountId && candidate.accountId !== failed.accountId);
  };
}
