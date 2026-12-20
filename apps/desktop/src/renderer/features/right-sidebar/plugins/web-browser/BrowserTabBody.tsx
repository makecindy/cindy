import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Gauge, RotateCw, X } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Tip } from '@/components/ui/tooltip';
import { SwipeNavigationIndicator } from '@/components/layout/SwipeNavigationIndicator';

import { normalizePersistableFavicon } from '../../../../../shared/faviconPersistence';
import { useAppShortcut } from '@/hooks/useAppShortcut';
import { createLogger } from '@/lib/logger';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';

import {
  clearBrowserTabNavigation,
  consumeBrowserTabNavigation,
  peekBrowserTabNavigation,
  subscribeBrowserTabNavigation,
} from '../../lib/browserTabNavigation';
import { findNativePopupSurfaceForTab } from '../../lib/nativePopupTabs';
import { forceKillBrowserTab, setForegroundBrowserTab } from '../../lib/rsbBrowserBridge';
import { isLocalHtmlFileUrl } from '../../lib/openInSidebarBrowser';
import { closeTab } from '../../store';
import { useBrowserWebview, type UseBrowserWebviewResult } from '../../hooks/useBrowserWebview';
import { useBrowserWebviewSlotSync } from '../../hooks/useBrowserWebviewSlotSync';
import { useBrowserWebviewSwipe } from '../../hooks/useBrowserWebviewSwipe';
import { useNativePopupSurface } from '../../hooks/useNativePopupSurface';
import type { TabKindHostContext } from '../../types';

import { BookmarkStartPage } from './BrowserBookmarks';
import { BrowserChrome, type BrowserChromeHandle } from './BrowserChrome';
import { BrowserCommentPopover } from './BrowserCommentPopover';
import {
  shouldBrowserCommentHandleHostEscape,
  shouldFocusWebviewForCommentSelection,
} from './lib/browserCommentEscape';
import { useBrowserComment } from './useBrowserComment';
import { useHiddenPageAudioMute } from './useHiddenPageAudioMute';
import { useLocalHtmlAutoReload } from './useLocalHtmlAutoReload';
import type { WebBrowserState } from './index';

const log = createLogger('rightSidebar.browserTabBody');

interface BrowserTabBodyProps {
  state: WebBrowserState;
  ctx: TabKindHostContext;
  active?: boolean;
  shellVisible?: boolean;
}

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

