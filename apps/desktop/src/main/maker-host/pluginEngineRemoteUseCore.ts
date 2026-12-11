import { getPluginHarnessRegistry, type PluginHarness } from '../cindy-brain/pluginHarnesses.js';
import {
  isPluginEngineModelDisabled,
  isPureHostRoutedPluginEngine,
  PLUGIN_ENGINE_DEFAULT_MODEL,
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineKeyFromProviderId,
  pluginEngineProviderId,
} from '../../shared/pluginEngines.js';
import { getCachedPluginHarnessModels } from './pluginEngineModelCache.js';
import { readPluginEnginePrefs } from './plugin-engine-prefs-store.js';

export interface PluginEngineRemoteUse {
  supported: boolean;
  enabled: boolean;
  shareSupported: boolean;
}

export interface PluginEngineRemoteUseStorePorts {
  isRemoteProviderInvocationAllowed(providerId: string): boolean;
  setRemoteProviderInvocationEnabled(providerId: string, enabled: boolean): Promise<void>;
}

function isPluginEngineUsable(harness: Pick<PluginHarness, 'key' | 'availability'>): boolean {
  return harness.availability.state !== 'unavailable' && readPluginEnginePrefs(harness.key).suspended !== true;
}

export function isPluginEngineModelTurnedOff(
  providerId: string | null | undefined,
  model = PLUGIN_ENGINE_DEFAULT_MODEL,
): boolean {
  const key = pluginEngineKeyFromProviderId(providerId);
  return !!key && isPluginEngineModelDisabled(model, readPluginEnginePrefs(key).disabledModels);
}

type RemoteUseHarness = Pick<
  PluginHarness,
  'key' | 'remoteWorkspace' | 'guestWorkspace' | 'hostModelRouting' | 'hostModelRoutingDeclared' | 'standaloneProvider' | 'accounts' | 'models'
>;

function isLocalOnlyHarness(harness: RemoteUseHarness): boolean {
  return isPureHostRoutedPluginEngine({
    ...harness,
    models: harness.models?.length ? harness.models : getCachedPluginHarnessModels(harness.key),
  });
}

export function createPluginEngineRemoteUse(ports: PluginEngineRemoteUseStorePorts) {
  function pluginEngineRemoteUse(harness: RemoteUseHarness): PluginEngineRemoteUse {
    const supported = harness.remoteWorkspace === true && !isLocalOnlyHarness(harness);
    const shareSupported = supported && harness.guestWorkspace === true;
    return {
      supported,
      enabled: supported && ports.isRemoteProviderInvocationAllowed(pluginEngineProviderId(harness.key)),
      shareSupported,
    };
  }

  function isPluginEngineOfferedRemotely(providerId: string | null | undefined): boolean {
    if (pluginEngineHostProviderIdFromProviderId(providerId)) return false;
    const key = pluginEngineKeyFromProviderId(providerId);
    if (!key) return false;
    const harness = getPluginHarnessRegistry().list().find((item) => item.key === key);
    return !!harness && isPluginEngineUsable(harness) && pluginEngineRemoteUse(harness).enabled;
  }

  function supportsPluginEngineHostToolsOnly(providerId: string): boolean {
    if (pluginEngineHostProviderIdFromProviderId(providerId)) return false;
    const key = pluginEngineKeyFromProviderId(providerId);
    return !!key && getPluginHarnessRegistry().list().some(harness => harness.key === key && harness.hostToolsOnly === true);
  }

  function isPluginEngineOfferedToGuests(providerId: string | null | undefined): boolean {
    if (pluginEngineHostProviderIdFromProviderId(providerId)) return false;
    const key = pluginEngineKeyFromProviderId(providerId);
    if (!key) return false;
    const harness = getPluginHarnessRegistry().list().find((item) => item.key === key);
    return !!harness
      && isPluginEngineUsable(harness)
      && harness.guestWorkspace === true
      && pluginEngineRemoteUse(harness).enabled;
  }

  function hasPluginEngineOfferedRemotely(): boolean {
    return getPluginHarnessRegistry().list().some((harness) =>
      isPluginEngineUsable(harness) && pluginEngineRemoteUse(harness).enabled);
  }

  async function setPluginEngineRemoteUse(key: string, enabled: boolean): Promise<PluginEngineRemoteUse> {
    const providerId = pluginEngineProviderId(key);
    if (!pluginEngineKeyFromProviderId(providerId) || providerId.length > 256) throw new Error('Unknown plugin engine');
    const harness = getPluginHarnessRegistry().list().find((item) => item.key === key);
    if (enabled) {
      if (!harness) throw new Error('The plugin that provides this engine is disabled or removed');
      if (!pluginEngineRemoteUse(harness).supported) {
        throw new Error('[PLUGIN_ENGINE_REMOTE_USE_UNSUPPORTED] This plugin engine can only run tasks on this computer');
      }
    }
    await ports.setRemoteProviderInvocationEnabled(providerId, enabled);
    return harness ? pluginEngineRemoteUse(harness) : { supported: false, enabled: false, shareSupported: false };
  }

  return {
    pluginEngineRemoteUse,
    isPluginEngineOfferedRemotely,
    isPluginEngineOfferedToGuests,
    isPluginEngineModelTurnedOff,
    supportsPluginEngineHostToolsOnly,
    hasPluginEngineOfferedRemotely,
    setPluginEngineRemoteUse,
  };
}
