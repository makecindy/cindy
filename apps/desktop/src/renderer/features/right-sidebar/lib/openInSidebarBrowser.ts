import { isDataOwnerPushStampCurrent } from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import { ensureSidebarTabWindowsStateReady, getSidebarTabWindowsState } from '@/lib/sidebarTabWindowState';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import type { RsbPluginPreview, RsbWindowCommandRouteResult } from '../../../../shared/rightSidebarWindow';
import { captureSidebarSelection, requestRevealSessionTab } from '../globalTabs';
import { addTab, closeTab, ensureHydrated, getBucket, patchTabState, setActiveTab, settleTabStateWrites } from '../store';
import type { SidebarTabPluginPreviewNavigation } from '../../../../shared/sidebarTabWindow';
import { peekBrowserTabNavigation, queueBrowserTabNavigation, settleBrowserTabNavigation } from './browserTabNavigation';
import { requestRightSidebarVisibility } from './sidebarCommands';
import { sidebarTabLimitMessageKey } from './sidebarTabLimit';
import { routeSidebarCommand } from './detachedSidebarRouting';
import { getPendingTabHandoff, isTabHostedHere } from './tabHosting';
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
  isRevealCurrent?: () => boolean;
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

type PluginPreviewTabState = {
  url?: string;
  pluginPreview?: { instanceId: string; dataOwnerId: string | null; slot?: string; pauseOrigin?: string };
};

