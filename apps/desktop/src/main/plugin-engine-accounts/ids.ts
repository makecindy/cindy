import { randomBytes } from 'node:crypto';

export { parsePluginEngineProviderId, pluginEngineProviderId, type PluginEngineProviderRef } from '../../shared/pluginEngineProviderId.js';

export function newPluginEngineProviderSuffix(taken: ReadonlySet<string>): string {
  for (;;) {
    const suffix = Array.from(randomBytes(8), (byte) => 'abcdefghijklmnopqrstuvwxyz0123456789'[byte % 36]).join('');
    if (!taken.has(suffix)) return suffix;
  }
}
