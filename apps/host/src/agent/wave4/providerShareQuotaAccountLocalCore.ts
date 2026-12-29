import {
  parseProviderShareQuotaAccountCommand,
  type ProviderShareQuotaAccounts,
} from '../../../../desktop/src/main/device-link/providerShareQuotaAccountCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { ProviderShareLocal } from './providerShareOwnerLocalCore.js';

export interface ProviderShareQuotaAccountLocalSources {
  quota?: Pick<ProviderShareQuotaAccounts, 'result'> & Partial<Pick<ProviderShareQuotaAccounts, 'accounts'>>;
  assertCurrent(): void;
}

export function createProviderShareQuotaAccountLocal(sources: ProviderShareQuotaAccountLocalSources): ProviderShareLocal {
  return (registration, action) => {
    if (action !== 'quota-account') return undefined;
    return {
      registration,
      assertCurrent: () => sources.assertCurrent(),
      async prepare(raw, scope) {
        scope.assertCurrent();
        const command = parseProviderShareQuotaAccountCommand(raw);
        const quota = sources.quota ?? throwIpcError('PRECONDITION_FAILED', 'Provider quota is unavailable on this computer');
        const result = await quota.result(command.providerId);
        scope.assertCurrent();
        return { result };
      },
    };
  };
}
