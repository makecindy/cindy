import { readModelDisableOverrides, setProviderDisabled } from '../maker-host/model-disable-store.js';
import { isRemoteProviderInvocationAllowed } from '../maker-host/remote-provider-access-store.js';
import { remoteModelAccess } from '../device-link/remoteModelAccess.js';
import { legacyCodexAccountCanRunWith, subscriptionRouteAllowsModelWith, type LegacyCodexAccountRunOptions,
  type SubscriptionRouteAccessSources } from './legacyAccountAccessCore.js';

const desktopRouteAccess: SubscriptionRouteAccessSources = {
  remoteInvocationAllowed: providerId => isRemoteProviderInvocationAllowed(providerId),
  remoteModelAllowed: (providerId, model) => remoteModelAccess.allows(providerId, model),
  disableOverrides: () => readModelDisableOverrides(),
};

export function setLegacyCodexAccountPaused(providerId: string, paused: boolean): void {
  setProviderDisabled(providerId, paused);
}

export function legacyCodexAccountCanRun(
  providerId: string,
  model: string | undefined,
  options: LegacyCodexAccountRunOptions,
): boolean {
  return legacyCodexAccountCanRunWith(desktopRouteAccess, providerId, model, options);
}

export function openAiRouteAllowsModel(
  model: string | undefined,
  options: { remote?: boolean; ownComputer?: boolean } = {},
): boolean {
  return subscriptionRouteAllowsModel('openai', model, options);
}

export function subscriptionRouteAllowsModel(
  providerId: string,
  model: string | undefined,
  options: { remote?: boolean; ownComputer?: boolean } = {},
): boolean {
  return subscriptionRouteAllowsModelWith(desktopRouteAccess, providerId, model, options);
}
