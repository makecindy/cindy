import { app } from 'electron';

import {
  portableOverrideSettings,
  type OverrideSettingsState,
} from './override-settings-file.js';
import {
  createOutboundProxyBypassSettingsFile,
  type OutboundProxyBypassSettings,
} from './outboundProxyBypassSettingsCore.js';

export type { OutboundProxyBypassSettings } from './outboundProxyBypassSettingsCore.js';
export {
  MAX_OUTBOUND_PROXY_BYPASS_DOMAINS_LENGTH,
  normalizeOutboundProxyBypassDomains,
  parseOutboundProxyBypassDomainsInput,
} from './outboundProxyBypassSettingsCore.js';

const store = createOutboundProxyBypassSettingsFile(() => app.getPath('userData'));

export function readOutboundProxyBypassSettings(): OutboundProxyBypassSettings {
  return store.read();
}

export function readOutboundProxyBypassSettingsState(): OverrideSettingsState<OutboundProxyBypassSettings> {
  return store.readState();
}

export function writeOutboundProxyBypassDomains(domains: string): void {
  store.writePatch({ domains });
}

export function resetOutboundProxyBypassSettings(): OutboundProxyBypassSettings {
  return store.reset();
}

export const outboundProxyBypassPortableSettings = portableOverrideSettings(store);
