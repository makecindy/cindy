import { isModelDisabled, isProviderDisabled, type ModelDisableOverrides } from '@cindy/model-providers';

export interface SubscriptionRouteAccessSources {
  remoteInvocationAllowed(providerId: string): boolean;
  remoteModelAllowed(providerId: string, model: string): boolean;
  disableOverrides(): ModelDisableOverrides;
}

export interface LegacyCodexAccountRunOptions {
  remote: boolean;
  ownComputer?: boolean;
  newRoute: boolean;
  modelSwitch?: boolean;
}

function remoteRefused(sources: SubscriptionRouteAccessSources, providerId: string, model: string | undefined): boolean {
  return !sources.remoteInvocationAllowed(providerId) || !sources.remoteModelAllowed(providerId, model ?? '');
}

function modelDisabled(access: ModelDisableOverrides, providerId: string, model: string): boolean {
  const bare = model.replace(/^chatgpt\//, '');
  return isModelDisabled(access, providerId, bare) || isModelDisabled(access, providerId, `chatgpt/${bare}`);
}

export function legacyCodexAccountCanRunWith(
  sources: SubscriptionRouteAccessSources,
  providerId: string,
  model: string | undefined,
  options: LegacyCodexAccountRunOptions,
): boolean {
  if (options.remote && remoteRefused(sources, providerId, model)) return false;
  if (!options.newRoute && !options.modelSwitch) return true;
  const access = sources.disableOverrides();
  if (options.newRoute && isProviderDisabled(access, providerId)) return false;
  return !model || !modelDisabled(access, providerId, model);
}

export function subscriptionRouteAllowsModelWith(
  sources: SubscriptionRouteAccessSources,
  providerId: string,
  model: string | undefined,
  options: { remote?: boolean; ownComputer?: boolean } = {},
): boolean {
  if (options.remote && remoteRefused(sources, providerId, model)) return false;
  const access = sources.disableOverrides();
  if (isProviderDisabled(access, providerId)) return false;
  return !model || !modelDisabled(access, providerId, model);
}
