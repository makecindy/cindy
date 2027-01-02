import { closeSidebarTabShortcut } from '@/features/right-sidebar/closeSidebarTabShortcut';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PanelRight } from 'lucide-react';

import { RightSidebarShell } from '@/features/right-sidebar/RightSidebarShell';
import { DetachedBotMenuOwnerContext } from '@/features/right-sidebar/botMenuOwnerContext';
import { ToastContainer } from '@/components/ui/toast';
import { useDeviceLinkRemoteProjects } from '@/features/device-link/useDeviceLinkRemoteProjects';
import { onRequestRightSidebarVisibility } from '@/features/right-sidebar/lib/sidebarCommands';
import { executeSidebarCommand } from '@/features/right-sidebar/lib/executeSidebarCommand';
import { settleSidebarCommand } from '@/features/right-sidebar/lib/sidebarTabLimit';
import { mergeSidebarWindowBack } from '@/features/right-sidebar/lib/mergeSidebarWindowBack';
import {
  closeDisplayedSidebarTab,
  type DisplayedSidebarTab,
} from '@/features/right-sidebar/lib/closeDisplayedSidebarTab';
import { getBucket, getTabSnapshot, importTabSnapshot } from '@/features/right-sidebar/store';
import { browserWebviewPool } from '@/features/right-sidebar/lib/browserWebviewPool';
import { markPtyDetached } from '@/features/right-sidebar/plugins/terminal/lib/xtermEntries';
import { getGlobalTabs, setActiveSidebarSessionId, type PluginViewTabState } from '@/features/right-sidebar/globalTabs';
import { WindowControls } from '@/components/title-bar/WindowControls';
import { ChromeIconButton } from '@/components/title-bar/ChromeIconButton';
import { readPluginUiEntries, PluginUiSlotControls } from '@/cindy-brain/PluginUiContributions';
import { useAppShortcut } from '@/hooks/useAppShortcut';
import { useCloseShortcutShellOwner } from '@/hooks/useCloseWindowShortcut';
import { useLocale } from '@/hooks/useLocale';
import { createLogger } from '@/lib/logger';
import { makerChatStore } from '@/lib/makerChatStore';
import {
  getDataOwnerGeneration,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { GhostMediaLightboxHost } from '@/cindy-brain/GhostMediaLightboxHost';
import {
  ensureGhostPanelsRegistered,
  useGhostPanelsSync,
} from '@/cindy-brain/ghostPanels';

const log = createLogger('SidebarWindowLayout');

const SIDEBAR_CONTEXT_REFRESH_RETRY_DELAYS_MS = [250, 750] as const;

interface SidebarWindowContext {
  sessionId: string | null;
  workdir: string | null;
  remoteHostId: string | null;
  deviceLinkDeviceId?: string | null;
  subagentsAvailable?: boolean;
  botOwner?: { botId: string; canonical: boolean } | null;
  available: boolean;
}

export function SidebarWindowLayout() {
  const { t } = useTranslation();
  const { setDisplayLocale } = useLocale();
  ensureGhostPanelsRegistered();
  useGhostPanelsSync();
  const needsActiveTurnSyncOnShowRef = useRef(false);
  const lastActiveTurnSyncOwnerRef = useRef(getDataOwnerGeneration());
  useEffect(() => {
    makerChatStore.initGlobalListeners({ ownsRemoteAuthRetry: false, ownsRemoteListCache: false });
    lastActiveTurnSyncOwnerRef.current = getDataOwnerGeneration();
    makerChatStore.syncActiveTurnsFromMain();
    return subscribeDataOwnerGeneration(() => {
      if (needsActiveTurnSyncOnShowRef.current) return;
      const nextOwner = getDataOwnerGeneration();
      if (
        nextOwner.dataOwnerId !== null &&
        (nextOwner.dataOwnerId !== lastActiveTurnSyncOwnerRef.current.dataOwnerId ||
          nextOwner.generation !== lastActiveTurnSyncOwnerRef.current.generation)
      ) {
        lastActiveTurnSyncOwnerRef.current = nextOwner;
        makerChatStore.syncActiveTurnsFromMain();
      }
    });
  }, []);
  const isMac = window.electronAPI?.platform === 'darwin';
  const [ctx, setContextState] = useState<SidebarWindowContext | null>(null);
  const contextRef = useRef<SidebarWindowContext | null>(null);
  const setCtx = useCallback((next: SidebarWindowContext | null) => {
    contextRef.current = next;
    setContextState(next);
  }, []);
  const activeTabRef = useRef<DisplayedSidebarTab | null>(null);
  const [activeNamedView, setActiveNamedView] = useState(false);
  const displayedTabRef = useRef<string | null>(null);
  const handleActiveTabChange = useCallback((id: string | null) => {
    displayedTabRef.current = id;
    const currentCtx = contextRef.current;
    activeTabRef.current = {
      sessionId: currentCtx?.available ? currentCtx.sessionId : null,
      tabId: id,
    };
    setActiveNamedView(getGlobalTabs().some(tab => tab.id === id &&
      Boolean((tab.state as PluginViewTabState | null)?.resourceViewId)));
  }, []);
  const [windowVisible, setWindowVisible] = useState(false);
  useDeviceLinkRemoteProjects(windowVisible, 'sidebar');
  const visibilityRevisionRef = useRef(0);
  const contextRevisionRef = useRef(0);
  const presentationReadySentRef = useRef(false);
  const [windowChromeRevision, setWindowChromeRevision] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const initialRevision = contextRevisionRef.current;
    void window.electronAPI.rightSidebarWindow
      .getContext()
      .then((initial) => {
        if (!cancelled && contextRevisionRef.current === initialRevision && !contextRef.current) setCtx(initial);
      })
      .catch((err) => log.warn('getContext failed', err));
    const offCtx = window.electronAPI.rightSidebarWindow.onContextChanged((next) => {
      contextRevisionRef.current += 1;
      setCtx(next);
    });
    const offTabHandoff = window.electronAPI.rightSidebarWindow.onTabHandoff((handoff) => {
      for (const snapshot of handoff.snapshots) importTabSnapshot(snapshot);
    });
    const sidebar = window.electronAPI.rightSidebarWindow;
    const offYield = sidebar.onYieldToSecondaryWindow?.((payload) => {
      const snapshot = getTabSnapshot(payload.sessionId);
      for (const tab of getBucket(payload.sessionId).tabs) {
        browserWebviewPool.release(tab.id);
        if (tab.kind === 'terminal') markPtyDetached(tab.id);
      }
      void sidebar.handoffToSecondaryWindow?.({ ...payload, snapshot, reveal: true }).catch((err) => {
        log.warn('handoff to secondary window failed', err);
      });
    });
    void window.electronAPI.rightSidebarWindow.rendererReady().catch((err) => {
      log.warn('renderer-ready handshake failed', err);
    });
    return () => {
      cancelled = true;
      offCtx();
      offTabHandoff();
      offYield?.();
    };
  }, [setCtx]);

  useEffect(() => {
    return window.electronAPI.onLocaleChanged?.(setDisplayLocale) ?? undefined;
  }, [setDisplayLocale]);

  useEffect(() => {
    if (presentationReadySentRef.current) return;
    presentationReadySentRef.current = true;
    void window.electronAPI.rightSidebarWindow.presentationReady().catch((err) => {
      log.warn('presentation-ready handshake failed', err);
    });
  }, []);

  useEffect(() => {
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;

    const clearRetryTimer = () => {
      if (retryTimer === null) return;
      clearTimeout(retryTimer);
      retryTimer = null;
    };

    const refreshForRevision = (revision: number, contextRevision: number, attempt: number) => {
      void window.electronAPI.rightSidebarWindow
        .getContext()
        .then((next) => {
          if (cancelled || visibilityRevisionRef.current !== revision) return;
          if (contextRevisionRef.current === contextRevision) setCtx(next);
          setWindowVisible(true);
        })
        .catch((err) => {
          if (cancelled || visibilityRevisionRef.current !== revision) return;
          log.warn('refresh context on show failed', { err, attempt });
          if (contextRevisionRef.current !== contextRevision) {
            setWindowVisible(true);
            return;
          }
          const delay = SIDEBAR_CONTEXT_REFRESH_RETRY_DELAYS_MS[attempt];
          if (delay === undefined) {
            setCtx(null);
            setWindowVisible(true);
            return;
          }
          retryTimer = setTimeout(() => {
            retryTimer = null;
            refreshForRevision(revision, contextRevision, attempt + 1);
          }, delay);
        });
    };

    const offVisibility = window.electronAPI.rightSidebarWindow.onVisibilityChanged((payload) => {
      const revision = ++visibilityRevisionRef.current;
      if (!payload.visible) {
        needsActiveTurnSyncOnShowRef.current = true;
        clearRetryTimer();
        setWindowVisible(false);
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        setWindowChromeRevision((revision) => revision + 1);
      } else {
        if (needsActiveTurnSyncOnShowRef.current) {
          needsActiveTurnSyncOnShowRef.current = false;
          lastActiveTurnSyncOwnerRef.current = getDataOwnerGeneration();
          makerChatStore.syncActiveTurnsFromMain();
        }
        clearRetryTimer();
        setWindowVisible(false);
        const contextRevision = contextRevisionRef.current;
        refreshForRevision(revision, contextRevision, 0);
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      }
    });

    return () => {
      cancelled = true;
      clearRetryTimer();
      offVisibility();
    };
  }, [setCtx]);

  const sessionId = ctx?.available ? ctx.sessionId : null;
  const interactiveSessionId = windowVisible ? sessionId : null;

  useEffect(() => {
    setActiveSidebarSessionId(interactiveSessionId);
  }, [interactiveSessionId]);
  useEffect(() => () => setActiveSidebarSessionId(undefined), []);

  useEffect(() => {
    return onRequestRightSidebarVisibility((visibility, opts) => {
      const target = opts.sessionId ?? interactiveSessionId;
      if (!target || target !== interactiveSessionId) return;
      if (visibility === 'close') {
        void window.electronAPI.rightSidebarWindow.close().catch((err) => {
          log.warn('close via visibility request failed', err);
        });
      }
    });
  }, [interactiveSessionId]);

  useEffect(() => {
    let mounted = true;
    const off = window.electronAPI.rightSidebarWindow.onCommand((cmd) => {
      const visibilityRevision = visibilityRevisionRef.current;
      void settleSidebarCommand(cmd, executeSidebarCommand(cmd, undefined, (targetSessionId) =>
        mounted && visibilityRevisionRef.current === visibilityRevision &&
        contextRef.current?.available === true && contextRef.current.sessionId === targetSessionId))
        .catch((err) => log.warn('sidebar command failed', err));
    });
    return () => {
      mounted = false;
      off();
    };
  }, []);

  useCloseShortcutShellOwner();
  useAppShortcut('close-tab-or-window', () => {
    const shellInteractive = windowVisible && (Boolean(interactiveSessionId) || activeNamedView);
    if (shellInteractive) {
      if (interactiveSessionId) {
        if (closeSidebarTabShortcut(interactiveSessionId, displayedTabRef.current, (err) => {
          log.warn('close tab via shortcut failed', err);
        })) return true;
      } else if (closeDisplayedSidebarTab(activeTabRef.current, null, (err) => {
        log.warn('close tab via shortcut failed', err);
      })) {
        return true;
      }
    }
    void window.electronAPI.rightSidebarWindow.close().catch((err) => {
      log.warn('close window via shortcut failed', err);
    });
    return true;
  });

  const pluginTitlebarEntries = readPluginUiEntries('window.titlebar');
  return (
    <div className="flex h-screen flex-col bg-content-area text-foreground">
      <div
        className="relative flex h-[46px] shrink-0 items-center border-b border-[var(--border-default)] bg-[var(--panel-bg)]"
        style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
      >
        <div className={isMac ? 'w-20 shrink-0' : 'w-3 shrink-0'} />
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <PanelRight size={14} className="shrink-0 text-[var(--text-tertiary)]" />
          <span className="truncate text-13 text-[var(--text-secondary)]">
            {t('rightSidebar.window.title')}
          </span>
        </div>
        <div
          className="flex shrink-0 items-center gap-0.5 pr-2"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          {pluginTitlebarEntries.length > 0 && <PluginUiSlotControls entries={pluginTitlebarEntries}
            sessionId={interactiveSessionId} appearance="titlebar" />}
          <ChromeIconButton
            onClick={() => {
              void mergeSidebarWindowBack(interactiveSessionId).catch((err) => {
                log.warn('merge back failed', err);
              });
            }}
            aria-label={t('rightSidebar.window.mergeBack')}
          >
            <PanelRight size={14} />
          </ChromeIconButton>
        </div>
        {!isMac && (
          <div
            className="flex h-full shrink-0 items-center"
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          >
            <WindowControls
              key={windowChromeRevision}
              onClose={() =>
                window.electronAPI.rightSidebarWindow.close().catch((err) => {
                  log.warn('close window via title bar failed', err);
                })
              }
            />
          </div>
        )}
      </div>

      <div className="relative flex flex-1 flex-col overflow-hidden">
        <DetachedBotMenuOwnerContext.Provider value={sessionId && ctx?.botOwner
          ? { sessionId, botId: ctx.botOwner.botId,
              canonical: ctx.botOwner.canonical && !ctx.remoteHostId && !ctx.deviceLinkDeviceId }
          : null}>
          <RightSidebarShell
            onActiveTabChange={handleActiveTabChange}
            sessionId={sessionId}
            workdir={ctx?.workdir ?? ''}
            remoteHostId={ctx?.remoteHostId ?? null}
            deviceLinkDeviceId={ctx?.deviceLinkDeviceId}
            subagentsAvailable={ctx?.subagentsAvailable}
            shellVisible={windowVisible}
            isMac={isMac}
          />
        </DetachedBotMenuOwnerContext.Provider>
        {(!windowVisible || (!sessionId && !activeNamedView)) && (
          <div className="absolute inset-0 z-raised flex items-center justify-center bg-[var(--panel-bg)]">
            <span className="text-13 text-[var(--text-tertiary)]">
              {t('rightSidebar.window.followPlaceholder')}
            </span>
          </div>
        )}
      </div>
      <ToastContainer />
      <GhostMediaLightboxHost
        key={interactiveSessionId ?? 'hidden'}
        sessionId={interactiveSessionId ?? undefined}
      />
    </div>
  );
}
