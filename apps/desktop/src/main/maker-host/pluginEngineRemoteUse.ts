import { isPluginEngineDefaultAccountOnBase, listPluginEngineSeparateProviders } from '../plugin-engine-accounts/runtime.js';
import { isRemoteProviderInvocationAllowed, setRemoteProviderInvocationEnabled } from './remote-provider-access-store.js';
import {
  createPluginEngineRemoteUse,
  isPluginEngineModelTurnedOff,
  type PluginEngineRemoteUse,
} from './pluginEngineRemoteUseCore.js';

export { isPluginEngineModelTurnedOff, type PluginEngineRemoteUse };

const desktopRemoteUse = createPluginEngineRemoteUse({
  isRemoteProviderInvocationAllowed: (providerId) => isRemoteProviderInvocationAllowed(providerId),
  setRemoteProviderInvocationEnabled: (providerId, enabled, options) => setRemoteProviderInvocationEnabled(providerId, enabled, options),
  listSeparateProviderSuffixes: (engineKey) => listPluginEngineSeparateProviders(engineKey).map((item) => item.suffix),
  isUnpooledBaseAllowed: (engineKey) => isPluginEngineDefaultAccountOnBase(engineKey),
  guestSharingSupported: true,
});

export const {
  pluginEngineRemoteUse,
  isPluginEngineOfferedRemotely,
  isPluginEngineOfferedToGuests,
  supportsPluginEngineHostToolsOnly,
  hasPluginEngineOfferedRemotely,
  setPluginEngineRemoteUse,
} = desktopRemoteUse;
