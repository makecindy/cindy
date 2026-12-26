import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../appSessionState.js';
import type { ApiFetchOptions } from '../serverApiClient.js';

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

type AutomationFetchOptions = Pick<ApiFetchOptions, 'method' | 'body' | 'signal' | 'beforeHop' | 'beforeDispatch' | 'timeoutMs'>;

export interface PluginAutomationAccountPorts {
  fetch<T>(path: string, options: AutomationFetchOptions): Promise<T>;
  deviceId(): string | null;
  available?(): boolean;
}

export type PluginAutomationAccount = ReturnType<ReturnType<typeof createPluginAutomationAccounts>>;
export type PluginAutomationAccountFactory = (key: string, current?: () => boolean) => PluginAutomationAccount;

export function createPluginAutomationAccounts(ports: PluginAutomationAccountPorts) {
  return function pluginAutomationAccount(key: string, current: () => boolean = () => true) {
    const owner = activeOwnerScopeKey();
    const deviceId = ports.deviceId() ?? undefined;
    function assertCurrent() {
      if (!current() || owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending() || getActiveAppSession().mode !== 'cloud' ||
          !deviceId || ports.deviceId() !== deviceId || ports.available?.() === false) {
        throw new Error('Plugin automation account is unavailable');
      }
    }
    async function request<T>(path: string, options: Pick<ApiFetchOptions, 'method' | 'body' | 'signal'> = {}): Promise<T> {
      const ownerLifetime = new AbortController();
      const unsubscribe = onAppSessionInvalidated(() => ownerLifetime.abort());
      try {
        const signal = options.signal ? AbortSignal.any([options.signal, ownerLifetime.signal]) : ownerLifetime.signal;
        const result = await ports.fetch<T>(path, { ...options, beforeHop: assertCurrent, beforeDispatch: assertCurrent, signal, timeoutMs: 8000 });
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
      deviceId,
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
  };
}
