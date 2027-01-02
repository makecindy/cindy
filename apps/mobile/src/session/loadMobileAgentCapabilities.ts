import { isProviderAccessDeniedError } from '@cindy/device-link';
import {
  formatRemoteError,
  isDeviceUnresponsiveRemoteError,
  isTransientRemoteError,
} from '@cindy/maker-shared/device-link-contract';
import { withTransientRemoteRetry } from '@/device-link/remoteRetry';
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
  const isReadCurrent = () =>
    (!isCurrent || isCurrent())
    && isMobileAuthOwnerCurrent(owner)
    && getSelfHostedRelayRouteGeneration() === capturedRelayGeneration;

  try {
    let unwrappedError: unknown;
    const result = await withTransientRemoteRetry(
      async () => {
        unwrappedError = undefined;
        if (!isReadCurrent()) throw new Error('Capabilities read superseded');
        if (deviceId && openLink) await openLink(deviceId);
        if (!isReadCurrent()) throw new Error('Capabilities read superseded');
        const attemptGeneration = deviceId ? getAgentCapabilitiesGeneration(deviceId) : 0;
        try {
          const raw = await getCapabilities(agentKind);
          if (!isReadCurrent() || (deviceId && getAgentCapabilitiesGeneration(deviceId) !== attemptGeneration)) {
            throw new Error('Capabilities read superseded');
          }
          const capabilities = normalizeMobileAgentCapabilities(raw);
          if (!capabilities) throw new Error('Capabilities unavailable');
          if (deviceId) commitAgentCapabilities(deviceId, agentKind, attemptGeneration, capabilities, raw);
          return capabilities;
        } catch (error) {
          if (isAgentCapabilitiesSupersededError(error) && isReadCurrent()) {
            unwrappedError = error;
            throw new Error('LINK_NOT_OPEN');
          }
          throw error;
        }
      },
      {
        maxAttempts: 3,
        shouldRetry: isReadCurrent,
      },
    ).catch((error) => {
      throw unwrappedError ?? error;
    });
    if (!isReadCurrent()) throw new Error('Capabilities read superseded');
    return result;
  } catch (error) {
    if (!isReadCurrent()) throw new Error('Capabilities read superseded');
    if (
      allowRetainedOnError
      && !isAgentCapabilitiesSupersededError(error)
      && cacheKey
      && isRetryableAgentCapabilitiesError(error)
    ) {
      const retained = getCachedAgentCapabilities(cacheKey);
      if (retained) return retained;
    }
    throw error;
  }
}
