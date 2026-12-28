import { PLUGIN_ENGINE_PROVIDER_PREFIX } from './pluginEngines.js';

export const ENGINE_KEY_RE = /^[A-Za-z0-9._-]{1,200}:[a-z][a-z0-9-]{0,31}$/;
export const PROVIDER_SUFFIX_RE = /^[a-z0-9]{8}$/;
export const PLUGIN_ENGINE_BASE_KEY_MAX = 233;
export const PLUGIN_ENGINE_KEY_SUFFIX_MAX = 9;
export const PLUGIN_ENGINE_KEY_MAX = PLUGIN_ENGINE_BASE_KEY_MAX + PLUGIN_ENGINE_KEY_SUFFIX_MAX;

export interface PluginEngineProviderRef {
  providerId: string;
  engineKey: string;
  ghostId: string;
  harnessId: string;
  suffix: string | null;
  hostProviderId?: string;
}

// eslint-disable-next-line no-control-regex
const HOST_PROVIDER_ID_RE = /^[^\s\u0000-\u001f\u007f@]{1,128}$/;

export function parsePluginEngineProviderId(providerId: unknown): PluginEngineProviderRef | null {
  if (typeof providerId !== 'string' || providerId.length > 300 || !providerId.startsWith(PLUGIN_ENGINE_PROVIDER_PREFIX)) return null;
  const raw = providerId.slice(PLUGIN_ENGINE_PROVIDER_PREFIX.length);
  const at = raw.indexOf('@');
  if (at >= 0) {
    const engineKey = raw.slice(0, at);
    const hostProviderId = raw.slice(at + 1);
    if (!ENGINE_KEY_RE.test(engineKey) || !HOST_PROVIDER_ID_RE.test(hostProviderId)) return null;
    const separator = engineKey.lastIndexOf(':');
    return {
      providerId,
      engineKey,
      ghostId: engineKey.slice(0, separator),
      harnessId: engineKey.slice(separator + 1),
      suffix: null,
      hostProviderId,
    };
  }
  const tilde = raw.lastIndexOf('~');
  const engineKey = tilde < 0 ? raw : raw.slice(0, tilde);
  const suffix = tilde < 0 ? null : raw.slice(tilde + 1);
  if (!ENGINE_KEY_RE.test(engineKey) || (suffix !== null && !PROVIDER_SUFFIX_RE.test(suffix))) return null;
  const engineSep = engineKey.lastIndexOf(':');
  return { providerId, engineKey, ghostId: engineKey.slice(0, engineSep), harnessId: engineKey.slice(engineSep + 1), suffix };
}

export function pluginEngineProviderId(engineKey: string, suffix: string | null = null): string {
  return `${PLUGIN_ENGINE_PROVIDER_PREFIX}${engineKey}${suffix ? `~${suffix}` : ''}`;
}

export function isValidPluginEngineKey(key: unknown): key is string {
  if (typeof key !== 'string' || !key || key.length > PLUGIN_ENGINE_KEY_MAX) return false;
  const ref = parsePluginEngineProviderId(pluginEngineProviderId(key));
  return ref !== null
    && ref.hostProviderId === undefined
    && (ref.suffix === null ? key === ref.engineKey : key === `${ref.engineKey}~${ref.suffix}`);
}

export function isSamePluginEngine(left: unknown, right: unknown): boolean {
  const a = parsePluginEngineProviderId(left);
  const b = parsePluginEngineProviderId(right);
  return !!a && !!b && a.engineKey === b.engineKey && a.hostProviderId === b.hostProviderId;
}
