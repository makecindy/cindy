import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../appSessionState.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { getDeviceId } from '../authManager.js';
import { serverApiFetch, type ApiFetchOptions } from '../serverApiClient.desktop.js';
import { createOfficialDeviceLinkApiFetch } from './deviceLinkApi.js';

const officialDeviceLinkApiFetch = createOfficialDeviceLinkApiFetch({ getClientEndpoint, serverApiFetch });

const endpoint = '/api/device-link/plugin-automation-host';
export interface AutomationHostChoice {
  revision: number;
  selected: boolean;
  isPrimary: boolean;
  deviceName: string | null;
  deviceId?: string | null;
}

interface AutomationHostSelectOptions {
  targetDeviceId?: string;
  clearAnyDevice?: boolean;
}

export function pluginAutomationAccount(key: string, current: () => boolean = () => true) {
  const owner = activeOwnerScopeKey();
  function assertCurrent() {
    if (!current() || owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending() || getActiveAppSession().mode !== 'cloud') {
      throw new Error('Plugin automation account is unavailable');
    }
  }
  async function request<T>(path: string, options: Pick<ApiFetchOptions, 'method' | 'body' | 'signal'> = {}): Promise<T> {
    const ownerLifetime = new AbortController();
    const unsubscribe = onAppSessionInvalidated(() => ownerLifetime.abort());
    try {
      const signal = options.signal ? AbortSignal.any([options.signal, ownerLifetime.signal]) : ownerLifetime.signal;
      const result = await officialDeviceLinkApiFetch<T>(path, { ...options, beforeHop: assertCurrent, signal, timeoutMs: 8000 });
      signal.throwIfAborted();
      assertCurrent();
      return result;
    } finally {
      unsubscribe();
    }
  }
  function select(revision: number, useThisDevice: boolean, options?: AutomationHostSelectOptions) {
    return request<AutomationHostChoice>(endpoint, {
      method: 'PUT',
      body: {
        key,
        revision,
        useThisDevice,
        ...(options?.targetDeviceId !== undefined ? { targetDeviceId: options.targetDeviceId } : {}),
        ...(options?.clearAnyDevice ? { clearAnyDevice: true } : {}),
      },
    });
  }
  return {
    deviceId: getDeviceId(),
    read: (signal?: AbortSignal) => request<AutomationHostChoice>(endpoint + '?key=' + encodeURIComponent(key), { signal }),
    select: (revision: number, useThisDevice: boolean) => select(revision, useThisDevice),
    prepareCrossDeviceSelection(role: AutomationHostChoice, { targetDeviceId, clearAnyDevice }: AutomationHostSelectOptions) {
      if (role.deviceId !== null && typeof role.deviceId !== 'string') return null;
      return async () => {
        const result = await select(role.revision, false, { targetDeviceId, clearAnyDevice });
        const matches = targetDeviceId !== undefined
          ? result.selected === true && result.deviceId === targetDeviceId
          : result.selected === false && result.deviceId === null;
        if (!matches) throw new Error('The automation host selection could not be verified');
        return result;
      };
    },
    run: (action: 'acquire' | 'renew' | 'release', runId: string, signal?: AbortSignal) =>
      request<{ granted?: boolean; validForMs?: number }>(endpoint + '/run', {
        signal, method: 'POST', body: { action, key, runId },
      }),
  };
}
