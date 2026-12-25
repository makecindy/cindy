import {
  executeProviderShareRunLimitsCommand,
  isProviderShareRunLimitsAction,
  parseProviderShareRunLimitsCommand,
  type ProviderShareRunLimitsPorts,
} from '../../../../desktop/src/main/device-link/providerShareRunLimitsCore.js';
import type { RemoteAgentLimitUsage } from '../../../../desktop/src/shared/remoteAgentLimits.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';

export interface ProviderShareRunLimitsLocalSources {
  readonly limits: Pick<ProviderShareRunLimitsPorts, 'read' | 'save'>;
  usage?(): RemoteAgentLimitUsage | null;
  capturePolicy?(): () => void;
  assertCurrent(): void;
}

export function createProviderShareRunLimitsLocal(sources: ProviderShareRunLimitsLocalSources) {
  const usage = () => sources.usage?.() ?? throwIpcError('PRECONDITION_FAILED', 'Remote task usage is unavailable on this computer');
  const ports: ProviderShareRunLimitsPorts = {
    read: () => sources.limits.read(),
    save: (value, check) => sources.limits.save(value, () => { usage(); check(); }),
    usage,
  };
  return (registration: DocumentRegistration, action: string) => {
    if (!isProviderShareRunLimitsAction(action)) return undefined;
    return {
      registration,
      assertCurrent: () => sources.assertCurrent(),
      async prepare(raw: Readonly<Record<string, unknown>>, scope: RequestDocumentScope): Promise<
        { result: unknown } | { commit(check: () => void): Promise<unknown> }
      > {
        const command = parseProviderShareRunLimitsCommand(raw);
        if (command.action !== action) throwIpcError('INVALID_PARAMS', 'Unknown command');
        scope.assertCurrent();
        const pinned = sources.capturePolicy?.();
        usage();
        if (command.action === 'get-run-limits') {
          const result = await executeProviderShareRunLimitsCommand(command, ports, scope.assertCurrent);
          pinned?.();
          return { result };
        }
        return {
          async commit(check: () => void) {
            const current = () => { pinned?.(); check(); };
            current();
            usage();
            return executeProviderShareRunLimitsCommand(command, ports, current);
          },
        };
      },
    };
  };
}
