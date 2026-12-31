import { isLoopbackHost } from '@cindy/browser-control-runtime/network-address';

export const REMOTE_PLUGIN_PREVIEW_OPEN = 'device-link:plugin-preview:open';
export const REMOTE_PLUGIN_PREVIEW_CLOSE = 'device-link:plugin-preview:close';

export interface RemotePluginPreviewTarget {
  deviceId: string;
  pluginId: string;
  pageId: string;
  intentId: string;
  url: string;
}

const REMOTE_PREVIEW_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function classifyRemotePluginPreviewUrl(value: unknown): 'loopback' | 'external' | null {
  if (typeof value !== 'string' || value.length > 4096) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    const host = url.hostname.replace(/\.$/, '');
    if (REMOTE_PREVIEW_HOSTS.has(host) && (url.protocol === 'http:' || url.protocol === 'https:')) return 'loopback';
    return url.protocol === 'https:' && host !== '0.0.0.0' && host !== '[::]' && !isLoopbackHost(host) ? 'external' : null;
  } catch {
    return null;
  }
}
