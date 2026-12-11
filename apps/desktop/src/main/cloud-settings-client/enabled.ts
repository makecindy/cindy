import { isCloudInstanceServiceConfigured } from '../clientEndpointsService';
import { getInstanceConfig } from '../instance-runtime/config.js';
import { createCloudWindowArgument } from '../../shared/cloudWindow';

export function cloudInstancesEnabled(): boolean {
  return getInstanceConfig() !== null || isCloudInstanceServiceConfigured();
}

export function cloudWindowArguments(): string[] {
  return cloudInstancesEnabled()
    ? [createCloudWindowArgument({ instance: getInstanceConfig() !== null })]
    : [];
}
