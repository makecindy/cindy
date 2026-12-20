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
import { cancelBrowserTabNavigation } from '../lib/browserTabNavigation';
import {
  consumePendingKillCause,
  reportRsbBrowserTab,
  subscribeTabResourceEvent,
} from '../lib/rsbBrowserBridge';

export const BROWSER_NAVIGATION_FUSE_LIMIT = 12;
export const BROWSER_NAVIGATION_FUSE_WINDOW_MS = 2_000;

type PendingNavigation = { kind: 'load'; url: string } | { kind: 'reload' };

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
  crash: { reason: string; cause?: 'resource-memory' | 'resource-cpu' } | null;
  resourceAlert: { cpuPercent: number } | null;

  navigate: (url: string) => void;
  reload: () => void;
  reuseNavigation: (url: string, reloadIfSame: boolean) => boolean;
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
  const displayedUrlRef = useRef('');
  const committedUrlRef = useRef('');
  const navigationAttemptsRef = useRef<number[]>([]);
  const navigationFuseTrippedRef = useRef(false);
  const crashRef = useRef(crash);
  crashRef.current = crash;
  const [entryEpoch, setEntryEpoch] = useState(0);
  const tabIdRef = useRef(tabId);
  tabIdRef.current = tabId;
  const pendingNavigation = useRef<PendingNavigation | null>(null);
  const visibleRef = useRef(visible === true);
  visibleRef.current = visible === true;

  const beginNavigation = useCallback((operation: PendingNavigation) => {
    pendingNavigation.current = operation;
    setIsLoading(true);
    return operation;
  }, []);

  const finishNavigation = useCallback((operation?: PendingNavigation) => {
    if (operation && pendingNavigation.current !== operation) return false;
    pendingNavigation.current = null;
    setIsLoading(false);
    return true;
  }, []);

  const isWebviewLive = useCallback((wv: WebviewTag): boolean => {
    if (wv.isConnected === false) return false;
    const pooled = browserWebviewPool.peek(tabIdRef.current);
    return pooled?.webview === wv;
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const retryAdmission = () => {
      if (visibleRef.current && !browserWebviewPool.peek(tabId) && browserWebviewPool.canAcquire()) setEntryEpoch((e) => e + 1);
    };
    const unsubAdmission = browserWebviewPool.onAdmissionChange(retryAdmission);
    const unsubRelease = browserWebviewPool.onRelease((releasedTabId) => {
      if (releasedTabId !== tabId) return;
      finishNavigation();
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
      pendingNavigation.current = null;
      unsubRelease();
      unsubEntryCreated();
    };
  }, [enabled, finishNavigation, tabId]);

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

  const interruptNavigation = useCallback((command?: 'stop' | 'goBack' | 'goForward') => {
    finishNavigation();
    const current = webviewRef.current;
    const webview = current && isWebviewLive(current) ? current : null;
    reconcileGuestUrl(webview);
    if (webview && command) callWebviewSafely(() => webview[command]());
    return webview;
  }, [finishNavigation, isWebviewLive, reconcileGuestUrl]);

  useEffect(() => {
    if (!enabled) {
      finishNavigation();
      return;
    }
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
      finishNavigation();
      navigationAttemptsRef.current = [];
      navigationFuseTrippedRef.current = false;
    }
    if (webviewRef.current && observingNewWebview) {
      publishCommittedUrl('');
      setTitle('');
      setFavicon(null);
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
    const onGuestNavigate = () => {
      if (visibleRef.current && isWebviewLive(entry.webview)) cancelBrowserTabNavigation(tabId);
    };
    const observeGuestCommit = (reportedUrl: string) => {
      const matchesCommitted = isSameNavigationUrl(reportedUrl, committedUrlRef.current);
      if (matchesCommitted && (
        pendingNavigation.current?.kind === 'load' ||
        isSameNavigationUrl(reportedUrl, displayedUrlRef.current)
      )) return false;
      if (!isWebviewLive(entry.webview)) return false;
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
      if (e.isMainFrame && observeGuestCommit(e.url)) {
        const operation = pendingNavigation.current;
        if (!operation || (operation.kind === 'load' && !isSameNavigationUrl(operation.url, e.url))) {
          onGuestNavigate();
        }
      }
      refreshNav();
    };
    const onStartLoading = () => {
      setIsLoading(true);
      setCrash((prev) => (prev?.reason === 'navigation-loop' ? prev : null));
      setResourceAlert(null);
    };
    const onStopLoading = () => {
      if (pendingNavigation.current?.kind !== 'load') finishNavigation();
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
      finishNavigation();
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
    entry.webview.addEventListener('will-navigate', onGuestNavigate);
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
        const upgraded = { ...crashRef.current, cause: event.cause === 'cpu' ? 'resource-cpu' as const : 'resource-memory' as const };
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
      entry.webview.removeEventListener('will-navigate', onGuestNavigate);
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
      releaseVisibility();
    };
  }, [enabled, tabId, sessionId, publishCommittedUrl, entryEpoch, visible, isWebviewLive, finishNavigation]);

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
      interruptNavigation('stop');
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
    if (!liveWebview) {
      finishNavigation();
      return;
    }
    const operation = beginNavigation({ kind: 'load', url: nextUrl });
    const finishLoad = () => finishNavigation(operation) && isWebviewLive(liveWebview);
    const onLoadRejected = (reason: unknown, synchronous = false) => {
      if (!finishLoad()) return;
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
          if (!finishLoad()) return;
          const committedUrl = readGuestUrl(liveWebview);
          if (committedUrl) publishCommittedUrl(committedUrl);
        }, onLoadRejected);
      } else finishLoad();
    } catch (reason) {
      onLoadRejected(reason, true);
    }
  }, [beginNavigation, displayUrl, finishNavigation, getActionWebview, interruptNavigation, isWebviewLive, publishCommittedUrl, reconcileGuestUrl]);
  const reload = useCallback(() => {
    const wv = interruptNavigation();
    if (!wv) return;
    navigationAttemptsRef.current = [];
    navigationFuseTrippedRef.current = false;
    setCrash(null);
    setResourceAlert(null);
    const wv = interruptNavigation();
    if (!wv) return;
    const operation = beginNavigation({ kind: 'reload' });
    callWebviewSafely(() => wv.reload(), () => finishNavigation(operation));
  }, [beginNavigation, finishNavigation, interruptNavigation]);
  const reuseNavigation = useCallback((targetUrl: string, reloadIfSame: boolean): boolean => {
    const webview = webviewRef.current;
    if (!webview || !isWebviewLive(webview)) return false;
    const pending = pendingNavigation.current;
    const committed = readGuestUrl(webview);
    if (committed && isSameNavigationUrl(committed, targetUrl) &&
        isSameNavigationUrl(displayedUrlRef.current, targetUrl)) {
      if (reloadIfSame) reload();
      return true;
    }
    return pending?.kind === 'load' && isSameNavigationUrl(pending.url, targetUrl);
  }, [isWebviewLive, reload]);
  const goBack = useCallback(() => { interruptNavigation('goBack'); }, [interruptNavigation]);
  const goForward = useCallback(() => { interruptNavigation('goForward'); }, [interruptNavigation]);
  const stop = useCallback(() => { interruptNavigation('stop'); }, [interruptNavigation]);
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
    reuseNavigation,
    goBack,
    goForward,
    stop,
    dismissResourceAlert,
  };
}