export function BrowserTabBody({ state, ctx, active, shellVisible }: BrowserTabBodyProps) {
  const { t } = useTranslation();
  const { tabId, sessionId } = ctx;
  const deviceLinkDeviceId = ctx.deviceLinkDeviceId;
  const tabVisible = active === true && shellVisible !== false;
  const [chromeOverlayOpen, setChromeOverlayOpen] = useState(false);
  const [nativeFocusRequest, setNativeFocusRequest] = useState(0);
  const restoreNativePageFocus = useCallback(() => setNativeFocusRequest((value) => value + 1), []);
  const chromeRef = useRef<BrowserChromeHandle>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const slotRef = useRef<HTMLDivElement>(null);
  const nativePopupSurfaceId =
    findNativePopupSurfaceForTab(tabId)?.surfaceId ?? state.nativePopupSurfaceId;
  const isNativePopup = Boolean(nativePopupSurfaceId);
  const webviewBrowser = useBrowserWebview(tabId, sessionId, tabVisible, !isNativePopup);
  const nativeBrowser = useNativePopupSurface(
    nativePopupSurfaceId,
    sessionId,
    tabId,
    slotRef,
    tabVisible && !chromeOverlayOpen,
    nativeFocusRequest,
  );
  const browser = isNativePopup ? nativeBrowser : webviewBrowser;
  const showBookmarks = !isNativePopup && (!state.url || state.url === 'about:blank') &&
    !browser.crash && (!browser.url || browser.url === 'about:blank');
  useHiddenPageAudioMute(webviewBrowser.webview, tabVisible);
  useBrowserWebviewSlotSync(
    tabId,
    isNativePopup ? null : browser.wrapper,
    slotRef,
    tabVisible && !isNativePopup && !showBookmarks,
  );
  const wrapperRef = useRef(browser.wrapper);
  wrapperRef.current = browser.wrapper;
  const lastNavigatedWrapperRef = useRef<HTMLDivElement | null>(null);
  const stateUrlRef = useRef(state.url);
  const browserUrlRef = useRef(browser.url);
  const crashRef = useRef(browser.crash);
  const suppressStaleUrlRef = useRef<{ targetUrl: string; staleUrl: string } | null>(null);
  const navigateRef = useRef(browser.navigate);
  const [navSignal, setNavSignal] = useState(0);
  stateUrlRef.current = state.url;
  browserUrlRef.current = browser.url;
  crashRef.current = browser.crash;
  navigateRef.current = browser.navigate;

  useEffect(() => subscribeBrowserTabNavigation(tabId, () => setNavSignal((n) => n + 1)), [tabId]);

  useLocalHtmlAutoReload({
    sessionId,
    workdir: ctx.workdir,
    url: browser.url || state.url,
    reload: browser.reload,
    enabled:
      active === true && ctx.remoteHostId === null && deviceLinkDeviceId === null && !browser.crash,
  });

  useEffect(() => {
    if (!browser.url) return;
    const pending = peekBrowserTabNavigation(tabId);
    if (
      pending &&
      isSameNavigationUrl(state.url || 'about:blank', pending.url) &&
      !isSameNavigationUrl(browser.url, pending.url)
    ) {
      return;
    }
    const suppress = suppressStaleUrlRef.current;
    if (suppress) {
      if (
        isSameNavigationUrl(browser.url, suppress.staleUrl) &&
        !isSameNavigationUrl(browser.url, suppress.targetUrl) &&
        isSameNavigationUrl(state.url || 'about:blank', suppress.targetUrl)
      ) {
        suppressStaleUrlRef.current = null;
        return;
      }
      suppressStaleUrlRef.current = null;
    }
    if (browser.url === state.url) return;
    ctx.patchState({ url: browser.url });
  }, [browser.url, ctx, state.url, tabId]);

  useEffect(() => {
    if (browser.title === state.title) return;
    if (!browser.title) return;
    ctx.patchState({ title: browser.title });
  }, [browser.title, ctx, state.title]);

  useEffect(() => {
    if (browser.favicon === null) return;
    if (browser.favicon === '') {
      if (state.favicon === null) return;
      ctx.patchState({ favicon: null });
      return;
    }
    const nextFavicon = normalizePersistableFavicon(browser.favicon);
    if (nextFavicon === null) return;
    if (nextFavicon === state.favicon) return;
    ctx.patchState({ favicon: nextFavicon });
  }, [browser.favicon, ctx, state.favicon]);

  useEffect(() => {
    if (browser.isAudible === state.isAudible) return;
    ctx.patchState({ isAudible: browser.isAudible });
  }, [browser.isAudible, ctx, state.isAudible]);

  useEffect(() => {
    if (!isNativePopup || !nativeBrowser.closed) return;
    void closeTab(sessionId, tabId).catch((err) => {
      log.warn('close native popup tab after guest window.close failed', err);
    });
  }, [isNativePopup, nativeBrowser.closed, sessionId, tabId]);

  const { goBack, goForward, stop } = browser;
  const handleGoBack = useCallback(() => {
    clearBrowserTabNavigation(tabId);
    goBack();
  }, [goBack, tabId]);
  const handleGoForward = useCallback(() => {
    clearBrowserTabNavigation(tabId);
    goForward();
  }, [goForward, tabId]);
  const handleStop = useCallback(() => {
    clearBrowserTabNavigation(tabId);
    stop();
  }, [stop, tabId]);
  const reloadRef = useRef(browser.reload);
  const goBackRef = useRef(handleGoBack);
  const goForwardRef = useRef(handleGoForward);
  const canGoBackRef = useRef(browser.canGoBack);
  const canGoForwardRef = useRef(browser.canGoForward);
  reloadRef.current = browser.reload;
  goBackRef.current = handleGoBack;
  goForwardRef.current = handleGoForward;
  canGoBackRef.current = browser.canGoBack;
  canGoForwardRef.current = browser.canGoForward;

  const handleNavigate = useCallback(
    (nextUrl: string) => {
      clearBrowserTabNavigation(tabId);
      if (browser.url && !isSameNavigationUrl(browser.url, nextUrl)) {
        suppressStaleUrlRef.current = {
          targetUrl: nextUrl,
          staleUrl: browser.url,
        };
      }
      navigateRef.current(nextUrl);
      ctx.patchState({
        url: nextUrl,
        title: '',
        favicon: null,
        isAudible: false,
      });
    },
    [browser.url, ctx, tabId],
  );
  const handleNavigateRef = useRef(handleNavigate);
  handleNavigateRef.current = handleNavigate;

  useEffect(() => {
    const wrapper = browser.wrapper;
    if (isNativePopup || !tabVisible || !wrapper) return;
    if (peekBrowserTabNavigation(tabId)?.ready === false) return;
    const pending = consumeBrowserTabNavigation(tabId);
    if (pending) {
      lastNavigatedWrapperRef.current = wrapper;
      if (crashRef.current || !webviewBrowser.reuseNavigation(pending.url, pending.reloadIfSame)) {
        handleNavigateRef.current(pending.url);
      }
      return;
    }
    if (lastNavigatedWrapperRef.current === wrapper) return;
    lastNavigatedWrapperRef.current = wrapper;
    const nextUrl = stateUrlRef.current || 'about:blank';
    const currentUrl = browserUrlRef.current;
    if (currentUrl && (currentUrl !== 'about:blank' || isSameNavigationUrl(currentUrl, nextUrl)))
      return;
    navigateRef.current(nextUrl);
  }, [tabId, browser.wrapper, isNativePopup, tabVisible, navSignal, webviewBrowser.reuseNavigation]);

  function focusBrowserAddress() {
    chromeRef.current?.focusAddressButton();
  }

  function openStartPageBookmark(url: string) {
    if (slotRef.current?.contains(document.activeElement)) {
      focusBrowserAddress();
    }
    handleNavigate(url);
  }

  const browserShortcutGuard = (e: KeyboardEvent): boolean => {
    const target = e.target as HTMLElement | null;
    if (target && !rootRef.current?.contains(target) && !wrapperRef.current?.contains(target))
      return false;
    if (
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target?.closest?.('[contenteditable="true"]')
    ) {
      return false;
    }
    return true;
  };
  useAppShortcut(
    'browser-focus-url',
    (e) => {
      if (!browserShortcutGuard(e)) return false;
      chromeRef.current?.focusUrlBar();
      return true;
    },
    { enabled: active },
  );
  useAppShortcut(
    'browser-back',
    (e) => {
      if (!browserShortcutGuard(e) || !canGoBackRef.current) return false;
      goBackRef.current();
      return true;
    },
    { enabled: active },
  );
  useAppShortcut(
    'browser-forward',
    (e) => {
      if (!browserShortcutGuard(e) || !canGoForwardRef.current) return false;
      goForwardRef.current();
      return true;
    },
    { enabled: active },
  );
  useAppShortcut(
    'browser-reload',
    (e) => {
      if (!browserShortcutGuard(e)) return false;
      reloadRef.current();
      return true;
    },
    { enabled: active },
  );

  useEffect(() => {
    setForegroundBrowserTab(tabId, tabVisible);
    return () => {
      setForegroundBrowserTab(tabId, false);
    };
  }, [tabVisible, tabId]);

  useEffect(() => {
    if (!active) return;
    const ownsFocus = () => {
      const focused = document.activeElement;
      return (
        focused?.tagName !== 'WEBVIEW' ||
        rootRef.current?.contains(focused) ||
        wrapperRef.current?.contains(focused) === true
      );
    };
    const offFocus = window.electronAPI.onRsbBrowserFocusUrlBar(() => {
      if (ownsFocus()) chromeRef.current?.focusUrlBar();
    });
    const offCommand = window.electronAPI.onRsbBrowserCommand(({ command }) => {
      if (!ownsFocus()) return;
      if (command === 'go-back') {
        if (canGoBackRef.current) goBackRef.current();
      } else if (command === 'go-forward') {
        if (canGoForwardRef.current) goForwardRef.current();
      } else if (command === 'close-tab') {
        void closeTab(sessionId, tabId).catch((err) => {
          log.warn('close tab via guest shortcut failed', err);
        });
      } else if (command === 'reload') {
        reloadRef.current();
      }
    });
    return () => { offFocus(); offCommand(); };
  }, [active, sessionId, tabId]);

  const handleCaptureScreenshot = useCallback(async () => {
    try {
      await window.electronAPI.rsbBrowserBridge.captureScreenshot({ tabId });
      toast.success(t('rightSidebar.browser.screenshotCopied'));
    } catch {
      toast.error(t('rightSidebar.browser.screenshotFailed'));
    }
  }, [tabId, t]);

  const pageUrlRef = useRef(browser.url || state.url || 'about:blank');
  pageUrlRef.current = browser.url || state.url || 'about:blank';
  const getPageUrl = useCallback(() => pageUrlRef.current, []);
  const comment = useBrowserComment(tabId, sessionId, browser.webview, getPageUrl, tabVisible);
  const commentExitRef = useRef(comment.exit);
  commentExitRef.current = comment.exit;
  const chromeOverlayOpenRef = useRef(chromeOverlayOpen);
  chromeOverlayOpenRef.current = chromeOverlayOpen;
  const previousCommentModeRef = useRef(comment.mode);
  useEffect(() => {
    const previousMode = previousCommentModeRef.current;
    previousCommentModeRef.current = comment.mode;
    if (!tabVisible || comment.mode !== 'selecting' || previousMode === 'selecting') return;
    const webview = browser.webview;
    if (!webview || document.activeElement === webview) return;
    if (
      !shouldFocusWebviewForCommentSelection({
        root: rootRef.current,
        wrapper: wrapperRef.current,
        chromeOverlayOpen: chromeOverlayOpenRef.current,
      })
    ) {
      return;
    }
    if (typeof webview.focus === 'function') {
      webview.focus({ preventScroll: true });
    }
  }, [tabVisible, comment.mode, browser.webview]);
  const canHandleHostEscape = useCallback(
    (event: KeyboardEvent) =>
      shouldBrowserCommentHandleHostEscape(event, {
        root: rootRef.current,
        wrapper: wrapperRef.current,
        chromeOverlayOpen,
      }),
    [chromeOverlayOpen],
  );
  useEffect(() => {
    if (!tabVisible || (comment.mode !== 'starting' && comment.mode !== 'selecting')) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!canHandleHostEscape(event)) return;
      event.preventDefault();
      commentExitRef.current();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [tabVisible, comment.mode, canHandleHostEscape]);
  const swipeIndicator = useBrowserWebviewSwipe({
    webview: browser.webview,
    enabled: tabVisible && comment.mode === 'off',
    canGoBack: browser.canGoBack,
    canGoForward: browser.canGoForward,
    goBack: handleGoBack,
    goForward: handleGoForward,
  });
  const commentSupported = !isSidebarWindow() && Boolean(sessionId) && Boolean(browser.webview);

  const handleRecover = useCallback(() => {
    if (browser.crash?.reason === 'unresponsive' || browser.crash?.reason === 'navigation-loop') {
      browser.reload();
    } else {
      browser.navigate(state.url || 'about:blank');
    }
  }, [browser, state.url]);

  const menuUrlRef = useRef(state.url || 'about:blank');
  menuUrlRef.current = state.url || 'about:blank';

  const menuUrl = menuUrlRef.current;
  const isWebUrl = /^https?:\/\//i.test(menuUrl);
  const isLocalHtmlUrl =
    ctx.remoteHostId === null && deviceLinkDeviceId === null && isLocalHtmlFileUrl(menuUrl);
  const canOpenInSystemBrowser = isWebUrl || isLocalHtmlUrl;

  const handleOpenInSystemBrowser = useCallback(() => {
    const url = menuUrlRef.current;
    if (!url || url === 'about:blank') return;
    const localFileUrl =
      ctx.remoteHostId === null && deviceLinkDeviceId === null && isLocalHtmlFileUrl(url);
    const openPromise: Promise<{ success: boolean; error?: string }> | null = localFileUrl
      ? window.electronAPI.openFileInBrowser(url)
      : /^https?:\/\//i.test(url)
        ? window.electronAPI.openExternal(url)
        : null;
    if (!openPromise) return;
    void openPromise
      .then((res) => {
        if (!res?.success) {
          toast.error(res?.error || t('chat.markdownRenderer.openInBrowserFailed'));
        }
      })
      .catch((error) => {
        const errorKey = localFileUrl
          ? mapIpcErrorToI18nKey(error, {
              namespace: 'chat.markdownRenderer',
              fallback: 'chat.markdownRenderer.openInBrowserFailed',
            })
          : 'chat.markdownRenderer.openInBrowserFailed';
        toast.error(t(errorKey));
      });
  }, [ctx.remoteHostId, deviceLinkDeviceId, t]);

  const handleCopyLink = useCallback(async () => {
    const url = menuUrlRef.current;
    if (!url || url === 'about:blank') return;
    try {
      await navigator.clipboard.writeText(url);
      toast.success(t('rightSidebar.browser.linkCopied'));
    } catch {
      toast.error(t('rightSidebar.browser.copyLinkFailed'));
    }
  }, [t]);

  return (
    <div ref={rootRef} className="flex h-full w-full flex-col bg-content-area">
      <BrowserChrome
        ref={chromeRef}
        visible={tabVisible}
        url={state.url || 'about:blank'}
        title={state.title}
        favicon={state.favicon}
        isLoading={browser.isLoading}
        canGoBack={browser.canGoBack}
        canGoForward={browser.canGoForward}
        onNavigate={handleNavigate}
        onReload={browser.reload}
        onStop={handleStop}
        onGoBack={handleGoBack}
        onGoForward={handleGoForward}
        onCaptureScreenshot={handleCaptureScreenshot}
        commentActive={comment.mode !== 'off'}
        onToggleComment={comment.toggle}
        commentSupported={commentSupported}
        canOpenInSystemBrowser={canOpenInSystemBrowser}
        onOpenInSystemBrowser={handleOpenInSystemBrowser}
        onCopyLink={handleCopyLink}
        onOverlayOpenChange={setChromeOverlayOpen}
        onRestorePageFocus={isNativePopup ? restoreNativePageFocus : undefined}
      />
      <div
        ref={slotRef}
        className="relative min-h-0 flex-1 overflow-hidden"
        data-browser-tab-slot={tabId}
        data-swipe-nav-ignore=""
      >
        {showBookmarks && tabVisible && (
          <BookmarkStartPage onNavigate={openStartPageBookmark} onFocusAfterRemoval={focusBrowserAddress} />
        )}
        <BrowserResourceNotices tabId={tabId} tabVisible={tabVisible} crash={browser.crash}
          resourceAlert={browser.resourceAlert} dismissResourceAlert={browser.dismissResourceAlert} onRecover={handleRecover} />
        <SwipeNavigationIndicator state={swipeIndicator} scope="local" />
        {comment.mode === 'selecting' && (
          <div
            className={cn(
              'pointer-events-none absolute left-1/2 top-2 z-raised -translate-x-1/2',
              'rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)]',
              'px-3 py-1 text-11 text-[var(--text-secondary)]',
            )}
          >
            {t('rightSidebar.browser.commentModeHint')}
          </div>
        )}
        {(comment.mode === 'pending' ||
          comment.mode === 'cancelling' ||
          comment.mode === 'submitting') &&
          comment.pendingTarget && (
            <BrowserCommentPopover
              visible={tabVisible}
              anchor={comment.pendingTarget.point}
              submitting={comment.mode !== 'pending'}
              designBaseline={comment.pendingTarget.designBaseline}
              editorDraft={comment.editorDraft}
              onEditorDraftChange={comment.updateEditorDraft}
              onSubmit={comment.submit}
              onCancel={comment.cancelPending}
              onPreviewDesign={comment.previewDesign}
              onResetDesign={comment.resetDesign}
              canHandleHostEscape={canHandleHostEscape}
            />
          )}
      </div>
    </div>
  );
}

