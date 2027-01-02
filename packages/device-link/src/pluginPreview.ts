export const PLUGIN_PREVIEW_OPEN_CHANNEL = 'ghosts:remote-preview-open';
export const PLUGIN_PREVIEW_OPEN_CAPABILITY = 'plugin-preview-open-v1';

const MAX_URL_CHARS = 4096;
const SLOT = /^[A-Za-z0-9._:-]{1,64}$/;
const ID = /^[^\u0000-\u001f]{1,256}$/;
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

export interface PluginComputerPreview {
  url: string;
  slot?: string;
  reuseExisting?: true;
  reload?: true;
  pauseWhenHidden?: true;
}

export interface PluginComputerPreviewIntent extends PluginComputerPreview {
  sessionId?: string;
}

export interface PluginPreviewOpenPush {
  sessionId: string;
  pluginId: string;
  name: string;
  preview: PluginComputerPreview;
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

function isPreviewUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_URL_CHARS) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function parsePluginComputerPreview(value: unknown): PluginComputerPreview | null {
  const root = record(value);
  if (!root || !isPreviewUrl(root.url)) return null;
  if (root.slot !== undefined && (typeof root.slot !== 'string' || !SLOT.test(root.slot))) return null;
  return {
    url: root.url,
    ...(typeof root.slot === 'string' ? { slot: root.slot } : {}),
    ...(root.reuseExisting === true ? { reuseExisting: true } : {}),
    ...(root.reload === true ? { reload: true } : {}),
    ...(root.pauseWhenHidden === true ? { pauseWhenHidden: true } : {}),
  };
}

export function parsePluginComputerPreviewIntent(value: unknown): PluginComputerPreviewIntent | null {
  const preview = parsePluginComputerPreview(value);
  if (!preview) return null;
  const sessionId = record(value)?.sessionId;
  if (sessionId === undefined) return preview;
  return typeof sessionId === 'string' && SESSION_ID.test(sessionId) ? { ...preview, sessionId } : null;
}

export function parsePluginPreviewOpenPush(value: unknown): PluginPreviewOpenPush | null {
  const root = record(value);
  const preview = parsePluginComputerPreview(root?.preview);
  if (!root || !preview || typeof root.sessionId !== 'string' || !SESSION_ID.test(root.sessionId)
    || typeof root.pluginId !== 'string' || !ID.test(root.pluginId)
    || typeof root.name !== 'string' || !ID.test(root.name)) return null;
  return { sessionId: root.sessionId, pluginId: root.pluginId, name: root.name, preview };
}
