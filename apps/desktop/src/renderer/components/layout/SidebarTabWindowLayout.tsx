import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { PanelRight } from 'lucide-react';
import { SUBAGENT_PROVIDERS } from '@cindy/maker-shared/subagent-workspace';

import { RightSidebarShell } from '@/features/right-sidebar/RightSidebarShell';
import { DisableAutoSidebarPreviewProvider } from '@/components/chat/SidebarPreviewAction';
import { currentTabAvailabilities, projectAvailableTabs } from '@/features/right-sidebar/tabAvailability';
import { isTabPinned } from '@/features/right-sidebar/tabPins';
import { ToastContainer } from '@/components/ui/toast';
import { useDeviceLinkRemoteProjects } from '@/features/device-link/useDeviceLinkRemoteProjects';
import { mergeSidebarWindowBack } from '@/features/right-sidebar/lib/mergeSidebarWindowBack';
import {
  addHostedTabId,
  getHostedTabIds,
  setHostedTabIds,
  useHostedTabIds,
} from '@/features/right-sidebar/lib/tabHosting';
import {
  closeTab,
  ensureHydrated,
  getBucket,
  getSingleTabSnapshot,
  importTabSnapshot,
  isTabClosing,
  patchTabState,
  refreshSessionFromDb,
  subscribe,
} from '@/features/right-sidebar/store';
import { updatePluginPreviewBrowserTab } from '@/features/right-sidebar/lib/openInSidebarBrowser';
import { topicKeyForTab } from '@/features/bots/botGroupSidebarSession';
import {
  findGlobalTab,
  isGlobalTabId,
  removeGlobalTab,
  useGlobalTabs,
  requestRevealSessionTab,
} from '@/features/right-sidebar/globalTabs';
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
import { ensureGhostPanelsRegistered, useGhostPanelsSync } from '@/cindy-brain/ghostPanels';
import type {
  SidebarTabWindowAssignmentPayload,
  SidebarTabWindowTabRef,
} from '../../../shared/sidebarTabWindow';

const log = createLogger('SidebarTabWindowLayout');

const NEW_TAB_GRACE_MS = 5000;

interface HostedTabAssignment {
  assignedAt: number;
  refresh?: Promise<void>;
}

