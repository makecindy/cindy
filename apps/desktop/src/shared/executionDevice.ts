import { isScopedPeer } from '@cindy/device-link';
import { isHostDeviceId } from '@cindy/maker-shared/execution-target';
import { isProviderShareAgentDeviceId } from './providerShare.js';

export function isExecutionDeviceId(value: unknown): value is string {
  return typeof value === 'string' && isHostDeviceId(value) && !isScopedPeer(value) && !isProviderShareAgentDeviceId(value);
}
