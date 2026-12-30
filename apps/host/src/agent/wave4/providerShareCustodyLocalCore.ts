import {
  executeProviderShareCustodyCommand,
  isProviderShareCustodyAction,
  parseProviderShareCustodyCommand,
  type ProviderShareCustodyService,
} from '../../../../desktop/src/main/device-link/providerShareCustodyCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { ProviderShareLocal } from './providerShareOwnerLocalCore.js';

export interface ProviderShareCustodyLocalSources {
  custody?: Pick<ProviderShareCustodyService, 'getCustody' | 'setCustody'>;
  assertCurrent(): void;
}

export function createProviderShareCustodyLocal(sources: ProviderShareCustodyLocalSources): ProviderShareLocal {
  return (registration, action) => {
    if (!isProviderShareCustodyAction(action)) return undefined;
    return {
      registration,
      assertCurrent: () => sources.assertCurrent(),
      async prepare(raw, scope) {
        if (raw.action !== action) throwIpcError('INVALID_PARAMS', 'Unknown command');
        scope.assertCurrent();
        const command = parseProviderShareCustodyCommand(raw);
        const custody = sources.custody ?? throwIpcError('PRECONDITION_FAILED', 'Provider share custody is unavailable on this computer');
        if (command.action === 'get-custody') {
          const result = await executeProviderShareCustodyCommand(command, custody, () => scope.assertCurrent());
          scope.assertCurrent();
          return { result };
        }
        let consumed = false;
        return {
          async commit(check) {
            if (consumed) throwIpcError('PRECONDITION_FAILED', 'Share request already used');
            consumed = true;
            check();
            return executeProviderShareCustodyCommand(command, custody, check);
          },
        };
      },
    };
  };
}