interface BrowserResourceNoticesProps extends Pick<UseBrowserWebviewResult, 'crash' | 'resourceAlert' | 'dismissResourceAlert'> {
  tabId: string;
  tabVisible: boolean;
  onRecover: () => void;
}

export function BrowserResourceNotices({
  tabId, tabVisible, crash, resourceAlert, dismissResourceAlert, onRecover,
}: BrowserResourceNoticesProps) {
  const { t } = useTranslation();
  return (
    <>
      {crash && (
        <BrowserCrashBanner
          reason={crash.reason}
          cause={crash.cause}
          onRecover={onRecover}
          onForceKill={
            crash.reason === 'unresponsive'
              ? () => void forceKillBrowserTab(tabId)
              : undefined
          }
        />
      )}
      {!crash && resourceAlert && (
        <div
          className={cn(
            'absolute left-1/2 top-2 z-raised flex w-max max-w-[calc(100%_-_1rem)] -translate-x-1/2 items-center gap-2',
            'rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)]',
            'py-1 pl-3 pr-1 text-11 text-[var(--text-secondary)] shadow-[shadow:var(--shadow-menu)]',
          )}
        >
          <Gauge size={12} strokeWidth={2} className="shrink-0 text-[var(--warning-fg)]" />
          <span>{t('rightSidebar.browser.resourceAlert.cpuHint')}</span>
          <Button
            variant="secondary"
            size="xxs"
            compact
            tone="danger"
            type="button"
            onClick={() => {
              dismissResourceAlert();
              void forceKillBrowserTab(tabId);
            }}
          >
            {t('rightSidebar.browser.resourceAlert.terminate')}
          </Button>
          <Tip text={t('rightSidebar.browser.resourceAlert.dismiss')} side="bottom" disabled={!tabVisible}>
            <button
              type="button"
              aria-label={t('rightSidebar.browser.resourceAlert.dismiss')}
              onClick={dismissResourceAlert}
              className="flex size-5 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-secondary)]"
            >
              <X size={12} strokeWidth={2} />
            </button>
          </Tip>
        </div>
      )}
    </>
  );
}

