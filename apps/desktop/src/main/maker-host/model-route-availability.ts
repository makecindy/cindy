import { isModelDisabled, isProviderDisabled } from '@cindy/model-providers';
import { readModelDisableOverrides } from './model-disable-store.js';

export function isProviderRouteSuspended(providerId: string): boolean {
  return isProviderDisabled(readModelDisableOverrides(), providerId);
}

export function isProviderModelRouteDisabled(providerId: string, modelId: string): boolean {
  const overrides = readModelDisableOverrides();
  return (
    isProviderDisabled(overrides, providerId) ||
    isModelDisabled(overrides, providerId, modelId)
  );
}
