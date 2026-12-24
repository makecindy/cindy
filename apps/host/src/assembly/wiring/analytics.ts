import type { Wave4Scope } from '../../agent/wave4/runtimeOwners.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { commitAnalyticsPreference } from '../../agent/wave4/analyticsPreferenceCore.js';
import { readAuthEndpoints } from '../../auth/endpoints.mjs';
import { resolveHostRegion } from '../../profile-path.mjs';
import type { SharedWiringServices } from './services.js';

export type AnalyticsServices = Pick<SharedWiringServices, 'admission' | 'profileDir' | 'taskWriteAdmission' | 'account' | 'serverApi'> & {
  readonly accountUser: { id: string } | null;
  readonly currentSessionToken: string | null;
  readonly onAnalyticsPreferenceChanged?: (personalAnalyticsAllowed: boolean, explicitEnabled?: boolean) => void;
  captureWave4(caller: HostIpcHandlerContext): { scope: Wave4Scope } | null;
};

export function wireAnalytics(ports: AnalyticsServices) {
  return {
    analyticsPreference(caller: HostIpcHandlerContext, reset: boolean, input: unknown) {
      return commitAnalyticsPreference(caller, reset, input, ports.profileDir, ports.taskWriteAdmission,
        ports.admission ? () => ports.captureWave4(caller)?.scope : undefined, {
          realm() {
            if (!ports.account.authenticated || ports.accountUser?.id !== caller.owner.dataOwnerId) return null;
            const realm = ports.account.realm ?? resolveHostRegion();
            return realm === 'cn' || realm === 'global' ? realm : null;
          },
          onCommitted({ enabled, consent, reset: isReset }) {
            ports.onAnalyticsPreferenceChanged?.(enabled && consent, isReset ? undefined : enabled);
          },
          async dispatch(realm, body, signal, check) {
            const endpoint = () => readAuthEndpoints(realm).modelAccessApiBaseUrl;
            const baseUrl = endpoint();
            const guard = () => {
              check();
              if (!ports.currentSessionToken || !baseUrl || baseUrl !== endpoint()) throw new Error('Statistics endpoint unavailable');
            };
            guard();
            const receipt = await ports.serverApi<{ accepted: boolean }>('/api/model-access/product-token-usage', {
              method: 'POST', body, baseUrl: () => baseUrl!, beforeHop: guard, beforeDispatch: guard,
              signal, timeoutMs: 15_000, skipAutoRefresh: true, skipSessionInvalidation: true, redactErrorDetails: true,
            });
            if (receipt?.accepted !== true) throw new Error('Unacknowledged statistics');
          },
        });
    },
  };
}