function BrowserCrashBanner({
  reason,
  cause,
  onRecover,
  onForceKill,
}: {
  reason: string;
  cause?: 'resource-memory';
  onRecover: () => void;
  onForceKill?: () => void;
}) {
  const { t } = useTranslation();
  const titleKey =
    cause === 'resource-memory'
      ? 'rightSidebar.browser.crash.resourceKilledTitle'
      : reason === 'navigation-loop'
        ? 'rightSidebar.browser.crash.navigationLoopTitle'
        : reason === 'unresponsive'
          ? 'rightSidebar.browser.crash.unresponsiveTitle'
          : 'rightSidebar.browser.crash.crashedTitle';
  const descKey =
    cause === 'resource-memory'
      ? 'rightSidebar.browser.crash.resourceKilledDesc'
      : reason === 'navigation-loop'
        ? 'rightSidebar.browser.crash.navigationLoopDesc'
        : reason === 'unresponsive'
          ? 'rightSidebar.browser.crash.unresponsiveDesc'
          : 'rightSidebar.browser.crash.crashedDesc';
  return (
    <div className="modal-scrim absolute inset-0 z-raised flex items-center justify-center">
      <ErrorNotice className="modal-panel max-w-xs" message={t(titleKey)} description={t(descKey)} actions={<>
          <Button size="sm" compact type="button" onClick={onRecover}>
            <RotateCw size={12} strokeWidth={2.5} />
            {t('rightSidebar.browser.crash.reload')}
          </Button>
          {onForceKill && (
            <Button variant="secondary" size="sm" compact tone="danger" type="button" onClick={onForceKill}>
              {t('rightSidebar.browser.crash.forceKill')}
            </Button>
          )}
        </>} />
    </div>
  );
}
