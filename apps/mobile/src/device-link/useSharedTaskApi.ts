import { useMemo } from 'react';
import { createSharedTaskApi, SharedTaskScopeChangedError } from '@cindy/device-link';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { getOfficialDeviceLinkApiBaseUrl } from '@/config/env';
import { isMobileAgentNetPrivateOwnedTask, joinMobileAgentNetSharedTask, requestMobileAgentNetSharedTask } from './agentNetSharing';

export function useSharedTaskApi() {
  const { apiFetch, accountGeneration, deviceId } = useAuth();
  return useMemo(() => {
    const context = { apiFetch, deviceId: deviceId ?? '' };
    const api = createSharedTaskApi({
    captureScope() {
      const owner = getMobileAuthOwner();
      return { isCurrent: () => !!owner.accountId && isMobileAuthOwnerCurrent(owner) };
    },
    async request(path, options) {
      if (!options.isCurrent()) throw new SharedTaskScopeChangedError();
      const legacy = () => apiFetch(path, { baseUrl: getOfficialDeviceLinkApiBaseUrl(), method: options.method,
        body: options.body, cache: 'no-store', timeoutMs: 12_000,
        assertCurrent() {
          if (!options.isCurrent()) throw new SharedTaskScopeChangedError();
        },
      });
      return deviceId ? await requestMobileAgentNetSharedTask(path, options, context, legacy) ?? legacy() : legacy();
    },
    });
    return { ...api, isPrivateOwner: isMobileAgentNetPrivateOwnedTask, async join(invitation: string, displayName: string) {
      return await joinMobileAgentNetSharedTask(invitation, displayName, context) ?? api.join(invitation, displayName);
    } };
  }, [apiFetch, accountGeneration, deviceId]);
}