function previewPauseOrigin(pluginPreview: RsbPluginPreview, url: string): string | undefined {
  if (!pluginPreview.pauseWhenHidden) return undefined;
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

function matchesPluginPreview(
  tab: ReturnType<typeof getBucket>['tabs'][number],
  pluginPreview: RsbPluginPreview,
): boolean {
  if (tab.kind !== 'web-browser' || !tab.state || typeof tab.state !== 'object') return false;
  const { pluginPreview: identity } = tab.state as PluginPreviewTabState;
  return identity?.instanceId === pluginPreview.instanceId &&
    identity.dataOwnerId === pluginPreview.ownerStamp.dataOwnerId;
}

export async function updatePluginPreviewBrowserTab(
  tabId: string,
  { sessionId, url, pluginPreview }: SidebarTabPluginPreviewNavigation,
  isCurrent: () => boolean,
): Promise<void> {
  const canNavigate = () => isCurrent() && isDataOwnerPushStampCurrent(pluginPreview.ownerStamp) && isTabHostedHere(tabId);
  if (!canNavigate()) return;
  const tab = getBucket(sessionId).tabs.find((item) => item.id === tabId);
  if (!tab || !matchesPluginPreview(tab, pluginPreview)) return;
  const state = tab.state as PluginPreviewTabState;
  const currentSlot = state.pluginPreview?.slot;
  if (typeof currentSlot === 'string' && currentSlot !== pluginPreview.slot) return;
  const previousUrl = state.url ?? '';
  const shownUrl = pluginPreview.pageUrl ?? url;
  const urlChanged = (previewUrlKey(previousUrl) ?? previousUrl) !== (previewUrlKey(shownUrl) ?? shownUrl);
  if (!pluginPreview.slot && urlChanged) return;
  const pauseOrigin = previewPauseOrigin(pluginPreview, url);
  const needsIdentityUpdate = Boolean(pluginPreview.slot && currentSlot !== pluginPreview.slot) ||
    state.pluginPreview?.pauseOrigin !== pauseOrigin;
  const needsWrite = urlChanged || needsIdentityUpdate;
  const navigation = urlChanged || pluginPreview.reload
    ? queueBrowserTabNavigation(tabId, urlChanged ? url : previousUrl, { reloadIfSame: pluginPreview.reload, deferred: needsWrite })
    : undefined;
  if (!needsWrite) return;
  try {
    await patchTabState(sessionId, tabId, (current) => ({
      ...(current as PluginPreviewTabState),
      ...(urlChanged ? { url, title: '', favicon: null, isAudible: false } : {}),
      pluginPreview: {
        instanceId: pluginPreview.instanceId,
        dataOwnerId: pluginPreview.ownerStamp.dataOwnerId,
        slot: pluginPreview.slot,
        ...(pauseOrigin ? { pauseOrigin } : {}),
      },
    }));
  } catch (error) {
    if (navigation && peekBrowserTabNavigation(tabId) === navigation) {
      await settleTabStateWrites(sessionId, tabId);
      const restored = getBucket(sessionId).tabs.find((item) => item.id === tabId);
      const rollbackUrl = canNavigate() ? (restored?.state as PluginPreviewTabState | undefined)?.url : undefined;
      settleBrowserTabNavigation(tabId, navigation, false, rollbackUrl);
    }
    throw error;
  }
  if (navigation) settleBrowserTabNavigation(tabId, navigation, canNavigate());
}

export async function openUrlInSidebarBrowser(
  sessionId: string,
  url: string,
  options: OpenUrlInSidebarBrowserOptions = {},
): Promise<SidebarBrowserOpenResult> {
  const { pluginPreview } = options;
  const isCurrent = () => canOpenBrowserTab(options);
  if (!isCurrent()) return 'stale-context';
  const selectionCurrent = captureSidebarSelection();
  const canReveal = () => selectionCurrent() && (options.isRevealCurrent?.() ?? true);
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
  const pauseOrigin = pluginPreview && previewPauseOrigin(pluginPreview, url);
  const pluginIdentity = pluginPreview && {
    instanceId: pluginPreview.instanceId,
    dataOwnerId: pluginPreview.ownerStamp.dataOwnerId,
    ...(pluginPreview.slot ? { slot: pluginPreview.slot } : {}),
    ...(pauseOrigin ? { pauseOrigin } : {}),
  };
  const slotKey = pluginPreview?.slot;
  const urlKey = !slotKey && pluginPreview?.reuseExisting ? previewUrlKey(pluginPreview.pageUrl ?? url) : undefined;
  if (pluginPreview && (slotKey || urlKey)) {
    await ensureSidebarTabWindowsStateReady();
    if (!isCurrent()) return 'stale-context';
    const conflictingTabIds = new Set<string>();
    while (true) {
      const bucket = getBucket(hostSessionId);
      const windows = getSidebarTabWindowsState();
      const previews = bucket.tabs.filter((tab) => !conflictingTabIds.has(tab.id) && matchesPluginPreview(tab, pluginPreview));
      const getPreviewState = (tab: (typeof previews)[number]) => tab.state as PluginPreviewTabState;
      const getSlot = (tab: (typeof previews)[number]) => {
        const window = windows[tab.id];
        const claim = window?.previewSlot;
        if (window?.sessionId === hostSessionId && claim?.instanceId === pluginPreview.instanceId &&
            isDataOwnerPushStampCurrent(claim.ownerStamp)) return claim.slot;
        return getPreviewState(tab).pluginPreview?.slot;
      };
      const legacy = previews.filter((tab) => typeof getSlot(tab) !== 'string');
      const match = slotKey
        ? previews.find((tab) => getSlot(tab) === slotKey) ?? legacy.at(-1)
        : legacy.find((tab) => {
          const candidateUrl = getPreviewState(tab).url;
          return typeof candidateUrl === 'string' && previewUrlKey(candidateUrl) === urlKey;
        });
      if (!match) break;

      const handoff = getPendingTabHandoff(match.id);
      if (handoff) {
        await Promise.allSettled([handoff]);
        if (!isCurrent()) return 'stale-context';
        continue;
      }
      if (!isTabHostedHere(match.id)) {
        const routed = await window.electronAPI.sidebarTabWindow.focus(match.id, {
          userInitiated: false,
          statePatch: { pluginPreviewNavigation: { sessionId: hostSessionId, url, pluginPreview } },
        });
        if (!isCurrent()) return 'stale-context';
        if (routed === 'preview-slot-conflict') {
          conflictingTabIds.add(match.id);
          continue;
        }
        if (routed !== true) return 'stale-context';
        if (!slotKey && !pluginPreview.reload) {
          requestRightSidebarVisibility('open', { sessionId: hostSessionId, userInitiated });
        }
        return 'routed';
      }
      await updatePluginPreviewBrowserTab(match.id, { sessionId: hostSessionId, url, pluginPreview }, isCurrent);
      if (!isCurrent()) return 'stale-context';
      await setActiveTab(hostSessionId, match.id, { userInitiated: false });
      if (!isCurrent()) return 'stale-context';
      if (canReveal()) requestRevealSessionTab(hostSessionId, match.id);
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
  if (canReveal()) requestRevealSessionTab(hostSessionId, tab.id);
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
