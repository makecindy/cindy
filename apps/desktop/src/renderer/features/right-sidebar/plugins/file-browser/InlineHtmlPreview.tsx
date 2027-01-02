import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useBrowserWebview } from '../../hooks/useBrowserWebview';
import { useBrowserWebviewSlotSync } from '../../hooks/useBrowserWebviewSlotSync';
import { useBrowserWebviewSwipe } from '../../hooks/useBrowserWebviewSwipe';
import { SwipeNavigationIndicator } from '@/components/layout/SwipeNavigationIndicator';
import { browserWebviewPool } from '../../lib/browserWebviewPool';
import { pathToFileUrl } from '@/features/right-sidebar/lib/openInSidebarBrowser';
import { resolveSessionFileOrigin } from '@/lib/sessionFileOrigin';
import { toOsAbsolutePath } from '@/features/cc-agent/workdir-browse/lib/fileMeta';
import { useLocalHtmlAutoReload } from '../web-browser/useLocalHtmlAutoReload';
import { useHiddenPageAudioMute } from '../web-browser/useHiddenPageAudioMute';
import { closeTab } from '../../store';
import { isTabPinned } from '../../tabPins';
import { isSidebarTabWindow } from '@/lib/sidebarTabWindow';
import { createLogger } from '@/lib/logger';
import { callWebviewSafely } from '@/lib/webviewCall';

const log = createLogger('rightSidebar.inlineHtmlPreview');

const BrowserResourceNotices = lazy(() =>
  import('../web-browser/BrowserTabBody').then(module => ({ default: module.BrowserResourceNotices })),
);

