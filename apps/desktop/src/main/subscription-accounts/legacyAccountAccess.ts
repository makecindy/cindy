import { isModelDisabled, isProviderDisabled } from '@cindy/model-providers';
import { readModelDisableOverrides, setProviderDisabled } from '../maker-host/model-disable-store.js';
import { isRemoteProviderInvocationAllowed } from '../maker-host/remote-provider-access-store.js';
import { remoteModelAccess } from '../device-link/remoteModelAccess.js';

export function setLegacyCodexAccountPaused(providerId: string, paused: boolean): void {
  setProviderDisabled(providerId, paused);
}

export function legacyCodexAccountCanRun(
  providerId: string,
  model: string | undefined,
  options: { remote: boolean; ownComputer?: boolean; newRoute: boolean; modelSwitch?: boolean },
): boolean {
  if (options.remote && (!isRemoteProviderInvocationAllowed(providerId)
    || !remoteModelAccess.allows(providerId, model ?? ''))) return false;
  if (!options.newRoute && !options.modelSwitch) return true;
  const access = readModelDisableOverrides();
  if (options.newRoute && isProviderDisabled(access, providerId)) return false;
  if (!model) return true;
  const bare = model.replace(/^chatgpt\//, '');
  return !isModelDisabled(access, providerId, bare)
    && !isModelDisabled(access, providerId, `chatgpt/${bare}`);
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
  if (options.remote && (!isRemoteProviderInvocationAllowed(providerId) || !remoteModelAccess.allows(providerId, model ?? '')))
    return false;
  const access = readModelDisableOverrides();
  if (isProviderDisabled(access, providerId)) return false;
  if (!model) return true;
  const bare = model.replace(/^chatgpt\//, '');
  return !isModelDisabled(access, providerId, bare) && !isModelDisabled(access, providerId, `chatgpt/${bare}`);
}
