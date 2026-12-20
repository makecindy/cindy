import { isDataOwnerPushStampCurrent } from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import type { RsbPluginPreview, RsbWindowCommandRouteResult } from '../../../../shared/rightSidebarWindow';
import { addTab, closeTab, ensureHydrated, getBucket, patchTabState, setActiveTab } from '../store';
import { queueBrowserTabNavigation } from './browserTabNavigation';
import { requestRightSidebarVisibility } from './sidebarCommands';
import { sidebarTabLimitMessageKey } from './sidebarTabLimit';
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

interface PreviewDelivery {
  isCurrent?: () => boolean;
  forwarded?: true;
}

export interface OpenUrlInSidebarBrowserOptions extends PreviewDelivery {
  userInitiated?: boolean;
  pluginPreview?: RsbPluginPreview;
}

type SidebarBrowserOpenResult = Exclude<RsbWindowCommandRouteResult, 'attached'> | 'opened';

function canOpenBrowserTab({ pluginPreview, isCurrent }: OpenUrlInSidebarBrowserOptions): boolean {
  return (!pluginPreview || isDataOwnerPushStampCurrent(pluginPreview.ownerStamp)) && (isCurrent?.() ?? true);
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
): Promise<SidebarBrowserOpenResult> {
  const { pluginPreview } = options;
  const isCurrent = () => canOpenBrowserTab(options);
  if (!isCurrent()) return 'stale-context';
  const hostSessionId = options.forwarded ? sessionId : resolveEmbeddedSidebarHost(sessionId);
  const userInitiated = !pluginPreview && options.userInitiated !== false;
  const routeResult = options.forwarded ? 'attached' : await routeSidebarCommand(
    {
      type: 'open-web-browser',
      sessionId: hostSessionId,
      url,
      ...(pluginPreview ? { pluginPreview } : {}),
    },
    { userInitiated },
  );
  if (routeResult === 'routed' && pluginPreview?.remoteCard) return routeResult;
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
    ...(pluginPreview.slot ? { slot: pluginPreview.slot } : {}),
  };
  const slotKey = pluginPreview?.slot;
  const urlKey = !slotKey && pluginPreview?.reuseExisting ? previewUrlKey(url) : undefined;
  if (pluginIdentity && (slotKey || urlKey)) {
    const bucket = getBucket(hostSessionId);
    const isSamePlugin = (tab: (typeof bucket.tabs)[number]): boolean => {
      if (tab.kind !== 'web-browser' || !tab.state || typeof tab.state !== 'object') return false;
      const state = tab.state as { pluginPreview?: Partial<typeof pluginIdentity> };
      return state.pluginPreview?.instanceId === pluginIdentity.instanceId &&
        state.pluginPreview.dataOwnerId === pluginIdentity.dataOwnerId;
    };
    let match: (typeof bucket.tabs)[number] | undefined;
    if (slotKey) {
      match = bucket.tabs.find((tab) => {
        if (!isSamePlugin(tab)) return false;
        const state = tab.state as { pluginPreview?: { slot?: unknown } };
        return state.pluginPreview?.slot === slotKey;
      });
      if (!match) {
        const legacyMatches = bucket.tabs.filter((tab) => {
          if (!isSamePlugin(tab)) return false;
          const state = tab.state as { pluginPreview?: { slot?: unknown } };
          return typeof state.pluginPreview?.slot !== 'string';
        });
        match = legacyMatches.find((tab) => tab.id === bucket.activeTabId) ?? legacyMatches.at(-1);
      }
    } else if (urlKey) {
      match = bucket.tabs.find((tab) => {
        if (!isSamePlugin(tab)) return false;
        const state = tab.state as { url?: unknown; pluginPreview?: { slot?: unknown } };
        return typeof state.pluginPreview?.slot !== 'string' &&
          typeof state.url === 'string' && previewUrlKey(state.url) === urlKey;
      });
    }
    if (match) {
      const prevState = match.state as { url?: unknown; pluginPreview?: { slot?: unknown } };
      const prevUrl = typeof prevState.url === 'string' ? prevState.url : '';
      const prevUrlKey = previewUrlKey(prevUrl);
      const nextUrlKey = previewUrlKey(url);
      const urlChanged = prevUrlKey !== undefined && nextUrlKey !== undefined
        ? prevUrlKey !== nextUrlKey
        : prevUrl !== url;
      const needsIdentityUpdate = Boolean(slotKey && prevState.pluginPreview?.slot !== slotKey);
      if (urlChanged || needsIdentityUpdate) {
        await patchTabState(hostSessionId, match.id, (current) => ({
          ...(current && typeof current === 'object' ? (current as Record<string, unknown>) : {}),
          ...(urlChanged ? { url, title: '', favicon: null, isAudible: false } : {}),
          pluginPreview: pluginIdentity,
        }));
      }
      if (!isCurrent()) return 'stale-context';
      if (urlChanged || pluginPreview?.reload === true) {
        queueBrowserTabNavigation(match.id, url, { reloadIfSame: pluginPreview?.reload === true });
      }
      await setActiveTab(hostSessionId, match.id, { userInitiated: false });
      if (!isCurrent()) return 'stale-context';
      requestRightSidebarVisibility('open', { sessionId: hostSessionId, userInitiated });
      return 'opened';
    }
  }
  const tab = await addTab(hostSessionId, 'web-browser', {
    url,
    title: '',
    favicon: null,
    isAudible: false,
    ...(pluginIdentity ? { pluginPreview: pluginIdentity } : {}),
  });
  if (!isCurrent()) {
    if (pluginPreview?.remoteCard && isDataOwnerPushStampCurrent(pluginPreview.ownerStamp))
      await closeTab(hostSessionId, tab.id, { skipBeforeClose: true });
    return 'stale-context';
  }
  requestRightSidebarVisibility('open', { sessionId: hostSessionId, userInitiated });
  return 'opened';
}

export async function openPluginPreviewInSidebar(
  sessionId: string,
  url: string,
  pluginPreview: RsbPluginPreview,
  delivery: PreviewDelivery = {},
): Promise<SidebarBrowserOpenResult | 'failed'> {
  const options = { ...delivery, userInitiated: false, pluginPreview };
  let outcome: SidebarBrowserOpenResult | 'failed' = 'failed';
  try {
    outcome = await openUrlInSidebarBrowser(sessionId, url, options);
    return outcome;
  } catch (error) {
    if (!canOpenBrowserTab(options)) return 'stale-context';
    const code = extractIpcError(error)?.code ?? 'PREVIEW_SIDEBAR_OPEN_FAILED';
    const now = Date.now();
    if (now - (lastPreviewOpenFailure.get(code) ?? -Infinity) >= 60_000) {
      lastPreviewOpenFailure.set(code, now);
      log.warn('preview open failed', { stage: 'sidebar', code });
    }
    const { i18n } = await import('@/i18n');
    if (!canOpenBrowserTab(options)) return 'stale-context';
    toast.error(i18n.t(sidebarTabLimitMessageKey(error) ?? 'chat.remoteFile.previewFailed'));
    return 'failed';
  } finally {
    if (pluginPreview.remoteCard === 'relay' && outcome !== 'opened' && outcome !== 'routed')
      await window.electronAPI.ghosts.closeRemotePreview(url).catch(() => undefined);
  }
}
