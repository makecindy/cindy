import { useCallback, useEffect, useRef, useState } from 'react';
import type { WebviewTag } from 'electron';

import { selectPersistableFavicon } from '../../../../shared/faviconPersistence';
import { browserWebviewPool } from '../lib/browserWebviewPool';
import {
  consumePendingKillCause,
  reportRsbBrowserTab,
  subscribeTabResourceEvent,
} from '../lib/rsbBrowserBridge';

export const BROWSER_NAVIGATION_FUSE_LIMIT = 12;
export const BROWSER_NAVIGATION_FUSE_WINDOW_MS = 2_000;

function normalizeNavigationUrl(url: string): string {
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
}

function isSameNavigationUrl(a: string, b: string): boolean {
  return normalizeNavigationUrl(a) === normalizeNavigationUrl(b);
}

export interface UseBrowserWebviewResult {
  wrapper: HTMLDivElement | null;
  webview: WebviewTag | null;
  url: string;
  title: string;
  favicon: string | null;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  isAudible: boolean;
  crash: { reason: string; cause?: 'resource-memory' | 'resource-cpu' } | null;
  resourceAlert: { cpuPercent: number } | null;

  navigate: (url: string) => void;
  reload: () => void;
  goBack: () => void;
  goForward: () => void;
  stop: () => void;
  dismissResourceAlert: () => void;
}

