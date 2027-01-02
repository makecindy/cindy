import { useMemo } from 'react';
import { createSharedTaskApi, SharedTaskScopeChangedError } from '@cindy/device-link';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { MOBILE_VISUAL_MOCK_ENABLED, getOfficialDeviceLinkApiBaseUrl } from '@/config/env';
import { visualMockSharedTaskTransportBlocker } from '@/debug/visualMock';
import {
  isMobileAgentNetPrivateOwnedTask,
  joinMobileAgentNetSharedTask,
  markMobileAgentNetOrdinaryOwnedTaskClosed,
  mobileAgentNetSharedTaskTransportBlocker,
  mobileAgentNetSharedTaskTransportPolicy,
  requestMobileAgentNetSharedTask,
  retryMobileAgentNetSharedTask,
} from './agentNetSharing';
import { endSharedTaskAccess } from './remoteAccessTargets';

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
      if (MOBILE_VISUAL_MOCK_ENABLED) return legacy();
      return deviceId ? await requestMobileAgentNetSharedTask(path, options, context, legacy) ?? legacy() : legacy();
    },
    });
    return {
      ...api,
      isPrivateOwner: isMobileAgentNetPrivateOwnedTask,
      noteHostClosed: markMobileAgentNetOrdinaryOwnedTaskClosed,
      transportBlockReason: MOBILE_VISUAL_MOCK_ENABLED
        ? visualMockSharedTaskTransportBlocker
        : mobileAgentNetSharedTaskTransportBlocker,
      transportPolicy: MOBILE_VISUAL_MOCK_ENABLED
        ? undefined
        : mobileAgentNetSharedTaskTransportPolicy,
      retryHost: MOBILE_VISUAL_MOCK_ENABLED ? undefined : retryMobileAgentNetSharedTask,
      async leave(sharedTaskId: string) {
        const left = await api.leave(sharedTaskId);
        endSharedTaskAccess(sharedTaskId);
        return left;
      },
      async join(invitation: string, displayName: string) {
        return await joinMobileAgentNetSharedTask(invitation, displayName, context) ?? api.join(invitation, displayName);
      },
    };
  }, [apiFetch, accountGeneration, deviceId]);
}
