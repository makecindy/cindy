import { isDataOwnerPushStampCurrent } from '@/contexts/dataOwnerGeneration';
import type { RsbPluginPreview } from '../../../../shared/rightSidebarWindow';
import { addTab, ensureHydrated, getBucket, setActiveTab } from '../store';
import { requestRightSidebarVisibility } from './sidebarCommands';
import { routeSidebarCommand } from './detachedSidebarRouting';
import { resolveEmbeddedSidebarHost } from './embeddedSidebarHost';
import { isBrowserOpenablePath } from '../../../../shared/browserOpenableExts';

export function pathToFileUrl(absPath: string): string {
  const normalized = absPath.replace(/\\/g, '/');
  const withLeadingSlash = normalized.startsWith('/') ? normalized : `/${normalized}`;
  const encoded = withLeadingSlash
    .split('/')
    .map((seg) => encodeURIComponent(seg).replace(/%3A/gi, ':'))
    .join('/');
  return `file://${encoded}`;
}

export function fileUrlToAbsPath(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'file:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.hostname && parsed.hostname !== 'localhost') return null;
  if (parsed.port) return null;
  let pathname: string;
  try {
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  if (/^\/[A-Za-z]:[\\/]/.test(pathname)) {
    pathname = pathname.slice(1).replace(/\//g, '\\');
  }
  return pathname || null;
}

export function isLocalHtmlFileUrl(url: string): boolean {
  const abs = fileUrlToAbsPath(url);
  return abs !== null && isBrowserOpenablePath(abs);
}

export interface OpenUrlInSidebarBrowserOptions {
  userInitiated?: boolean;
  pluginPreview?: RsbPluginPreview;
}

function previewUrlKey(url: string): string | undefined {
  try {
    return new URL(url).href;
  } catch {
    return undefined;
  }
}

export async function openUrlInSidebarBrowser(
  sessionId: string,
  url: string,
  options: OpenUrlInSidebarBrowserOptions = {},
): Promise<void> {
  const { pluginPreview } = options;
  const isCurrent = () => !pluginPreview || isDataOwnerPushStampCurrent(pluginPreview.ownerStamp);
  if (!isCurrent()) return;
  const hostSessionId = resolveEmbeddedSidebarHost(sessionId);
  const userInitiated = !pluginPreview && options.userInitiated !== false;
  const routeResult = await routeSidebarCommand(
    {
      type: 'open-web-browser',
      sessionId: hostSessionId,
      url,
      ...(pluginPreview ? { pluginPreview } : {}),
    },
    { userInitiated },
  );
  if (!isCurrent()) return;
  if (routeResult !== 'attached') {
    if (routeResult !== 'routed') return;
    requestRightSidebarVisibility('open', { sessionId: hostSessionId, userInitiated });
    return;
  }
  await ensureHydrated(hostSessionId);
  if (!isCurrent()) return;
  const pluginIdentity = pluginPreview && {
    instanceId: pluginPreview.instanceId,
    dataOwnerId: pluginPreview.ownerStamp.dataOwnerId,
  };
  const urlKey = pluginPreview?.reuseExisting ? previewUrlKey(url) : undefined;
  if (pluginIdentity && urlKey) {
    const match = getBucket(hostSessionId).tabs.find((tab) => {
      if (tab.kind !== 'web-browser' || !tab.state || typeof tab.state !== 'object') return false;
      const state = tab.state as { url?: unknown; pluginPreview?: Partial<typeof pluginIdentity> };
      return state.pluginPreview?.instanceId === pluginIdentity.instanceId &&
        state.pluginPreview.dataOwnerId === pluginIdentity.dataOwnerId &&
        typeof state.url === 'string' && previewUrlKey(state.url) === urlKey;
    });
    if (match) {
      await setActiveTab(hostSessionId, match.id, { userInitiated: false });
      if (isCurrent()) requestRightSidebarVisibility('open', { sessionId: hostSessionId, userInitiated });
      return;
    }
  }
  await addTab(hostSessionId, 'web-browser', {
    url,
    title: '',
    favicon: null,
    isAudible: false,
    ...(pluginIdentity ? { pluginPreview: pluginIdentity } : {}),
  });
  if (isCurrent()) requestRightSidebarVisibility('open', { sessionId: hostSessionId, userInitiated });
}
