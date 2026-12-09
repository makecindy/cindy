import { invalidateProviderMetadataContinuity } from './providerMetadataContinuity.js';

export function retireControlOffRetention(deviceId: string): void {
  invalidateProviderMetadataContinuity(deviceId);
}
