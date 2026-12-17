import { isDataOwnerPushStampCurrent } from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import type { RsbPluginPreview, RsbWindowCommandRouteResult } from '../../../../shared/rightSidebarWindow';
import { addTab, ensureHydrated, getBucket, setActiveTab } from '../store';
import { requestRightSidebarVisibility } from './sidebarCommands';
import { routeSidebarCommand } from './detachedSidebarRouting';
import { resolveEmbeddedSidebarHost } from './embeddedSidebarHost';
import { isBrowserOpenablePath } from '../../../../shared/browserOpenableExts';

const log = createLogger('rightSidebar.pluginPreview');
const lastPreviewOpenFailure = new Map<string, number>();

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

type SidebarBrowserOpenResult = Exclude<RsbWindowCommandRouteResult, 'attached'> | 'opened';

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
): Promise<SidebarBrowserOpenResult> {
  const { pluginPreview } = options;
  const isCurrent = () => !pluginPreview || isDataOwnerPushStampCurrent(pluginPreview.ownerStamp);
  if (!isCurrent()) return 'stale-context';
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
  if (!isCurrent()) return 'stale-context';
  if (routeResult !== 'attached') {
    if (routeResult === 'routed') requestRightSidebarVisibility('open', { sessionId: hostSessionId, userInitiated });
    return routeResult;
  }
  await ensureHydrated(hostSessionId);
  if (!isCurrent()) return 'stale-context';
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
      if (!isCurrent()) return 'stale-context';
      requestRightSidebarVisibility('open', { sessionId: hostSessionId, userInitiated });
      return 'opened';
    }
  }
  await addTab(hostSessionId, 'web-browser', {
    url,
    title: '',
    favicon: null,
    isAudible: false,
    ...(pluginIdentity ? { pluginPreview: pluginIdentity } : {}),
  });
  if (!isCurrent()) return 'stale-context';
  requestRightSidebarVisibility('open', { sessionId: hostSessionId, userInitiated });
  return 'opened';
}

export async function openPluginPreviewInSidebar(
  sessionId: string,
  url: string,
  pluginPreview: RsbPluginPreview,
): Promise<SidebarBrowserOpenResult | 'failed'> {
  try {
    return await openUrlInSidebarBrowser(sessionId, url, { userInitiated: false, pluginPreview });
  } catch (error) {
    if (!isDataOwnerPushStampCurrent(pluginPreview.ownerStamp)) return 'stale-context';
    const code = extractIpcError(error)?.code ?? 'PREVIEW_SIDEBAR_OPEN_FAILED';
    const now = Date.now();
    if (now - (lastPreviewOpenFailure.get(code) ?? -Infinity) >= 60_000) {
      lastPreviewOpenFailure.set(code, now);
      log.warn('preview open failed', { stage: 'sidebar', code });
    }
    const { i18n } = await import('@/i18n');
    if (!isDataOwnerPushStampCurrent(pluginPreview.ownerStamp)) return 'stale-context';
    toast.error(code === 'RIGHT_SIDEBAR_TOO_MANY_TABS'
      ? i18n.t('ipcError.RIGHT_SIDEBAR_TOO_MANY_TABS')
      : i18n.t('chat.remoteFile.previewFailed'));
    return 'failed';
  }
}