export function InlineHtmlPreview({ workdir, relPath, deviceId, remoteHostId, sessionId, tabId, active }: {
  workdir: string; relPath: string; deviceId?: string | null; remoteHostId?: string | null;
  sessionId: string; tabId: string; active: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const reloadGuest = useRef<(() => void) | null>(null);
  const editedWhileHidden = useRef(false);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [httpFailed, setHttpFailed] = useState(false);
  const { t } = useTranslation();
  const origin = useMemo(() => deviceId === undefined && !remoteHostId ? null :
    resolveSessionFileOrigin(deviceId ?? undefined, remoteHostId), [deviceId, remoteHostId]);
  const absPath = toOsAbsolutePath(workdir, relPath);
  const localUrl = origin?.kind === 'local' ? pathToFileUrl(absPath) : '';
  const browser = useBrowserWebview(tabId, undefined, active, !!origin);
  const { wrapper, webview } = browser;
  const swipeIndicator = useBrowserWebviewSwipe({
    webview,
    enabled: active,
    canGoBack: browser.canGoBack,
    canGoForward: browser.canGoForward,
    goBack: browser.goBack,
    goForward: browser.goForward,
  });
  useBrowserWebviewSlotSync(tabId, wrapper, host, active);
  useLayoutEffect(() => {
    if (!wrapper) return;
    return () => {
      if (browserWebviewPool.peek(tabId)?.wrapper === wrapper) browserWebviewPool.release(tabId);
    };
  }, [wrapper, tabId]);
  useHiddenPageAudioMute(webview, active);
  useLocalHtmlAutoReload({
    sessionId, workdir, url: localUrl, enabled: !!webview && !!localUrl,
    reload: () => {
      if (active) reloadGuest.current?.();
      else editedWhileHidden.current = true;
    },
  });
  useEffect(() => {
    if (active && editedWhileHidden.current) {
      editedWhileHidden.current = false;
      reloadGuest.current?.();
    }
  }, [active]);
  useEffect(() => {
    if (!active || !webview) return;
    return window.electronAPI.onRsbBrowserCommand(({ command }) => {
      if (document.activeElement !== webview) return;
      if (command === 'close-tab') {
        if (isTabPinned(sessionId, tabId)) return;
        void closeTab(sessionId, tabId, { recordClosed: !isSidebarTabWindow() }).catch(error => log.warn('Could not close file preview tab', error));
      } else if (command === 'reload') {
        reloadGuest.current?.();
      } else {
        callWebviewSafely(
          () => {
            if (command === 'go-back' && webview.canGoBack()) return webview.goBack();
            if (command === 'go-forward' && webview.canGoForward()) return webview.goForward();
            return undefined;
          },
          error => log.warn('Could not navigate file preview history', error),
        );
      }
    });
  }, [active, sessionId, tabId, webview]);
  useEffect(() => {
    if (!webview) return;
    let reportedId: number | undefined;
    const reportOpener = () => {
      const bridge = window.electronAPI.rsbBrowserBridge;
      if (!bridge?.reportPreviewOpener) return;
      try {
        const webContentsId = webview.getWebContentsId();
        if (reportedId === webContentsId) return;
        reportedId = webContentsId;
        void bridge.reportPreviewOpener({ sessionId, tabId, webContentsId, visible: active }).catch(error => {
          if (reportedId === webContentsId) reportedId = undefined;
          log.warn('File preview opener report failed', error);
        });
      } catch {
      }
    };
    webview.addEventListener('did-attach', reportOpener);
    webview.addEventListener('dom-ready', reportOpener);
    reportOpener();
    return () => {
      webview.removeEventListener('did-attach', reportOpener);
      webview.removeEventListener('dom-ready', reportOpener);
    };
  }, [webview, sessionId, tabId, active]);
  useEffect(() => {
    setStatus('loading');
    setHttpFailed(false);
    if (!webview || !origin) return;
    const requestId = crypto.randomUUID();
    let disposed = false;
    let previewOrigin: string | undefined;
    const guest = webview;
    guest.setAttribute('title', relPath);
    let canReload = false;
    let pendingReload = false;
    const triggerReload = () => {
      if (disposed || guest.isConnected === false) return;
      callWebviewSafely(
        () => guest.reload(),
        error => log.warn('Could not reload file preview', error),
      );
    };
    reloadGuest.current = () => {
      if (canReload) triggerReload();
      else pendingReload = true;
    };
    const finishLoad = (result: 'ready' | 'failed') => {
      if (disposed) return;
      canReload = true;
      setStatus(result);
      if (pendingReload) {
        pendingReload = false;
        triggerReload();
      }
    };
    const ready = () => finishLoad('ready');
    const failed = (event: Event) => {
      const failure = event as Electron.DidFailLoadEvent;
      if (failure.isMainFrame && failure.errorCode !== -3) finishLoad('failed');
    };
    const navigated = (event: Event) => {
      const navigation = event as Electron.DidFrameNavigateEvent;
      if (disposed || !previewOrigin || !navigation.isMainFrame) return;
      setHttpFailed(navigation.httpResponseCode >= 400 && new URL(navigation.url).origin === previewOrigin);
    };
    guest.addEventListener('did-finish-load', ready);
    guest.addEventListener('did-fail-load', failed);
    guest.addEventListener('did-frame-navigate', navigated);
    void (async () => {
      const url = origin.kind === 'local' ? localUrl :
        (await window.electronAPI.fileBrowser.previewHtml({ origin, absPath, workdir, requestId })).url;
      if (disposed) return;
      if (origin.kind !== 'local') previewOrigin = new URL(url).origin;
      guest.setAttribute('src', url);
    })().catch(() => { if (!disposed) setStatus('failed'); });
    return () => {
      disposed = true;
      editedWhileHidden.current = false;
      reloadGuest.current = null;
      guest.removeEventListener('did-finish-load', ready);
      guest.removeEventListener('did-fail-load', failed);
      guest.removeEventListener('did-frame-navigate', navigated);
      if (origin.kind !== 'local') void window.electronAPI.fileBrowser.cancelHtmlPreview(requestId).catch(() => {});
    };
  }, [absPath, localUrl, origin, relPath, sessionId, tabId, webview, workdir]);
  const shown = httpFailed ? 'failed' : status;
  return <div className="relative min-h-0 flex-1" data-swipe-nav-ignore="">
    <div ref={host} className="absolute inset-0" data-browser-tab-slot={tabId} />
    <SwipeNavigationIndicator state={swipeIndicator} scope="local" />
    {!browser.crash && shown !== 'ready' && <div role="status" className="absolute inset-0 z-raised grid place-items-center bg-content-area p-3 text-sm text-muted-foreground">
      {t(shown === 'failed' ? 'ccAgent.common.openFailed' : 'ccAgent.workdirBrowse.treeLoading')}
    </div>}
    {(browser.crash || browser.resourceAlert) && (
      <Suspense fallback={null}>
        <BrowserResourceNotices
          tabId={tabId}
          tabVisible={active}
          crash={browser.crash}
          resourceAlert={browser.resourceAlert}
          dismissResourceAlert={browser.dismissResourceAlert}
          onRecover={() => {
            const src = webview?.getAttribute('src');
            if (browser.crash?.reason === 'unresponsive' || browser.crash?.reason === 'navigation-loop') browser.reload();
            else if (src) browser.navigate(src);
          }}
        />
      </Suspense>
    )}
  </div>;
}
