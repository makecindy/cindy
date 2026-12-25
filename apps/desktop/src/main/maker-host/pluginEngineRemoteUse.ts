import { isRemoteProviderInvocationAllowed, setRemoteProviderInvocationEnabled } from './remote-provider-access-store.js';
import {
  createPluginEngineRemoteUse,
  isPluginEngineModelTurnedOff,
  type PluginEngineRemoteUse,
} from './pluginEngineRemoteUseCore.js';

export { isPluginEngineModelTurnedOff, type PluginEngineRemoteUse };

const desktopRemoteUse = createPluginEngineRemoteUse({
  isRemoteProviderInvocationAllowed: (providerId) => isRemoteProviderInvocationAllowed(providerId),
  setRemoteProviderInvocationEnabled: (providerId, enabled) => setRemoteProviderInvocationEnabled(providerId, enabled),
});

export const {
  pluginEngineRemoteUse,
  isPluginEngineOfferedRemotely,
  isPluginEngineOfferedToGuests,
  supportsPluginEngineHostToolsOnly,
  hasPluginEngineOfferedRemotely,
  setPluginEngineRemoteUse,
} = desktopRemoteUse;
