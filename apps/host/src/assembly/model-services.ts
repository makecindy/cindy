import type { createHostModelAccess } from '../agent/model-access.js';
import type { HostUsagePricing } from '../agent/usage-pricing.js';
import { createModelServicesCore } from '../agent/wave4/modelServicesCore.js';
import type { createMaintenanceServices } from './maintenance-services.js';
import type { createModelOperationScope } from './wiring/services.js';

export function createModelServices(source: {
  maintenance: Pick<ReturnType<typeof createMaintenanceServices>, 'capture'>;
  operation: Pick<ReturnType<typeof createModelOperationScope>, 'capture'>;
  modelAccess(): ReturnType<typeof createHostModelAccess> | null;
  pricing: Pick<HostUsagePricing, 'getGatewayMediaBillingCurrency'>;
}) {
  return createModelServicesCore({
    captureWriter: () => source.maintenance.capture(),
    captureRotation: (sync, check, deliver) => source.operation.capture(sync, check, deliver),
    modelAccess: () => source.modelAccess(),
    billingCurrency: () => source.pricing.getGatewayMediaBillingCurrency(),
  });
}
