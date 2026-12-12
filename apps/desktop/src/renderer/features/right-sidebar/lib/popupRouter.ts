import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import i18n from '@/i18n';

import { addTab, closeTab, ensureHydrated, getBucket } from '../store';
import { eagerSpawnAndReport } from './rsbBrowserBridge';
import { markPopupSpawnedTab } from './popupTabs';
import { findNativePopupTabBySurface, registerNativePopupTab } from './nativePopupTabs';
import { requestRightSidebarVisibility } from './sidebarCommands';
import { BrowserCapacityProtectedError } from './browserWebviewPool';

const log = createLogger('rightSidebar.popupRouter');

let initialized = false;
let teardown: (() => void) | null = null;

let fallbackSessionId: string | null = null;

export function setPopupFallbackSession(sessionId: string | null): void {
  if (sessionId) fallbackSessionId = sessionId;
}

export function initPopupRouter(): () => void {
  if (initialized) {
    return teardown ?? (() => undefined);
  }
  const api = typeof window !== 'undefined' ? window.electronAPI : undefined;
  if (!api?.onRsbBrowserPopup) {
    initialized = true;
    teardown = () => undefined;
    return teardown;
  }
  initialized = true;

  const offPopup = api.onRsbBrowserPopup(({ url, openerSessionId, nativePopupSurfaceId }) => {
    const targetSessionId = openerSessionId ?? fallbackSessionId;
    if (!targetSessionId) {
      log.warn('popup dropped: no opener attribution and no known session', { url });
      if (nativePopupSurfaceId) {
        void api.rsbNativePopup.close({ surfaceId: nativePopupSurfaceId }).catch(() => undefined);
      }
      return;
    }
    const initialState = {
      url,
      title: '',
      favicon: null,
      isAudible: false,
      ...(nativePopupSurfaceId ? { nativePopupSurfaceId } : {}),
    };
    void (async () => {
      await ensureHydrated(targetSessionId);
      const newTab = await addTab(targetSessionId, 'web-browser', initialState, {
        onOptimisticAdd: (tabId) => {
          markPopupSpawnedTab(tabId);
          if (nativePopupSurfaceId) {
            registerNativePopupTab(tabId, targetSessionId, nativePopupSurfaceId);
          }
        },
      });
      if (!getBucket(targetSessionId).tabs.some((t) => t.id === newTab.id)) return;
      if (nativePopupSurfaceId) {
        const claimed = await api.rsbNativePopup.claim({
          surfaceId: nativePopupSurfaceId,
          sessionId: targetSessionId,
          tabId: newTab.id,
        });
        if (!claimed.alive) {
          await closeTab(targetSessionId, newTab.id);
          return;
        }
      } else {
        try {
          await eagerSpawnAndReport(targetSessionId, newTab.id, url);
        } catch (err) {
          if (!(err instanceof BrowserCapacityProtectedError)) throw err;
          if (!getBucket(targetSessionId).tabs.some((tab) => tab.id === newTab.id)) return;
          toast.warning(i18n.t('rightSidebar.browser.retention.capacityHint'));
        }
      }
      if (!getBucket(targetSessionId).tabs.some((t) => t.id === newTab.id)) return;
      requestRightSidebarVisibility('open', {
        sessionId: targetSessionId,
        userInitiated: false,
      });
    })().catch((err) => {
      log.error('rsb popup → addTab failed', { sessionId: targetSessionId, url, err });
      if (nativePopupSurfaceId) {
        void api.rsbNativePopup.close({ surfaceId: nativePopupSurfaceId }).catch(() => undefined);
      }
    });
  });

  const offNative = api.rsbNativePopup
    ? api.rsbNativePopup.onEvent((event) => {
        if (event.type !== 'closed') return;
        const tab = findNativePopupTabBySurface(event.surfaceId);
        if (!tab) return;
        void closeTab(tab.sessionId, tab.tabId).catch((err) => {
          log.warn('native popup self-close → closeTab failed', { ...tab, err });
        });
      })
    : () => undefined;

  teardown = () => {
    offPopup();
    offNative();
  };
  return teardown;
}

export function _resetPopupRouterForTests(): void {
  if (teardown) teardown();
  initialized = false;
  teardown = null;
  fallbackSessionId = null;
}