export function SidebarTabWindowLayout() {
  const { t } = useTranslation();
  const { setDisplayLocale } = useLocale();
  ensureGhostPanelsRegistered();
  useGhostPanelsSync();
  useEffect(() => {
    makerChatStore.initGlobalListeners({ ownsRemoteAuthRetry: false, ownsRemoteListCache: false });
  }, []);
  const isMac = window.electronAPI?.platform === 'darwin';
  const api = window.electronAPI?.sidebarTabWindow;
  const [assignment, setAssignment] = useState<SidebarTabWindowAssignmentPayload | null>(null);
  const [windowVisible, setWindowVisible] = useState(false);
  useDeviceLinkRemoteProjects(windowVisible, 'sidebar');
  const presentationReadySentRef = useRef(false);
  const reportedGoneRef = useRef(new Set<string>());
  const seenRef = useRef(new Set<string>());
  const tabAssignmentsRef = useRef<Map<string, HostedTabAssignment> | null>(null);
  const [recheck, setRecheck] = useState(0);
  const [windowChromeRevision, setWindowChromeRevision] = useState(0);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [teardownSeq, setTeardownSeq] = useState(0);
  const tearingDown = teardownSeq > 0;
  const needsActiveTurnSyncOnShowRef = useRef(false);
  const lastActiveTurnSyncOwnerRef = useRef(getDataOwnerGeneration());
  const tearingDownRef = useRef(false);

  useEffect(() => {
    return subscribeDataOwnerGeneration(() => {
      if (
        tearingDownRef.current ||
        tabAssignmentsRef.current === null ||
        needsActiveTurnSyncOnShowRef.current
      ) return;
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

  const pendingSelection = useRef<SidebarTabWindowAssignmentPayload | null>(null);
  const applyAssignment = useCallback((next: SidebarTabWindowAssignmentPayload) => {
    if (tearingDownRef.current) return;
    needsActiveTurnSyncOnShowRef.current = false;
    lastActiveTurnSyncOwnerRef.current = getDataOwnerGeneration();
    makerChatStore.syncActiveTurnsFromMain();
    const previous = tabAssignmentsRef.current;
    const assignedAt = Date.now();
    const current = new Map<string, HostedTabAssignment>(next.tabs.map(({ tabId }) => [
      tabId, previous?.get(tabId) ?? { assignedAt },
    ]));
    const addedIds = new Set([...current.keys()].filter((id) => !previous?.has(id)));
    tabAssignmentsRef.current = current;
    if (next.handoff) {
      const hosted = getHostedTabIds();
      const incoming = new Set([...addedIds].filter(id => !hosted.has(id)));
      importTabSnapshot(next.handoff, previous === null ? {} : { onlyTabIds: incoming });
    }
    setHostedTabIds([...current.keys()]);
    const stillAssigned = (id: string) => !tearingDownRef.current &&
      tabAssignmentsRef.current?.get(id) === current.get(id);
    if (previous !== null) {
      const bySession = new Map<string, string[]>();
      for (const ref of next.tabs) {
        if (!addedIds.has(ref.tabId) || ref.sessionId === null) continue;
        bySession.set(ref.sessionId, [...(bySession.get(ref.sessionId) ?? []), ref.tabId]);
      }
      for (const [sid, ids] of bySession) {
        const refresh = (getBucket(sid).hydrated
          ? refreshSessionFromDb(sid, { forceTabIds: () => ids.filter(stillAssigned) })
          : ensureHydrated(sid)).catch((err) =>
          log.warn('refresh moved-in tabs failed', { sessionId: sid, err }),
        );
        for (const id of ids) current.get(id)!.refresh = refresh;
      }
    }
    for (const id of [...reportedGoneRef.current]) {
      if (!current.has(id)) reportedGoneRef.current.delete(id);
    }
    for (const id of [...seenRef.current]) if (!current.has(id)) seenRef.current.delete(id);
    pendingSelection.current = null;
    setAssignment(next);
    if (next.sessionId && next.revealTabId && current.has(next.revealTabId)) {
      if (next.revealStatePatch) {
        const rawPatch = next.revealStatePatch;
        const targetTab = getBucket(next.sessionId).tabs.find((t) => t.id === next.revealTabId);
        const filteredPatch: Record<string, unknown> = {};
        const navigation = rawPatch.pluginPreviewNavigation;
        if (navigation && navigation.sessionId === next.sessionId) {
          const tabId = next.revealTabId;
          const stateReady = current.get(tabId)?.refresh ?? ensureHydrated(navigation.sessionId);
          void stateReady
            .then(() => updatePluginPreviewBrowserTab(tabId, navigation, () => stillAssigned(tabId)))
            .catch((err) => log.warn('apply plugin preview navigation failed', { tabId, err }));
        } else if (!targetTab || targetTab.kind === 'subagents') {
          if (typeof rawPatch.selectedRunId === 'string' && rawPatch.selectedRunId &&
              SUBAGENT_PROVIDERS.some((provider) => provider === rawPatch.selectedProvider)) {
            pendingSelection.current = next;
          }
        } else if (targetTab?.kind === 'group-thread' || targetTab?.kind === 'dm-thread') {
          if (typeof rawPatch.focusMessageId === 'string' && rawPatch.focusMessageId) {
            filteredPatch.focusMessageId = rawPatch.focusMessageId;
          }
          if (typeof rawPatch.focusNonce === 'number' && Number.isFinite(rawPatch.focusNonce)) {
            filteredPatch.focusNonce = rawPatch.focusNonce;
          }
        } else if (targetTab?.kind === 'group-thread-list') {
          if (rawPatch.filter === 'mine' || rawPatch.filter === 'all') {
            filteredPatch.filter = rawPatch.filter;
          }
        }
        if (Object.keys(filteredPatch).length > 0) {
          void patchTabState(next.sessionId, next.revealTabId, (current) => {
            if (current && typeof current === 'object' && !Array.isArray(current)) {
              return { ...(current as Record<string, unknown>), ...filteredPatch };
            }
            return filteredPatch;
          }).catch((err) =>
            log.warn('apply reveal state patch failed', { tabId: next.revealTabId, err }),
          );
        }
      }
      requestRevealSessionTab(next.sessionId, next.revealTabId);
    }
  }, []);

  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    let receivedAssignment = false;
    const offAssigned = api.onAssigned?.((next) => {
      receivedAssignment = true;
      if (!cancelled) applyAssignment(next);
    });
    void api
      .getAssignment?.()
      .then((next) => {
        if (!cancelled && !receivedAssignment && next) applyAssignment(next);
      })
      .catch((err) => log.warn('getAssignment failed', err));
    void api.rendererReady?.().catch((err) => {
      log.warn('renderer-ready handshake failed', err);
    });
    return () => {
      cancelled = true;
      offAssigned?.();
    };
  }, [api, applyAssignment]);

  useEffect(() => {
    return (
      api?.onLocaleChanged?.(setDisplayLocale) ?? undefined
    );
  }, [api, setDisplayLocale]);

  useEffect(() => {
    return (
      api?.onVisibilityChanged?.((payload) => {
        setWindowVisible(payload.visible);
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        if (!payload.visible) {
          needsActiveTurnSyncOnShowRef.current = true;
          setWindowChromeRevision((revision) => revision + 1);
        } else if (needsActiveTurnSyncOnShowRef.current && tabAssignmentsRef.current !== null) {
          needsActiveTurnSyncOnShowRef.current = false;
          lastActiveTurnSyncOwnerRef.current = getDataOwnerGeneration();
          makerChatStore.syncActiveTurnsFromMain();
        }
      }) ?? undefined
    );
  }, [api]);

  const sessionId = assignment?.sessionId ?? null;
  const subscribeBucket = useCallback(
    (onChange: () => void) =>
      subscribe((changedSessionId) => {
        if (changedSessionId === sessionId) onChange();
      }),
    [sessionId],
  );
  const getBucketSnapshot = useCallback(() => getBucket(sessionId), [sessionId]);
  const bucket = useSyncExternalStore(subscribeBucket, getBucketSnapshot);
  useEffect(() => {
    if (!assignment || pendingSelection.current !== assignment || tearingDownRef.current) return;
    const { revealTabId, revealStatePatch } = assignment;
    if (!sessionId || !revealTabId || !revealStatePatch || !bucket.hydrated) return;
    const tab = bucket.tabs.find((item) => item.id === revealTabId);
    if (!tab) return;
    pendingSelection.current = null;
    if (tab.kind !== 'subagents') return;
    const { selectedRunId, selectedProvider } = revealStatePatch;
    void patchTabState(sessionId, revealTabId, (current) => ({
      ...(current && typeof current === 'object' && !Array.isArray(current) ? current : {}),
      selectedRunId,
      selectedProvider,
    })).catch((err) => log.warn('apply subagent selection failed', { tabId: revealTabId, err }));
  }, [assignment, bucket, sessionId]);
  const globalTabs = useGlobalTabs();
  const hostedTabIds = useHostedTabIds();
  const needsBucket = assignment?.tabs.some((tab) => tab.sessionId !== null) ?? false;
  const contentReady = assignment !== null && (!needsBucket || bucket.hydrated);
  const isPresent = useCallback(
    (ref: SidebarTabWindowTabRef) =>
      ref.sessionId === null
        ? globalTabs.some((tab) => tab.id === ref.tabId)
        : bucket.tabs.some((tab) => tab.id === ref.tabId),
    [bucket.tabs, globalTabs],
  );
  const presentTabs = useMemo(
    () => (assignment ? assignment.tabs.filter(isPresent) : []),
    [assignment, isPresent],
  );

  useEffect(() => {
    if (presentationReadySentRef.current || tearingDown || !contentReady || presentTabs.length === 0) return;
    presentationReadySentRef.current = true;
    void api?.presentationReady?.().catch((err) => {
      log.warn('presentation-ready handshake failed', err);
    });
  }, [api, contentReady, presentTabs.length, tearingDown]);

  useEffect(() => {
    if (!assignment || !contentReady || tearingDown) return;
    let recheckDelay: number | null = null;
    const needRecheck = (ms: number) => {
      recheckDelay = recheckDelay === null ? ms : Math.min(recheckDelay, ms);
    };
    for (const ref of assignment.tabs) {
      if (isPresent(ref)) {
        seenRef.current.add(ref.tabId);
        continue;
      }
      if (reportedGoneRef.current.has(ref.tabId)) continue;
      if (isTabClosing(ref.tabId)) {
        needRecheck(150);
        continue;
      }
      if (!seenRef.current.has(ref.tabId)) {
        const waited = Date.now() - (tabAssignmentsRef.current?.get(ref.tabId)?.assignedAt ?? 0);
        if (waited < NEW_TAB_GRACE_MS) {
          needRecheck(NEW_TAB_GRACE_MS - waited + 20);
          continue;
        }
      }
      reportedGoneRef.current.add(ref.tabId);
      void api?.closeForTab(ref.tabId).catch((err) => {
        reportedGoneRef.current.delete(ref.tabId);
        log.warn('close-for-tab for a closed tab failed', { tabId: ref.tabId, err });
      });
    }
    if (recheckDelay === null) return;
    const timer = window.setTimeout(() => setRecheck((n) => n + 1), recheckDelay);
    return () => window.clearTimeout(timer);
  }, [api, assignment, contentReady, isPresent, recheck, tearingDown]);

  const refFor = useCallback(
    (tabId: string) => assignment?.tabs.find((tab) => tab.tabId === tabId) ?? null,
    [assignment],
  );

  const mergeBackTab = useCallback(
    (tabId: string) => {
      const ref = refFor(tabId);
      if (!ref) return;
      void mergeSidebarWindowBack(ref.sessionId, tabId, tabAssignmentsRef.current?.get(tabId)?.refresh).catch((err) => {
        log.warn('merge tab back failed', { tabId, err });
      });
    },
    [refFor],
  );

  const closeHostedTab = useCallback(
    async (tabId: string, hiddenOnly = false) => {
      if (tearingDownRef.current) return;
      const ref = refFor(tabId);
      if (!ref) return;
      const global = ref.sessionId === null || isGlobalTabId(tabId);
      const tab = global ? findGlobalTab(tabId) : getBucket(ref.sessionId).tabs.find(t => t.id === tabId);
      if (!tab) return;
      const availability = currentTabAvailabilities(assignment?.context ?? undefined);
      if (!projectAvailableTabs([tab], null, global ? availability.global : availability.session).tabs.length) {
        await mergeSidebarWindowBack(ref.sessionId, tabId, tabAssignmentsRef.current?.get(tabId)?.refresh);
        return;
      }
      if (hiddenOnly) return;
      if (ref.sessionId === null || global) {
        removeGlobalTab(tabId);
        return;
      }
      if (isTabPinned(ref.sessionId, tabId)) return;
      await closeTab(ref.sessionId, tabId);
      setRecheck((n) => n + 1);
    },
    [assignment, refFor],
  );

  const closeAllHostedTabs = useCallback((hiddenOnly = false) => {
    if (!assignment || tearingDownRef.current) return;
    void (async () => {
      for (const ref of assignment.tabs) {
        try {
          await closeHostedTab(ref.tabId, hiddenOnly);
        } catch (err) {
          log.warn('close popped-out tab failed', { tabId: ref.tabId, err });
        }
      }
    })();
  }, [assignment, closeHostedTab]);

  useEffect(() => {
    return api?.onCloseRequested?.(() => closeAllHostedTabs()) ?? undefined;
  }, [api, closeAllHostedTabs]);

  useEffect(() => {
    return (
      api?.onTeardown?.(() => {
        tearingDownRef.current = true;
        setHostedTabIds([]);
        setTeardownSeq((n) => n + 1);
      }) ?? undefined
    );
  }, [api]);

  useEffect(() => {
    if (teardownSeq === 0) return;
    void api?.teardownDone?.().catch((err) => {
      log.warn('teardown-done handshake failed', err);
    });
  }, [api, teardownSeq]);

  useCloseShortcutShellOwner();
  useAppShortcut('close-tab-or-window', () => {
    if (tearingDownRef.current) return true;
    if (!activeTabId && contentReady) closeAllHostedTabs(true);
    if (activeTabId) {
      void closeHostedTab(activeTabId).catch((err) => {
        log.warn('close active popped-out tab failed', { tabId: activeTabId, err });
      });
    }
    return true;
  });

  const handleTabCreated = useCallback(
    (tabId: string) => {
      addHostedTabId(tabId);
      const created = isGlobalTabId(tabId) ? null : sessionId;
      const snapshot = created ? getSingleTabSnapshot(created, tabId) : null;
      const createdTab = created
        ? getBucket(created).tabs.find((candidate) => candidate.id === tabId)
        : undefined;
      const topicKey = createdTab ? topicKeyForTab(createdTab, created) : undefined;
      void api?.adoptTab?.({
        tabId,
        sessionId: created,
        snapshot,
        ...(topicKey ? { topicKey } : {}),
      }).catch((err) => {
        log.warn('adopt new tab failed', { tabId, err });
      });
    },
    [api, sessionId],
  );

  const context = assignment?.context;
  const pluginTitlebarEntries = readPluginUiEntries('window.titlebar');
  const topbarLeading = <div className={isMac ? 'w-[72px] shrink-0' : 'w-1 shrink-0'} />;
  const topbarTrailing = (
    <>
      {pluginTitlebarEntries.length > 0 && <PluginUiSlotControls entries={pluginTitlebarEntries}
        sessionId={sessionId} appearance="titlebar" />}
      {activeTabId && (
        <div
          className="flex h-full shrink-0 items-center gap-0.5"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          <ChromeIconButton
            onClick={() => mergeBackTab(activeTabId)}
            aria-label={t('rightSidebar.tabWindow.mergeBack')}
          >
            <PanelRight size={14} />
          </ChromeIconButton>
        </div>
      )}
      {!isMac && (
        <div
          className="flex h-full shrink-0 items-center"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          <WindowControls key={windowChromeRevision} onClose={() => closeAllHostedTabs()} />
        </div>
      )}
    </>
  );

  return (
    <div className="flex h-screen flex-col bg-content-area text-foreground">
      <div className="relative flex flex-1 flex-col overflow-hidden">
        {assignment && !tearingDown && (
          <DisableAutoSidebarPreviewProvider>
            <RightSidebarShell
              sessionId={sessionId}
              workdir={context?.workdir ?? ''}
              remoteHostId={context?.remoteHostId ?? null}
              deviceLinkDeviceId={context?.deviceLinkDeviceId}
              subagentsAvailable={context?.subagentsAvailable}
              shellVisible={windowVisible}
              isMac={isMac}
              unifiedTopbar
              hostedTabIds={hostedTabIds}
              onMergeBackTab={mergeBackTab}
              onTabCreated={handleTabCreated}
              onActiveTabChange={setActiveTabId}
              topbarLeading={topbarLeading}
              topbarTrailing={topbarTrailing}
            />
          </DisableAutoSidebarPreviewProvider>
        )}
        {(!windowVisible || !assignment || tearingDown || presentTabs.length === 0) && (
          <div className="absolute inset-0 z-raised flex items-center justify-center bg-[var(--panel-bg)]">
            <span className="text-13 text-[var(--text-tertiary)]">
              {assignment && contentReady && (tearingDown || presentTabs.length === 0)
                ? t('rightSidebar.tabWindow.closed')
                : t('rightSidebar.tabWindow.loading')}
            </span>
          </div>
        )}
      </div>
      <ToastContainer />
      {!tearingDown && (
        <GhostMediaLightboxHost
          key={windowVisible && sessionId ? sessionId : 'hidden'}
          sessionId={windowVisible && sessionId ? sessionId : undefined}
        />
      )}
    </div>
  );
}
