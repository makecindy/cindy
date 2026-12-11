import { useCallback, useEffect, useRef, useState } from 'react';
import type { WebviewTag } from 'electron';

import { selectPersistableFavicon } from '../../../../shared/faviconPersistence';
import {
  callWebviewSafely,
  extractWebviewErrorMessage,
  isPromiseLike,
  isUnattachedOrInvalidGuestError,
  parseInvalidGuestInstanceId,
} from '@/lib/webviewCall';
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

function shouldFallbackToSrc(wv: WebviewTag, reason: unknown): boolean {
  if (!isUnattachedOrInvalidGuestError(reason)) return false;
  const failedGuestId = parseInvalidGuestInstanceId(reason);
  if (failedGuestId !== null && typeof wv.getWebContentsId === 'function') {
    try {
      if (wv.getWebContentsId() === failedGuestId) return false;
    } catch {
    }
  }
  return true;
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
  crash: { reason: string; cause?: 'resource-memory' } | null;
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
  const [crash, setCrash] = useState<{ reason: string; cause?: 'resource-memory' } | null>(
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
  const tabIdRef = useRef(tabId);
  tabIdRef.current = tabId;
  const mountedRef = useRef(true);
  const navigationSeqRef = useRef(0);
  const pendingLoadSeqRef = useRef<number | null>(null);
  const visibleRef = useRef(visible === true);
  visibleRef.current = visible === true;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      navigationSeqRef.current += 1;
    };
  }, []);

  const isWebviewLive = useCallback((wv: WebviewTag): boolean => {
    if (wv.isConnected === false) return false;
    const pooled = browserWebviewPool.peek(tabIdRef.current);
    return pooled?.webview === wv;
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const unsubRelease = browserWebviewPool.onRelease((releasedTabId) => {
      if (releasedTabId !== tabId) return;
      navigationSeqRef.current += 1;
      setWrapper(null);
      setIsLoading(false);
      if (visibleRef.current) {
        setEntryEpoch((e) => e + 1);
      }
    });
    const unsubEntryCreated = browserWebviewPool.onEntryCreated((createdTabId) => {
      if (createdTabId !== tabId || visibleRef.current) return;
      setEntryEpoch((e) => e + 1);
    });
    return () => {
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
        if (pendingLoadSeqRef.current !== navigationSeqRef.current) suppressStaleUrlRef.current = null;
        return false;
      }
      suppressStaleUrlRef.current = null;
    }
    urlRef.current = nextUrl;
    setUrl(nextUrl);
    return true;
  }, []);

  const syncGuestUrl = useCallback((wv: WebviewTag, fallbackUrl?: string) => {
    suppressStaleUrlRef.current = null;
    let currentUrl: string | undefined;
    try {
      currentUrl = wv.getURL?.();
    } catch {
    }
    const observedUrl = currentUrl || fallbackUrl;
    if (observedUrl) setObservedUrl(observedUrl);
  }, [setObservedUrl]);

  useEffect(() => {
    if (!enabled) {
      navigationSeqRef.current += 1;
      return;
    }
    const existing = browserWebviewPool.peek(tabId);
    if (!existing && visible !== true) return;
    const entry = visible === true ? browserWebviewPool.acquire(tabId) : existing;
    if (!entry) return;
    const observingNewWebview = webviewRef.current !== entry.webview;
    if (observingNewWebview) {
      navigationSeqRef.current += 1;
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
        ...(cause === 'memory' ? { cause: 'resource-memory' as const } : {}),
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
      if (e.isMainFrame === false || pendingLoadSeqRef.current === navigationSeqRef.current) return;
      const suppress = suppressStaleUrlRef.current;
      if (e.errorCode === -3 && suppress) syncGuestUrl(entry.webview, suppress.staleUrl);
      setIsLoading(false);
      refreshNav();
    };
    const onRedirect = () => undefined;
    const onAudioState = (e: Event) => {
      const audible = (e as unknown as { audible?: boolean }).audible;
      setIsAudible(audible === true);
    };
    const onRenderProcessGone = (e: Electron.RenderProcessGoneEvent) => {
      navigationSeqRef.current += 1;
      setIsLoading(false);
      setIsAudible(false);
      setResourceAlert(null);
      const cause = consumePendingKillCause(tabId);
      const next = {
        reason: e.details.reason,
        ...(cause === 'memory' ? { cause: 'resource-memory' as const } : {}),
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
        const upgraded = { ...crashRef.current, cause: 'resource-memory' as const };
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
    };
  }, [enabled, tabId, sessionId, setObservedUrl, syncGuestUrl, entryEpoch, visible]);

  const navigate = useCallback((nextUrl: string) => {
    const wv = webviewRef.current;
    if (navigationFuseTrippedRef.current) return;
    const now = Date.now();
    const attempts = navigationAttemptsRef.current.filter(
      (at) => now - at < BROWSER_NAVIGATION_FUSE_WINDOW_MS,
    );
    if (attempts.length >= BROWSER_NAVIGATION_FUSE_LIMIT) {
      navigationAttemptsRef.current = [];
      navigationFuseTrippedRef.current = true;
      navigationSeqRef.current += 1;
      suppressStaleUrlRef.current = null;
      if (wv && isWebviewLive(wv)) {
        callWebviewSafely(() => wv.stop());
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
    suppressStaleUrlRef.current = isSameNavigationUrl(staleUrl, nextUrl)
      ? null
      : { targetUrl: nextUrl, staleUrl };
    urlRef.current = nextUrl;
    setUrl(nextUrl);
    setFavicon(null);
    const navSeq = ++navigationSeqRef.current;
    if (!wv || !isWebviewLive(wv)) {
      setIsLoading(false);
      return;
    }
    setIsLoading(true);
    pendingLoadSeqRef.current = navSeq;
    const settleLoad = (): boolean => {
      if (pendingLoadSeqRef.current !== navSeq) return false;
      pendingLoadSeqRef.current = null;
      return mountedRef.current && navigationSeqRef.current === navSeq && webviewRef.current === wv;
    };
    const onLoadRejected = (reason: unknown, synchronous = false) => {
      if (!settleLoad()) return;
      setIsLoading(false);
      if (!isWebviewLive(wv)) return;
      if (extractWebviewErrorMessage(reason).includes('ERR_ABORTED (-3)')) {
        syncGuestUrl(wv, suppressStaleUrlRef.current?.staleUrl);
      } else if (
        isSameNavigationUrl(urlRef.current, nextUrl) &&
        (synchronous || shouldFallbackToSrc(wv, reason))
      ) {
        callWebviewSafely(() => wv.setAttribute('src', nextUrl));
      }
    };
    try {
      const pending = wv.loadURL(nextUrl);
      if (isPromiseLike(pending)) {
        void Promise.resolve(pending).then(() => {
          if (settleLoad() && suppressStaleUrlRef.current && isWebviewLive(wv)) syncGuestUrl(wv);
        }, onLoadRejected);
      } else {
        settleLoad();
      }
    } catch (reason) {
      onLoadRejected(reason, true);
    }
  }, [isWebviewLive, syncGuestUrl]);
  const reload = useCallback(() => {
    navigationAttemptsRef.current = [];
    navigationFuseTrippedRef.current = false;
    setCrash(null);
    setResourceAlert(null);
    const navSeq = ++navigationSeqRef.current;
    const wv = webviewRef.current;
    if (!wv || !isWebviewLive(wv)) {
      setIsLoading(false);
      return;
    }
    setIsLoading(true);
    callWebviewSafely(
      () => wv.reload(),
      () => {
        if (mountedRef.current && navigationSeqRef.current === navSeq && webviewRef.current === wv) {
          setIsLoading(false);
        }
      },
    );
  }, [isWebviewLive]);
  const goBack = useCallback(() => {
    const wv = webviewRef.current;
    if (!wv || !isWebviewLive(wv)) return;
    callWebviewSafely(() => wv.goBack());
  }, [isWebviewLive]);
  const goForward = useCallback(() => {
    const wv = webviewRef.current;
    if (!wv || !isWebviewLive(wv)) return;
    callWebviewSafely(() => wv.goForward());
  }, [isWebviewLive]);
  const stop = useCallback(() => {
    navigationSeqRef.current += 1;
    const wv = webviewRef.current;
    if (wv && isWebviewLive(wv)) {
      callWebviewSafely(() => wv.stop());
    }
    setIsLoading(false);
  }, [isWebviewLive]);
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
