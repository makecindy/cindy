export const REMOTE_PLUGIN_PREVIEW_OPEN = 'device-link:plugin-preview:open';

export interface RemotePluginPreviewTarget {
  deviceId: string;
  pluginId: string;
  pageId: string;
  intentId: string;
  url: string;
}

const REMOTE_PREVIEW_HOSTS = new Set(['127.0.0.1', 'localhost']);

export function isRemotePluginLoopbackPreviewUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 4096) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && REMOTE_PREVIEW_HOSTS.has(url.hostname) && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}
