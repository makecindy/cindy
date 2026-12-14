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

export function parseOutboundProxyBypassDomainsInput(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > MAX_OUTBOUND_PROXY_BYPASS_DOMAINS_LENGTH) {
    return null;
  }
  const normalized = normalizeOutboundProxyBypassDomains(raw);
  if (normalized.length > MAX_OUTBOUND_PROXY_BYPASS_DOMAINS_LENGTH) {
    return null;
  }
  return normalized;
}

function normalizeSettings(raw: unknown): OutboundProxyBypassSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_OUTBOUND_PROXY_BYPASS_SETTINGS };
  const candidate = (raw as Record<string, unknown>).domains;
  if (typeof candidate !== 'string') return { ...DEFAULT_OUTBOUND_PROXY_BYPASS_SETTINGS };
  const normalized = normalizeOutboundProxyBypassDomains(candidate);
  if (normalized.length <= MAX_OUTBOUND_PROXY_BYPASS_DOMAINS_LENGTH) {
    return { domains: normalized };
  }
  const kept: string[] = [];
  let length = 0;
  for (const entry of normalized.split(', ')) {
    const nextLength = kept.length === 0 ? entry.length : length + 2 + entry.length;
    if (nextLength > MAX_OUTBOUND_PROXY_BYPASS_DOMAINS_LENGTH) break;
    kept.push(entry);
    length = nextLength;
  }
  return { domains: kept.join(', ') };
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
