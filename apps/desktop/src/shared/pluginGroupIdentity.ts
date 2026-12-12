import { parsePluginEngineProviderId } from './pluginEngineProviderId.js';
import { parsePluginStoragePart } from './pluginIdentity.js';
import { isPureHostRoutedPluginEngine, type PluginEngineView } from './pluginEngines.js';

export function pluginGroupIdentity(providerId: unknown): string | null {
  const ref = parsePluginEngineProviderId(providerId);
  if (!ref || ref.suffix !== null || ref.hostProviderId !== undefined) return null;
  const identity = parsePluginStoragePart(ref.ghostId);
  return identity ? JSON.stringify([identity.namespace, identity.ghostId, ref.harnessId]) : null;
}

export function isPluginGroupProviderId(value: unknown): value is string {
  return pluginGroupIdentity(value) !== null;
}

export function pluginGroupEngineIdentity(engine: PluginEngineView): string | null {
  const ref = parsePluginEngineProviderId(engine.providerId);
  if (!ref || engine.key !== ref.engineKey || engine.ghostId !== ref.ghostId || engine.harnessId !== ref.harnessId
    || engine.accountProviderOf || isPureHostRoutedPluginEngine(engine)) return null;
  return pluginGroupIdentity(engine.providerId);
}

export function isPluginGroupMemberKey(groupProviderId: string, key: unknown): key is string {
  if (key === 'local') return true;
  if (typeof key !== 'string' || key.length > 380) return false;
  const match = /^device:([A-Za-z0-9_.-]{1,128}):(.+)$/.exec(key);
  const identity = pluginGroupIdentity(groupProviderId);
  return !!match && identity !== null && pluginGroupIdentity(match[2]) === identity;
}

export function isPluginGroupSwitchMemberKey(value: unknown): value is string {
  if (value === 'local') return true;
  if (typeof value !== 'string') return false;
  const match = /^device:([A-Za-z0-9_.-]{1,128}):(.+)$/.exec(value);
  return !!match && isPluginGroupMemberKey(match[2]!, value);
}
