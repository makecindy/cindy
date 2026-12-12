import { createCloudInstanceOperations } from './cloudInstanceOperationsCore';
import { parseCloud as parse, projectCloudInstance } from './ownedInstances';
import { cloudMaintenanceViewSchema, type CloudInstanceView } from '../../shared/cloudInstanceControl';
import type { CloudClientCaller } from './cloudSessionOperationsCore';
import { CloudClientError } from './transport';

export function createCloudInstanceControl(deps: Parameters<typeof createCloudInstanceOperations>[0]) {
  const { perform, ...operations } = createCloudInstanceOperations(deps);
  return {
    ...operations,
    read(caller: CloudClientCaller, deviceId: string): Promise<CloudInstanceView> {
      return perform(caller, deviceId, false, async (call, target, owned) => {
        let maintenance = null;
        try {
          maintenance = parse(
            cloudMaintenanceViewSchema,
            await call(`/instances/${encodeURIComponent(target.instanceId)}/maintenance`),
          );
          if (maintenance.instanceId !== target.instanceId)
            throw new CloudClientError('CLOUD_SETTINGS_SCOPE_CHANGED');
        } catch (error) {
          if (!(error instanceof CloudClientError) || error.code !== 'CLOUD_SETTINGS_UNSUPPORTED')
            throw error;
        }
        return { ...projectCloudInstance(target, owned), maintenance };
      });
    },
  };
}
