import path from 'node:path';

import { createMakerLogger } from './logger-adapter.js';
import {
  createOverrideSettingsFile,
  type OverrideSettingsFile,
} from './override-settings-file.js';

const log = createMakerLogger('outbound-proxy-bypass-store');

export interface OutboundProxyBypassSettings {
  domains: string;
}

export const DEFAULT_OUTBOUND_PROXY_BYPASS_SETTINGS: OutboundProxyBypassSettings = {
  domains: '',
};

export const MAX_OUTBOUND_PROXY_BYPASS_DOMAINS_LENGTH = 4096;

export function normalizeOutboundProxyBypassDomains(raw: string): string {
  const seen = new Set<string>();
  const entries: string[] = [];
  for (const token of raw.split(/[\r\n,;\s]+/)) {
    const trimmed = token.trim().toLowerCase();
    if (!trimmed) continue;
    const normalized = trimmed.startsWith('*.') && trimmed.length > 2 ? trimmed.slice(1) : trimmed;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    entries.push(normalized);
  }
  return entries.join(', ');
}

function normalizeSettings(raw: unknown): OutboundProxyBypassSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_OUTBOUND_PROXY_BYPASS_SETTINGS };
  const candidate = (raw as Record<string, unknown>).domains;
  if (typeof candidate !== 'string') return { ...DEFAULT_OUTBOUND_PROXY_BYPASS_SETTINGS };
  return {
    domains: normalizeOutboundProxyBypassDomains(
      candidate.slice(0, MAX_OUTBOUND_PROXY_BYPASS_DOMAINS_LENGTH),
    ),
  };
}

export function createOutboundProxyBypassSettingsFile(
  userDataDir: () => string,
): OverrideSettingsFile<OutboundProxyBypassSettings> {
  const store = createOverrideSettingsFile<OutboundProxyBypassSettings>({
    filePath: () => path.join(userDataDir(), 'outbound-proxy-bypass-settings.json'),
    defaults: DEFAULT_OUTBOUND_PROXY_BYPASS_SETTINGS,
    normalize: normalizeSettings,
    log,
    label: 'outbound proxy bypass',
  });
  return {
    ...store,
    read: () => {
      store.invalidateIfChanged(0);
      return store.read();
    },
    readState: () => {
      store.invalidateIfChanged(0);
      return store.readState();
    },
  };
}
