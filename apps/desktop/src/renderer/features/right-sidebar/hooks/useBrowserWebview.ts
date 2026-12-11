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

function readGuestUrl(webview: WebviewTag | null): string {
  try {
    return webview?.getURL?.() || '';
  } catch {
    return '';
  }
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
  const displayedUrlRef = useRef('');
  const committedUrlRef = useRef('');
  const navigationAttemptsRef = useRef<number[]>([]);
  const navigationFuseTrippedRef = useRef(false);
  const crashRef = useRef(crash);
  crashRef.current = crash;
  const [entryEpoch, setEntryEpoch] = useState(0);
  const tabIdRef = useRef(tabId);
  tabIdRef.current = tabId;
  const mountedRef = useRef(true);
  const navigationSeqRef = useRef(0);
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

  const displayUrl = useCallback((nextUrl: string) => {
    displayedUrlRef.current = nextUrl;
    setUrl(nextUrl);
  }, []);

  const publishCommittedUrl = useCallback((nextUrl: string) => {
    committedUrlRef.current = nextUrl;
    displayUrl(nextUrl);
  }, [displayUrl]);

  const reconcileGuestUrl = useCallback((webview: WebviewTag | null) => {
    const committedUrl = readGuestUrl(webview) || committedUrlRef.current;
    if (committedUrl) publishCommittedUrl(committedUrl);
  }, [publishCommittedUrl]);

  const interruptNavigation = useCallback(() => {
    const navSeq = ++navigationSeqRef.current;
    const current = webviewRef.current;
    const webview = current && isWebviewLive(current) ? current : null;
    reconcileGuestUrl(webview);
    return { navSeq, webview };
  }, [isWebviewLive, reconcileGuestUrl]);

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
      publishCommittedUrl('');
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
    const observeGuestCommit = (reportedUrl: string) => {
      if (!isWebviewLive(entry.webview) || isSameNavigationUrl(reportedUrl, committedUrlRef.current)) {
        return false;
      }
      const committedUrl = readGuestUrl(entry.webview);
      if (!committedUrl || !isSameNavigationUrl(committedUrl, reportedUrl)) return false;
      publishCommittedUrl(committedUrl);
      return true;
    };
    const onDidNavigate = (e: Electron.DidNavigateEvent) => {
      const previousUrl = displayedUrlRef.current;
      if (observeGuestCommit(e.url) && previousUrl && !isSameNavigationUrl(previousUrl, e.url)) {
        setFavicon('');
      }
      refreshNav();
    };
    const onDidNavigateInPage = (e: Electron.DidNavigateInPageEvent) => {
      if (e.isMainFrame) observeGuestCommit(e.url);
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
    entry.webview.addEventListener('did-start-loading', onStartLoading);
    entry.webview.addEventListener('did-stop-loading', onStopLoading);
    entry.webview.addEventListener('did-attach', onDidAttach);
    entry.webview.addEventListener('dom-ready', onDomReady);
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

    const currentUrl = readGuestUrl(entry.webview);
    if (currentUrl && currentUrl !== committedUrlRef.current) publishCommittedUrl(currentUrl);
    refreshNav();

    return () => {
      entry.webview.removeEventListener('page-title-updated', onTitle);
      entry.webview.removeEventListener('page-favicon-updated', onFavicon);
      entry.webview.removeEventListener('did-navigate', onDidNavigate);
      entry.webview.removeEventListener('did-navigate-in-page', onDidNavigateInPage);
      entry.webview.removeEventListener('did-start-loading', onStartLoading);
      entry.webview.removeEventListener('did-stop-loading', onStopLoading);
      entry.webview.removeEventListener('did-attach', onDidAttach);
      entry.webview.removeEventListener('dom-ready', onDomReady);
      entry.webview.removeEventListener('audio-state-changed', onAudioState);
      entry.webview.removeEventListener('render-process-gone', onRenderProcessGone);
      entry.webview.removeEventListener('unresponsive', onUnresponsive);
      entry.webview.removeEventListener('responsive', onResponsive);
      unsubResourceEvent();
    };
  }, [enabled, tabId, sessionId, publishCommittedUrl, entryEpoch, visible, isWebviewLive]);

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
      const { webview } = interruptNavigation();
      if (webview) {
        callWebviewSafely(() => webview.stop());
      }
      setIsLoading(false);
      setCrash({ reason: 'navigation-loop' });
      return;
    }
    attempts.push(now);
    navigationAttemptsRef.current = attempts;
    const liveWebview = wv && isWebviewLive(wv) ? wv : null;
    const committedUrl = readGuestUrl(liveWebview);
    if (committedUrl) committedUrlRef.current = committedUrl;
    displayUrl(nextUrl);
    setFavicon(null);
    const navSeq = ++navigationSeqRef.current;
    if (!liveWebview) {
      setIsLoading(false);
      return;
    }
    setIsLoading(true);
    const isCurrentLoad = () =>
      mountedRef.current && navigationSeqRef.current === navSeq && webviewRef.current === liveWebview;
    const onLoadRejected = (reason: unknown, synchronous = false) => {
      if (!isCurrentLoad()) return;
      setIsLoading(false);
      if (!isWebviewLive(liveWebview)) return;
      if (extractWebviewErrorMessage(reason).includes('ERR_ABORTED (-3)')) {
        reconcileGuestUrl(liveWebview);
      } else if (
        isSameNavigationUrl(displayedUrlRef.current, nextUrl) &&
        (synchronous || shouldFallbackToSrc(liveWebview, reason))
      ) {
        callWebviewSafely(() => liveWebview.setAttribute('src', nextUrl));
      }
    };
    try {
      const pending = liveWebview.loadURL(nextUrl);
      if (isPromiseLike(pending)) {
        void Promise.resolve(pending).then(() => {
          if (!isCurrentLoad() || !isWebviewLive(liveWebview)) return;
          const committedUrl = readGuestUrl(liveWebview);
          if (committedUrl) publishCommittedUrl(committedUrl);
        }, onLoadRejected);
      }
    } catch (reason) {
      onLoadRejected(reason, true);
    }
  }, [displayUrl, interruptNavigation, isWebviewLive, publishCommittedUrl, reconcileGuestUrl]);
  const reload = useCallback(() => {
    navigationAttemptsRef.current = [];
    navigationFuseTrippedRef.current = false;
    setCrash(null);
    setResourceAlert(null);
    const { navSeq, webview: wv } = interruptNavigation();
    if (!wv) {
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
  }, [interruptNavigation]);
  const goBack = useCallback(() => {
    const { webview } = interruptNavigation();
    if (webview) callWebviewSafely(() => webview.goBack());
  }, [interruptNavigation]);
  const goForward = useCallback(() => {
    const { webview } = interruptNavigation();
    if (webview) callWebviewSafely(() => webview.goForward());
  }, [interruptNavigation]);
  const stop = useCallback(() => {
    const { webview: wv } = interruptNavigation();
    if (wv) {
      callWebviewSafely(() => wv.stop());
    }
    setIsLoading(false);
  }, [interruptNavigation]);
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
