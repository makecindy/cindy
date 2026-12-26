import { getPluginHarnessRegistry, type PluginHarness } from '../cindy-brain/pluginHarnesses.js';
import {
  isPluginEngineModelDisabled,
  isPureHostRoutedPluginEngine,
  PLUGIN_ENGINE_DEFAULT_MODEL,
  pluginEngineKeyFromProviderId,
  pluginEngineProviderId,
} from '../../shared/pluginEngines.js';
import { parsePluginEngineProviderId } from '../../shared/pluginEngineProviderId.js';
import { getCachedPluginHarnessModels } from './pluginEngineModelCache.js';
import { readPluginEnginePrefs } from './plugin-engine-prefs-store.js';

export interface PluginEngineRemoteUse {
  supported: boolean;
  enabled: boolean;
  shareSupported: boolean;
}

export interface PluginEngineRemoteUseStorePorts {
  isRemoteProviderInvocationAllowed(providerId: string): boolean;
  setRemoteProviderInvocationEnabled(
    providerId: string,
    enabled: boolean,
    options?: { assertAllowed?: () => void; onlyIfAllowed?: boolean },
  ): Promise<void>;
  listSeparateProviderSuffixes(engineKey: string): readonly string[];
  isUnpooledBaseAllowed?(engineKey: string): boolean;
  guestSharingSupported: boolean;
}

function isPluginEngineUsable(harness: Pick<PluginHarness, 'key' | 'availability'>, key = harness.key): boolean {
  return harness.availability.state !== 'unavailable' && readPluginEnginePrefs(key).suspended !== true;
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
  'key' | 'remoteWorkspace' | 'guestWorkspace' | 'hostModelRouting' | 'hostModelRoutingDeclared' | 'standaloneProvider' | 'accounts' | 'models' | 'boundByokModels'
>;

const UNSUPPORTED_REMOTE_USE: PluginEngineRemoteUse = {
  supported: false,
  enabled: false,
  shareSupported: false,
};

function supportsSeparateProviders(harness: Pick<RemoteUseHarness, 'accounts' | 'boundByokModels'>): boolean {
  return harness.boundByokModels === undefined && Boolean(harness.accounts?.methods.length);
}

function isLocalOnlyHarness(harness: RemoteUseHarness): boolean {
  return isPureHostRoutedPluginEngine({
    ...harness,
    models: harness.models?.length ? harness.models : getCachedPluginHarnessModels(harness.key),
  });
}

export function createPluginEngineRemoteUse(ports: PluginEngineRemoteUseStorePorts) {
  function hasActiveSeparateSuffix(harness: Pick<RemoteUseHarness, 'key' | 'accounts' | 'boundByokModels'>, suffix: string): boolean {
    return supportsSeparateProviders(harness) && ports.listSeparateProviderSuffixes(harness.key).includes(suffix);
  }

  function allowsUnpooledBase(harness: Pick<RemoteUseHarness, 'key' | 'accounts'>): boolean {
    return Boolean(harness.accounts?.methods.length) || (ports.isUnpooledBaseAllowed?.(harness.key) ?? true);
  }

  function resolveTarget(providerId: string | null | undefined): { harness: PluginHarness; key: string; providerId: string } | null {
    const ref = parsePluginEngineProviderId(providerId);
    if (!ref || ref.hostProviderId !== undefined) return null;
    const harness = getPluginHarnessRegistry().list().find((item) => item.key === ref.engineKey);
    if (!harness) return null;
    if (ref.suffix === null) return allowsUnpooledBase(harness) ? { harness, key: harness.key, providerId: ref.providerId } : null;
    if (!hasActiveSeparateSuffix(harness, ref.suffix)) return null;
    return { harness, key: `${harness.key}~${ref.suffix}`, providerId: ref.providerId };
  }

  function pluginEngineRemoteUse(harness: RemoteUseHarness, key = harness.key): PluginEngineRemoteUse {
    if (key !== harness.key) {
      const ref = parsePluginEngineProviderId(pluginEngineProviderId(key));
      if (!ref || ref.hostProviderId !== undefined || ref.engineKey !== harness.key || ref.suffix === null) {
        return { ...UNSUPPORTED_REMOTE_USE };
      }
      if (!hasActiveSeparateSuffix(harness, ref.suffix)) {
        return { ...UNSUPPORTED_REMOTE_USE };
      }
    } else if (!allowsUnpooledBase(harness)) {
      return { ...UNSUPPORTED_REMOTE_USE };
    }
    const supported = harness.remoteWorkspace === true && !isLocalOnlyHarness(harness);
    const shareSupported = supported && ports.guestSharingSupported && harness.guestWorkspace === true;
    return {
      supported,
      enabled: supported && ports.isRemoteProviderInvocationAllowed(pluginEngineProviderId(key)),
      shareSupported,
    };
  }

  function isPluginEngineOfferedRemotely(providerId: string | null | undefined): boolean {
    const target = resolveTarget(providerId);
    return !!target && isPluginEngineUsable(target.harness, target.key) && pluginEngineRemoteUse(target.harness, target.key).enabled;
  }

  function supportsPluginEngineHostToolsOnly(providerId: string): boolean {
    const target = resolveTarget(providerId);
    return !!target && target.harness.hostToolsOnly === true;
  }

  function isPluginEngineOfferedToGuests(providerId: string | null | undefined): boolean {
    if (!ports.guestSharingSupported) return false;
    const target = resolveTarget(providerId);
    return !!target
      && isPluginEngineUsable(target.harness, target.key)
      && target.harness.guestWorkspace === true
      && pluginEngineRemoteUse(target.harness, target.key).enabled;
  }

  function hasPluginEngineOfferedRemotely(): boolean {
    return getPluginHarnessRegistry().list().some((harness) => {
      if (isPluginEngineUsable(harness, harness.key) && pluginEngineRemoteUse(harness, harness.key).enabled) {
        return true;
      }
      if (!supportsSeparateProviders(harness)) return false;
      return ports.listSeparateProviderSuffixes(harness.key).some((suffix) => {
        const key = `${harness.key}~${suffix}`;
        return isPluginEngineUsable(harness, key) && pluginEngineRemoteUse(harness, key).enabled;
      });
    });
  }

  async function setPluginEngineRemoteUse(key: string, enabled: boolean): Promise<PluginEngineRemoteUse> {
    const providerId = pluginEngineProviderId(key);
    const ref = parsePluginEngineProviderId(providerId);
    if (!ref || ref.hostProviderId !== undefined || providerId.length > 256) throw new Error('Unknown plugin engine');
    const assertEnableTarget = () => {
      const target = resolveTarget(providerId);
      if (!target) throw new Error('The plugin that provides this engine is disabled or removed');
      if (!pluginEngineRemoteUse(target.harness, target.key).supported) {
        throw new Error('[PLUGIN_ENGINE_REMOTE_USE_UNSUPPORTED] This plugin engine can only run tasks on this computer');
      }
    };
    if (enabled) assertEnableTarget();
    await ports.setRemoteProviderInvocationEnabled(
      providerId,
      enabled,
      enabled ? { assertAllowed: assertEnableTarget } : undefined,
    );
    const latest = resolveTarget(providerId);
    return latest ? pluginEngineRemoteUse(latest.harness, latest.key) : { ...UNSUPPORTED_REMOTE_USE };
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