export function useBrowserWebview(
  tabId: string,
  sessionId?: string,
  visible?: boolean,
  enabled = true,
): UseBrowserWebviewResult {
  const [wrapper, setWrapper] = useState<HTMLDivElement | null>(null);
  const [url, setUrl] = useState('');
  const [title, setTitle] = useState('');
  const [favicon, setFavicon] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const [isAudible, setIsAudible] = useState(false);
  const [crash, setCrash] = useState<{ reason: string; cause?: 'resource-memory' | 'resource-cpu' } | null>(
    null,
  );
  const [resourceAlert, setResourceAlert] = useState<{ cpuPercent: number } | null>(null);
  const webviewRef = useRef<WebviewTag | null>(null);
  const urlRef = useRef('');
  const suppressStaleUrlRef = useRef<{ targetUrl: string; staleUrl: string } | null>(null);
  const navigationAttemptsRef = useRef<number[]>([]);
  const navigationFuseTrippedRef = useRef(false);
  const crashRef = useRef(crash);
  crashRef.current = crash;
  const [entryEpoch, setEntryEpoch] = useState(0);
  const visibleRef = useRef(visible === true);
  visibleRef.current = visible === true;

  useEffect(() => {
    if (!enabled) return;
    const retryAdmission = () => {
      if (visibleRef.current && !browserWebviewPool.peek(tabId) && browserWebviewPool.canAcquire()) setEntryEpoch((e) => e + 1);
    };
    const unsubAdmission = browserWebviewPool.onAdmissionChange(retryAdmission);
    const unsubRelease = browserWebviewPool.onRelease((releasedTabId) => {
      if (releasedTabId !== tabId) return;
      setWrapper(null);
      if (visibleRef.current) {
        setEntryEpoch((e) => e + 1);
      }
    });
    const unsubEntryCreated = browserWebviewPool.onEntryCreated((createdTabId) => {
      if (createdTabId !== tabId || visibleRef.current) return;
      setEntryEpoch((e) => e + 1);
    });
    return () => {
      unsubAdmission();
      unsubRelease();
      unsubEntryCreated();
    };
  }, [enabled, tabId]);

  const setObservedUrl = useCallback((nextUrl: string) => {
    const suppress = suppressStaleUrlRef.current;
    if (suppress) {
      if (
        isSameNavigationUrl(nextUrl, suppress.staleUrl) &&
        !isSameNavigationUrl(nextUrl, suppress.targetUrl)
      ) {
        suppressStaleUrlRef.current = null;
        return false;
      }
      suppressStaleUrlRef.current = null;
    }
    urlRef.current = nextUrl;
    setUrl(nextUrl);
    return true;
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const existing = browserWebviewPool.peek(tabId);
    if (!existing && visible !== true) return;
    let entry = existing;
    try { if (visible === true) entry = browserWebviewPool.acquire(tabId); }
    catch { setCrash({ reason: 'capacity-protected' }); return; }
    if (crashRef.current?.reason === 'capacity-protected') setCrash(null);
    if (!entry) return;
    const releaseVisibility = visible === true ? browserWebviewPool.protectVisible(tabId) : () => undefined;
    const observingNewWebview = webviewRef.current !== entry.webview;
    if (observingNewWebview) {
      navigationAttemptsRef.current = [];
      navigationFuseTrippedRef.current = false;
    }
    if (webviewRef.current && observingNewWebview) {
      urlRef.current = '';
      suppressStaleUrlRef.current = null;
      setUrl('');
      setTitle('');
      setFavicon(null);
      setIsLoading(false);
      setCanGoBack(false);
      setCanGoForward(false);
      setIsAudible(false);
      crashRef.current = null;
      setCrash(null);
      setResourceAlert(null);
    }
    webviewRef.current = entry.webview;
    setWrapper(entry.wrapper);

    if (observingNewWebview && entry.guestFailure) {
      const cause = entry.guestFailure.kind === 'render-process-gone'
        ? consumePendingKillCause(tabId)
        : null;
      const restored = {
        reason: entry.guestFailure.reason,
        ...(cause === 'memory' ? { cause: 'resource-memory' as const } : cause === 'cpu' ? { cause: 'resource-cpu' as const } : {}),
      };
      crashRef.current = restored;
      setCrash(restored);
    }

    const refreshNav = () => {
      try {
        setCanGoBack(entry.webview.canGoBack());
        setCanGoForward(entry.webview.canGoForward());
      } catch {
      }
    };

    const onTitle = (e: Electron.PageTitleUpdatedEvent) => setTitle(e.title);
    const onFavicon = (e: Electron.PageFaviconUpdatedEvent) => {
      setFavicon(selectPersistableFavicon(e.favicons));
    };
    const onDidNavigate = (e: Electron.DidNavigateEvent) => {
      const previousUrl = urlRef.current;
      const accepted = setObservedUrl(e.url);
      if (accepted && previousUrl && !isSameNavigationUrl(previousUrl, e.url)) {
        setFavicon('');
      }
      refreshNav();
    };
    const onDidNavigateInPage = (e: Electron.DidNavigateInPageEvent) => {
      if (e.isMainFrame) setObservedUrl(e.url);
      refreshNav();
    };
    const onStartLoading = () => {
      setIsLoading(true);
      setCrash((prev) => (prev?.reason === 'navigation-loop' ? prev : null));
      setResourceAlert(null);
    };
    const onStopLoading = () => {
      setIsLoading(false);
      refreshNav();
    };
    const onDomReady = () => {
      refreshNav();
      if (!sessionId) return;
      try {
        const webContentsId = entry.webview.getWebContentsId();
        void reportRsbBrowserTab({ sessionId, tabId, webContentsId });
      } catch {
      }
    };
    const onDidAttach = () => {
      if (!sessionId) return;
      try {
        const webContentsId = entry.webview.getWebContentsId();
        void reportRsbBrowserTab({ sessionId, tabId, webContentsId });
      } catch {
      }
    };
    const onFailLoad = (e: Electron.DidFailLoadEvent) => {
      if (e.errorCode === -3) {
        const suppress = suppressStaleUrlRef.current;
        if (suppress) {
          suppressStaleUrlRef.current = null;
          try {
            const currentUrl = entry.webview.getURL?.();
            if (currentUrl) setObservedUrl(currentUrl);
          } catch {
            setObservedUrl(suppress.staleUrl);
          }
        }
        setIsLoading(false);
        refreshNav();
        return;
      }
      setIsLoading(false);
      refreshNav();
    };
    const onRedirect = () => undefined;
    const onAudioState = (e: Event) => {
      const audible = (e as unknown as { audible?: boolean }).audible;
      setIsAudible(audible === true);
    };
    const onRenderProcessGone = (e: Electron.RenderProcessGoneEvent) => {
      setIsLoading(false);
      setIsAudible(false);
      setResourceAlert(null);
      const cause = consumePendingKillCause(tabId);
      const next = {
        reason: e.details.reason,
        ...(cause === 'memory' ? { cause: 'resource-memory' as const } : cause === 'cpu' ? { cause: 'resource-cpu' as const } : {}),
      };
      crashRef.current = next;
      setCrash(next);
    };
    const onUnresponsive = () => setCrash({ reason: 'unresponsive' });
    const onResponsive = () => {
      setCrash((prev) => (prev?.reason === 'unresponsive' ? null : prev));
    };

    entry.webview.addEventListener('page-title-updated', onTitle);
    entry.webview.addEventListener('page-favicon-updated', onFavicon);
    entry.webview.addEventListener('did-navigate', onDidNavigate);
    entry.webview.addEventListener('did-navigate-in-page', onDidNavigateInPage);
    entry.webview.addEventListener('did-redirect-navigation', onRedirect);
    entry.webview.addEventListener('did-start-loading', onStartLoading);
    entry.webview.addEventListener('did-stop-loading', onStopLoading);
    entry.webview.addEventListener('did-attach', onDidAttach);
    entry.webview.addEventListener('dom-ready', onDomReady);
    entry.webview.addEventListener('did-fail-load', onFailLoad);
    entry.webview.addEventListener('audio-state-changed', onAudioState);
    entry.webview.addEventListener('render-process-gone', onRenderProcessGone);
    entry.webview.addEventListener('unresponsive', onUnresponsive);
    entry.webview.addEventListener('responsive', onResponsive);

    const unsubResourceEvent = subscribeTabResourceEvent(tabId, (event) => {
      if (event.kind === 'cpu-alert') {
        setResourceAlert({ cpuPercent: event.cpuPercent });
      } else if (event.kind === 'kill-notice' && crashRef.current) {
        consumePendingKillCause(tabId);
        const upgraded = { ...crashRef.current, cause: event.cause === 'cpu' ? 'resource-cpu' as const : 'resource-memory' as const };
        crashRef.current = upgraded;
        setCrash(upgraded);
      }
    });

    try {
      const currentUrl = entry.webview.getURL?.();
      if (currentUrl) setObservedUrl(currentUrl);
    } catch {
    }
    refreshNav();

    return () => {
      entry.webview.removeEventListener('page-title-updated', onTitle);
      entry.webview.removeEventListener('page-favicon-updated', onFavicon);
      entry.webview.removeEventListener('did-navigate', onDidNavigate);
      entry.webview.removeEventListener('did-navigate-in-page', onDidNavigateInPage);
      entry.webview.removeEventListener('did-redirect-navigation', onRedirect);
      entry.webview.removeEventListener('did-start-loading', onStartLoading);
      entry.webview.removeEventListener('did-stop-loading', onStopLoading);
      entry.webview.removeEventListener('did-attach', onDidAttach);
      entry.webview.removeEventListener('dom-ready', onDomReady);
      entry.webview.removeEventListener('did-fail-load', onFailLoad);
      entry.webview.removeEventListener('audio-state-changed', onAudioState);
      entry.webview.removeEventListener('render-process-gone', onRenderProcessGone);
      entry.webview.removeEventListener('unresponsive', onUnresponsive);
      entry.webview.removeEventListener('responsive', onResponsive);
      unsubResourceEvent();
      releaseVisibility();
    };
  }, [enabled, tabId, sessionId, setObservedUrl, entryEpoch, visible]);

  const getActionWebview = useCallback(() => {
    const current = browserWebviewPool.peek(tabId)?.webview;
    return current && current === webviewRef.current ? current : null;
  }, [tabId]);

  const navigate = useCallback((nextUrl: string) => {
    const wv = getActionWebview();
    if (!wv) return;
    if (navigationFuseTrippedRef.current) return;
    const now = Date.now();
    const attempts = navigationAttemptsRef.current.filter(
      (at) => now - at < BROWSER_NAVIGATION_FUSE_WINDOW_MS,
    );
    if (attempts.length >= BROWSER_NAVIGATION_FUSE_LIMIT) {
      navigationAttemptsRef.current = [];
      navigationFuseTrippedRef.current = true;
      suppressStaleUrlRef.current = null;
      try {
        wv?.stop();
      } catch {
      }
      setIsLoading(false);
      setCrash({ reason: 'navigation-loop' });
      return;
    }
    attempts.push(now);
    navigationAttemptsRef.current = attempts;
    let staleUrl = urlRef.current || 'about:blank';
    try {
      staleUrl = wv?.getURL?.() || staleUrl;
    } catch {
    }
    if (!isSameNavigationUrl(staleUrl, nextUrl)) {
      suppressStaleUrlRef.current = { targetUrl: nextUrl, staleUrl };
    }
    urlRef.current = nextUrl;
    setUrl(nextUrl);
    setFavicon(null);
    setIsLoading(true);
    try {
      wv.loadURL(nextUrl);
    } catch {
      wv.setAttribute('src', nextUrl);
    }
  }, [getActionWebview]);
  const reload = useCallback(() => {
    const wv = getActionWebview();
    if (!wv) return;
    navigationAttemptsRef.current = [];
    navigationFuseTrippedRef.current = false;
    setCrash(null);
    setResourceAlert(null);
    setIsLoading(true);
    try {
      wv.reload();
    } catch {
      setIsLoading(false);
    }
  }, [getActionWebview]);
  const goBack = useCallback(() => getActionWebview()?.goBack(), [getActionWebview]);
  const goForward = useCallback(() => getActionWebview()?.goForward(), [getActionWebview]);
  const stop = useCallback(() => {
    try {
      getActionWebview()?.stop();
    } catch {
    } finally {
      setIsLoading(false);
    }
  }, [getActionWebview]);
  const dismissResourceAlert = useCallback(() => setResourceAlert(null), []);
  const currentEntry = enabled ? browserWebviewPool.peek(tabId) : undefined;
  const currentWebview = currentEntry?.wrapper === wrapper ? currentEntry.webview : null;

  return {
    wrapper: enabled ? wrapper : null,
    webview: currentWebview,
    url,
    title,
    favicon,
    isLoading,
    canGoBack,
    canGoForward,
    isAudible,
    crash,
    resourceAlert,
    navigate,
    reload,
    goBack,
    goForward,
    stop,
    dismissResourceAlert,
  };
}
