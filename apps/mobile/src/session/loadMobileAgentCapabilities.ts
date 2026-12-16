import { isProviderAccessDeniedError } from '@cindy/device-link';
import {
  formatRemoteError,
  isDeviceUnresponsiveRemoteError,
  isTransientRemoteError,
  withTransientRemoteRetry,
} from '@cindy/maker-shared/device-link-contract';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { getSelfHostedRelayRouteGeneration } from '@/device-link/selfHostedRelayRouting';
import { normalizeMobileAgentCapabilities, type MobileAgentCapabilities } from '@/session/agentCapabilities';
import {
  buildAgentCapabilitiesCacheKey,
  commitAgentCapabilities,
  getAgentCapabilitiesGeneration,
  getCachedAgentCapabilities,
  isAgentCapabilitiesFresh,
  isAgentCapabilitiesSupersededError,
} from '@/session/agentCapabilitiesCache';

export function isRetryableAgentCapabilitiesError(error: unknown): boolean {
  if (isProviderAccessDeniedError(error)) return false;
  if (isAgentCapabilitiesSupersededError(error)) return true;
  if (isTransientRemoteError(error) || isDeviceUnresponsiveRemoteError(error)) return true;
  const text = formatRemoteError(error);
  return (
    text.includes('LINK_TIMEOUT')
    || text.includes('CAPABILITIES_UNAVAILABLE')
    || text.includes('Capabilities unavailable')
  );
}

export async function loadMobileAgentCapabilities(options: {
  deviceId?: string | null;
  agentKind: string;
  openLink?: (deviceId: string) => Promise<unknown>;
  getCapabilities: (agentKind: string) => Promise<unknown>;
  isCurrent?: () => boolean;
  allowRetainedOnError?: boolean;
}): Promise<MobileAgentCapabilities> {
  const {
    deviceId,
    agentKind,
    openLink,
    getCapabilities,
    isCurrent,
    allowRetainedOnError = true,
  } = options;
  const cacheKey = deviceId ? buildAgentCapabilitiesCacheKey(deviceId, agentKind) : null;
  const cached = cacheKey ? getCachedAgentCapabilities(cacheKey) : null;
  if (cached && cacheKey && isAgentCapabilitiesFresh(cacheKey)) return cached;
  const owner = getMobileAuthOwner();
  const capturedRelayGeneration = getSelfHostedRelayRouteGeneration();
  const isScopeCurrent = () =>
    isMobileAuthOwnerCurrent(owner) && getSelfHostedRelayRouteGeneration() === capturedRelayGeneration;

  try {
    let attemptGeneration = deviceId ? getAgentCapabilitiesGeneration(deviceId) : 0;
    let unwrappedError: unknown;
    const raw = await withTransientRemoteRetry(
      async () => {
        unwrappedError = undefined;
        if (isCurrent && !isCurrent()) throw new Error('Capabilities read superseded');
        if (deviceId && openLink) await openLink(deviceId);
        if (isCurrent && !isCurrent()) throw new Error('Capabilities read superseded');
        attemptGeneration = deviceId ? getAgentCapabilitiesGeneration(deviceId) : 0;
        try {
          return await getCapabilities(agentKind);
        } catch (error) {
          if (isAgentCapabilitiesSupersededError(error) && (!isCurrent || isCurrent())) {
            unwrappedError = error;
            throw new Error('LINK_NOT_OPEN');
          }
          throw error;
        }
      },
      {
        maxAttempts: 3,
        shouldRetry: () => !isCurrent || isCurrent(),
      },
    ).catch((error) => {
      throw unwrappedError ?? error;
    });
    if (isCurrent && !isCurrent()) throw new Error('Capabilities read superseded');
    const result = normalizeMobileAgentCapabilities(raw);
    if (!result) throw new Error('Capabilities unavailable');
    if (!isScopeCurrent()) throw new Error('Capabilities read superseded');
    if (deviceId) commitAgentCapabilities(deviceId, agentKind, attemptGeneration, result, raw);
    return result;
  } catch (error) {
    if (
      allowRetainedOnError
      && cacheKey
      && isRetryableAgentCapabilitiesError(error)
      && (!isCurrent || isCurrent())
      && isScopeCurrent()
    ) {
      const retained = getCachedAgentCapabilities(cacheKey);
      if (retained) return retained;
    }
    throw error;
  }
}
