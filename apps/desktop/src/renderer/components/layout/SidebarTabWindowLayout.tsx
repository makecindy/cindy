/**
 * SidebarTabWindowLayout —— 右侧栏页签独立窗口的根组件(一扇窗 = 住在别的窗口里的页签组)。
 *
 * 窗口由 main/sidebar-tab-window/window.ts 打开(`?sidebarWindow=1&sidebarTabWindow=1`),
 * 由 sidebar-window-entry.tsx 分流进来。本组件:
 *   - 等 main 指派(预热的 spare 窗口在壳挂载后才收到指派;重载时主动 getAssignment
 *     拿回;页签加入 / 离开时 main 重发全量):登记本窗口承载的页签、导入不可持久化
 *     会话的内存快照,再把会话交给 RightSidebarShell(hostedTabIds 形态:只投影 / 挂载
 *     这些页签,页签条与「+」照常,激活位只在本窗口内存里)。
 *   - 双阶段就绪握手:mount → rendererReady;至少一个被指派页签在场 → presentationReady,
 *     main 这时才 show。
 *   - 46px 自绘 chrome 由 Shell 的合并顶栏承担:mac 左端红绿灯让位、页签条、右端
 *     「合并回侧边栏」(当前页签)+ win 端 WindowControls(close = 关闭全部页签)。
 *   - 「合并回侧边栏」(按钮 / 右键菜单 / 协同页签「在主窗查看」):按页签交回(不可持久化
 *     会话附内存态);窗口清空后 main 关窗。
 *   - 关窗 = 关闭全部页签(红绿灯 / Windows X / 原生关窗请求);⌘W = 关闭当前页签。
 *     都走 store.closeTab,与侧边栏里关页签同一流程(插件 onBeforeClose、确认拦截照常,
 *     被否决则留着)。页签从桶里消失后通知 main 从本窗口摘掉(不交回),最后一个离开即关窗。
 *   - 「+」新建的页签乐观登记为本窗口承载并请 main 收编,主窗不会把它画出来。
 *   - 显隐推送:隐藏时模糊焦点、重挂 chrome(复用隐藏窗口不继承上次 hover 态)。
 *
 * 与 SidebarWindowLayout 一样挂 useDeviceLinkRemoteProjects / makerChatStore 监听:
 * device-link 远程会话镜像是每个 renderer 一份,协同 / 后台任务等页签靠它路由。
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { PanelRight } from 'lucide-react';

import { RightSidebarShell } from '@/features/right-sidebar/RightSidebarShell';
import { ToastContainer } from '@/components/ui/toast';
import { useDeviceLinkRemoteProjects } from '@/features/device-link/useDeviceLinkRemoteProjects';
import { mergeSidebarWindowBack } from '@/features/right-sidebar/lib/mergeSidebarWindowBack';
import {
  addHostedTabId,
  setHostedTabIds,
  useHostedTabIds,
} from '@/features/right-sidebar/lib/tabHosting';
import {
  closeTab,
  getBucket,
  getSingleTabSnapshot,
  importTabSnapshot,
  isTabClosing,
  patchTabState,
  refreshSessionFromDb,
  subscribe,
} from '@/features/right-sidebar/store';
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
import { GhostMediaLightboxHost } from '@/cindy-brain/GhostMediaLightboxHost';
import { ensureGhostPanelsRegistered, useGhostPanelsSync } from '@/cindy-brain/ghostPanels';
import { GHOST_PANEL_DETACH_DEADLINE_MS } from '@cindy/plugin-protocol';
import {
  clearGhostPanelDetachPrepared,
  hasGhostPanelsForDetach,
  prepareGhostPanelsForDetach,
  type GhostPanelWebviewHandle,
} from '@/cindy-brain/ghostPanelDetach';
import type {
  SidebarTabWindowAssignmentPayload,
  SidebarTabWindowTabRef,
} from '../../../shared/sidebarTabWindow';

const log = createLogger('SidebarTabWindowLayout');

/** 新搬入页签在本窗口出现前的宽限:数据库刷新回来 / 主窗创建写入落定所需的时间。 */
const NEW_TAB_GRACE_MS = 5000;

export function SidebarTabWindowLayout() {
  const { t } = useTranslation();
  const { setDisplayLocale } = useLocale();
  ensureGhostPanelsRegistered();
  useGhostPanelsSync();
  useEffect(() => {
    // 弹出窗口需要实时事件维护页签内容,但认证失败后的凭证读取、会话重启与消息重发
    // 必须只由主 renderer 执行。
    makerChatStore.initGlobalListeners({ ownsRemoteAuthRetry: false, ownsRemoteListCache: false });
  }, []);
  const isMac = window.electronAPI?.platform === 'darwin';
  const api = window.electronAPI?.sidebarTabWindow;
  const [assignment, setAssignment] = useState<SidebarTabWindowAssignmentPayload | null>(null);
  const [windowVisible, setWindowVisible] = useState(false);
  useDeviceLinkRemoteProjects(windowVisible, 'sidebar');
  const presentationReadySentRef = useRef(false);
  /** 已向 main 报过「在本窗口里消失了」的页签,避免重复 close-for-tab。 */
  const reportedGoneRef = useRef(new Set<string>());
  /** 本窗口见到过「在场」的页签:没见过的新搬入页签有一段宽限,不立刻当作已消失。 */
  const seenRef = useRef(new Set<string>());
  /** 页签被指派给本窗口的时间(宽限起点)。 */
  const assignedAtRef = useRef(new Map<string, number>());
  const lastAssignedIdsRef = useRef<ReadonlySet<string> | null>(null);
  const [recheck, setRecheck] = useState(0);
  const [windowChromeRevision, setWindowChromeRevision] = useState(0);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [teardownSeq, setTeardownSeq] = useState(0);
  const tearingDown = teardownSeq > 0;
  // 单调不可逆:窗口进入拆卸后永不恢复活跃,避免 React 18 混合优先级 lane 渲染把 ref 覆写回 false。
  const tearingDownRef = useRef(false);
  const mergingTabIdsRef = useRef(new Set<string>());
  const closingTabIdsRef = useRef(new Set<string>());
  const closingAllRef = useRef(false);
  const deferredRemovalSeqRef = useRef(new Map<string, number>());
  const nextDeferredRemovalSeqRef = useRef(0);
  const unmountedRef = useRef(false);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  const applyAssignment = useCallback((next: SidebarTabWindowAssignmentPayload) => {
    if (tearingDownRef.current) return;
    const previousIds = lastAssignedIdsRef.current;
    const nextIds = new Set(next.tabs.map((tab) => tab.tabId));
    const addedIds = new Set([...nextIds].filter((id) => !previousIds?.has(id)));
    const removedIds = previousIds ? [...previousIds].filter((id) => !nextIds.has(id)) : [];
    lastAssignedIdsRef.current = nextIds;
    // 若先前被摘除的页签在握手完成前（或刚完成后）又被重新指派回本窗口，
    // 必须立刻清除其 merge-back prepared 标记并作废旧在途握手写入，避免 5s 内再次摘除或拆窗跳过握手。
    const reassignedOrAddedIds: string[] = [];
    for (const id of nextIds) {
      const hadDeferred = deferredRemovalSeqRef.current.delete(id);
      if (hadDeferred || (previousIds !== null && addedIds.has(id))) {
        reassignedOrAddedIds.push(id);
      }
    }
    if (reassignedOrAddedIds.length > 0) {
      clearGhostPanelDetachPrepared(reassignedOrAddedIds);
    }
    // 必须早于 Shell 的 ensureHydrated:不可持久化会话只能从这份快照水合。首次指派整桶导入;
    // 后续指派(搬入新页签)只并入新增页签的数据,不抹掉窗口里已有页签刚改的状态。
    if (next.handoff) {
      importTabSnapshot(next.handoff, previousIds === null ? {} : { onlyTabIds: addedIds });
    }
    // 多页签独立窗被主窗 returnGlobalTab 等路径摘掉某个页签时不会进入整窗 teardown;
    // 若被摘页签声明了 detachHandshake 且尚未经 mergeBackTab 握手,先保留在 hostedTabIds 中
    // 完成 will-detach(≤1500ms)后再卸载,避免绕过存盘握手。
    const pendingDetachIds = removedIds.filter((id) =>
      hasGhostPanelsForDetach([id], { reason: 'merge-back' }),
    );
    const removalSeq = pendingDetachIds.length > 0 ? ++nextDeferredRemovalSeqRef.current : 0;
    for (const id of pendingDetachIds) deferredRemovalSeqRef.current.set(id, removalSeq);
    const effectiveHostedIds = new Set<string>(nextIds);
    for (const id of deferredRemovalSeqRef.current.keys()) effectiveHostedIds.add(id);
    setHostedTabIds([...effectiveHostedIds]);
    if (pendingDetachIds.length > 0) {
      void (async () => {
        try {
          await prepareGhostPanelsForDetach(pendingDetachIds, { reason: 'merge-back' });
        } catch {
          // 握手异常不阻塞页签从独立窗卸载。
        }
        if (tearingDownRef.current || unmountedRef.current) return;
        for (const id of pendingDetachIds) {
          if (deferredRemovalSeqRef.current.get(id) === removalSeq) {
            deferredRemovalSeqRef.current.delete(id);
          }
        }
        const latestIds = lastAssignedIdsRef.current;
        if (!latestIds) return;
        const merged = new Set<string>(latestIds);
        for (const id of deferredRemovalSeqRef.current.keys()) merged.add(id);
        setHostedTabIds([...merged]);
      })();
    }
    const now = Date.now();
    for (const id of addedIds) assignedAtRef.current.set(id, now);
    // 搬入的任务页签在主窗刚改过的数据可能还没通过数据库广播传到本窗口缓存:按数据库强制取一次最新,
    // 并让「已消失」判定等它回来(见下方宽限)。
    if (previousIds !== null) {
      const bySession = new Map<string, string[]>();
      for (const ref of next.tabs) {
        if (!addedIds.has(ref.tabId) || ref.sessionId === null) continue;
        bySession.set(ref.sessionId, [...(bySession.get(ref.sessionId) ?? []), ref.tabId]);
      }
      for (const [sid, ids] of bySession) {
        void refreshSessionFromDb(sid, { forceTabIds: ids }).catch((err) =>
          log.warn('refresh moved-in tabs failed', { sessionId: sid, err }),
        );
      }
    }
    for (const id of [...reportedGoneRef.current]) {
      if (!nextIds.has(id)) reportedGoneRef.current.delete(id);
    }
    for (const id of [...seenRef.current]) if (!nextIds.has(id)) seenRef.current.delete(id);
    setAssignment(next);
    if (next.sessionId && next.revealTabId && nextIds.has(next.revealTabId)) {
      if (next.revealStatePatch) {
        const rawPatch = next.revealStatePatch;
        const targetTab = getBucket(next.sessionId).tabs.find((t) => t.id === next.revealTabId);
        // Only apply allowlisted reveal fields to matching topic tab kinds; never overwrite identity or unrelated tab kinds.
        const filteredPatch: Record<string, unknown> = {};
        if (targetTab?.kind === 'group-thread') {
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

  // mount:订阅指派推送 + 主动拉一次(重载 / 推送早于订阅)+ renderer-ready 握手。
  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    const offAssigned = api.onAssigned?.((next) => {
      if (!cancelled) applyAssignment(next);
    });
    void api
      .getAssignment?.()
      .then((next) => {
        if (!cancelled && next) applyAssignment(next);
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

  // 显隐:隐藏时模糊焦点 + 重挂 chrome;显示时同样先模糊,避免继承旧焦点。
  useEffect(() => {
    return (
      api?.onVisibilityChanged?.((payload) => {
        setWindowVisible(payload.visible);
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        if (!payload.visible) setWindowChromeRevision((revision) => revision + 1);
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
  const globalTabs = useGlobalTabs();
  const hostedTabIds = useHostedTabIds();
  // 任务桶水合后才知道任务页签在不在;只有全局页签的窗口不需要任务桶。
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

  // presentation-ready:至少一个被指派页签在场 → main 可以展示窗口。
  useEffect(() => {
    if (presentationReadySentRef.current || tearingDown || !contentReady || presentTabs.length === 0) return;
    presentationReadySentRef.current = true;
    void api?.presentationReady?.().catch((err) => {
      log.warn('presentation-ready handshake failed', err);
    });
  }, [api, contentReady, presentTabs.length, tearingDown]);

  // 页签已不在桶 / 全局列表里(本窗口内被关闭 / 别处关掉):请 main 从本窗口摘掉,不交回;
  // 最后一个离开时 main 销毁窗口。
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
      // 关闭还在进行(乐观移除已生效、close IPC / 状态写入在途):此刻销毁 renderer 会让删除请求
      // 发不出去,记录留在数据库里下次又出现。等它收尾再判。
      if (isTabClosing(ref.tabId)) {
        needRecheck(150);
        continue;
      }
      // 刚搬入、还没在本窗口见到过的页签:数据库刷新可能还没回来(或创建写入还在主窗途中),给一段宽限。
      if (!seenRef.current.has(ref.tabId)) {
        const waited = Date.now() - (assignedAtRef.current.get(ref.tabId) ?? 0);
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

  const hostedTabIdsRef = useRef<ReadonlySet<string>>(new Set());
  hostedTabIdsRef.current = hostedTabIds;

  const mergeBackTab = useCallback(
    (tabId: string) => {
      if (tearingDownRef.current || mergingTabIdsRef.current.has(tabId)) return;
      const ref = refFor(tabId);
      if (!ref) return;
      mergingTabIdsRef.current.add(tabId);
      void (async () => {
        try {
          if (hasGhostPanelsForDetach([tabId], { reason: 'merge-back' })) {
            await prepareGhostPanelsForDetach([tabId], { reason: 'merge-back' }).catch(
              () => undefined,
            );
          }
          if (tearingDownRef.current) return;
          await mergeSidebarWindowBack(ref.sessionId, tabId);
        } catch (err) {
          clearGhostPanelDetachPrepared([tabId]);
          log.warn('merge tab back failed', { tabId, err });
        } finally {
          mergingTabIdsRef.current.delete(tabId);
        }
      })();
    },
    [refFor],
  );

  // 关页签走与侧边栏同一条流程(插件 onBeforeClose / 确认拦截);页签真的消失后,
  // 上面的 effect 再请 main 摘掉。先在删除页签触发 webview 卸载前完成声明型插件的
  // will-detach 握手,否则等 main 事后发 TEARDOWN 时 webview 已从注册表注销。
  const closeHostedTab = useCallback(
    async (
      tabId: string,
      opts: {
        excludePreparedWebviews?: Set<GhostPanelWebviewHandle>;
        consumeRemainingDeadlineMs?: () => number;
      } = {},
    ) => {
      if (
        tearingDownRef.current ||
        mergingTabIdsRef.current.has(tabId) ||
        closingTabIdsRef.current.has(tabId)
      ) {
        return;
      }
      const ref = refFor(tabId);
      if (!ref) return;
      closingTabIdsRef.current.add(tabId);
      try {
        const excludeWebviews = opts.excludePreparedWebviews;
        if (
          hasGhostPanelsForDetach([tabId], {
            reason: 'teardown',
            excludeWebviews,
          })
        ) {
          const remainingMs = opts.consumeRemainingDeadlineMs?.();
          if (remainingMs === undefined || remainingMs > 0) {
            await prepareGhostPanelsForDetach([tabId], {
              reason: 'teardown',
              deadlineMs: remainingMs,
              excludeWebviews,
              recordPreparedWebviews: excludeWebviews,
            }).catch(() => undefined);
            if (
              tearingDownRef.current ||
              unmountedRef.current ||
              mergingTabIdsRef.current.has(tabId) ||
              !hostedTabIdsRef.current.has(tabId)
            ) {
              return;
            }
          }
        }
        if (ref.sessionId === null || isGlobalTabId(tabId)) {
          if (findGlobalTab(tabId)) removeGlobalTab(tabId);
          return;
        }
        await closeTab(ref.sessionId, tabId);
        // closeTab 成功收尾后立刻重判:此时页签已真正关完,可以放心请 main 摘掉。
        setRecheck((n) => n + 1);
      } finally {
        closingTabIdsRef.current.delete(tabId);
      }
    },
    [refFor],
  );

  /** 原生关窗(红绿灯 / Windows X):关闭窗口里的全部页签;有被否决的就留着。 */
  const closeAllHostedTabs = useCallback(() => {
    if (!assignment || tearingDownRef.current || closingAllRef.current) return;
    const tabsToClose = assignment.tabs.filter(
      (ref) => !mergingTabIdsRef.current.has(ref.tabId) && !closingTabIdsRef.current.has(ref.tabId),
    );
    if (tabsToClose.length === 0) return;
    closingAllRef.current = true;
    void (async () => {
      try {
        const tabIds = tabsToClose.map((ref) => ref.tabId);
        const preparedWebviews = new Set<GhostPanelWebviewHandle>();
        let budgetStartedAt: number | null = null;
        const consumeRemainingDeadlineMs = () => {
          if (budgetStartedAt === null) budgetStartedAt = Date.now();
          return GHOST_PANEL_DETACH_DEADLINE_MS - (Date.now() - budgetStartedAt);
        };
        // 按实际参与握手的 webview 去重，并在 1500ms 总预算内循环复核等待期间新补挂载的后台页签，
        // 不再用单一布尔量跳过尚未挂载的同批页签。
        while (true) {
          if (
            !hasGhostPanelsForDetach(tabIds, {
              reason: 'teardown',
              excludeWebviews: preparedWebviews,
            })
          ) {
            break;
          }
          const remainingMs = consumeRemainingDeadlineMs();
          if (remainingMs <= 0) break;
          const preparedBefore = preparedWebviews.size;
          await prepareGhostPanelsForDetach(tabIds, {
            reason: 'teardown',
            deadlineMs: remainingMs,
            excludeWebviews: preparedWebviews,
            recordPreparedWebviews: preparedWebviews,
          }).catch(() => undefined);
          if (tearingDownRef.current || unmountedRef.current) return;
          if (preparedWebviews.size === preparedBefore) break;
        }
        for (const ref of tabsToClose) {
          if (tearingDownRef.current || unmountedRef.current) return;
          if (!hostedTabIdsRef.current.has(ref.tabId) || mergingTabIdsRef.current.has(ref.tabId)) {
            continue;
          }
          try {
            await closeHostedTab(ref.tabId, {
              excludePreparedWebviews: preparedWebviews,
              consumeRemainingDeadlineMs,
            });
          } catch (err) {
            log.warn('close popped-out tab failed', { tabId: ref.tabId, err });
          }
        }
      } finally {
        closingAllRef.current = false;
      }
    })();
  }, [assignment, closeHostedTab]);

  useEffect(() => {
    return api?.onCloseRequested?.(() => closeAllHostedTabs()) ?? undefined;
  }, [api, closeAllHostedTabs]);

  // 优雅拆卸:收到 main 的 TEARDOWN 后先通知尚未完成存盘握手的声明插件(同一次 mergeBack
  // 进入拆窗的页签自动跳过,不等第二轮),再卸载全部插件面板(触发 webview.remove()、
  // pagehide 与单活许可释放),待 React commit 并执行完子树清理后再回执 teardown-done。
  useEffect(() => {
    let disposed = false;
    const offTeardown = api?.onTeardown?.(() => {
      if (tearingDownRef.current) return;
      tearingDownRef.current = true;
      const tabIds = [...hostedTabIdsRef.current];
      const finalizeTeardown = () => {
        if (disposed) return;
        setHostedTabIds([]);
        setTeardownSeq((n) => n + 1);
      };
      if (!hasGhostPanelsForDetach(tabIds, { reason: 'teardown' })) {
        finalizeTeardown();
        return;
      }
      void (async () => {
        const startedAt = Date.now();
        const preparedWebviews = new Set<GhostPanelWebviewHandle>();
        while (true) {
          const remainingMs = GHOST_PANEL_DETACH_DEADLINE_MS - (Date.now() - startedAt);
          if (
            remainingMs <= 0 ||
            !hasGhostPanelsForDetach(tabIds, {
              reason: 'teardown',
              excludeWebviews: preparedWebviews,
            })
          ) {
            break;
          }
          const preparedBefore = preparedWebviews.size;
          try {
            await prepareGhostPanelsForDetach(tabIds, {
              reason: 'teardown',
              deadlineMs: remainingMs,
              excludeWebviews: preparedWebviews,
              recordPreparedWebviews: preparedWebviews,
            });
          } catch {
            // 握手异常不阻塞优雅拆卸与关窗。
          }
          if (disposed || preparedWebviews.size === preparedBefore) break;
        }
        finalizeTeardown();
      })();
    });
    return () => {
      disposed = true;
      offTeardown?.();
    };
  }, [api]);

  useEffect(() => {
    if (teardownSeq === 0) return;
    void api?.teardownDone?.().catch((err) => {
      log.warn('teardown-done handshake failed', err);
    });
  }, [api, teardownSeq]);

  // ⌘W / Ctrl+W:关闭当前页签(与侧边栏里 ⌘W 关当前页签同义)。
  useCloseShortcutShellOwner();
  useAppShortcut('close-tab-or-window', () => {
    if (tearingDownRef.current || closingAllRef.current) return true;
    if (activeTabId) {
      void closeHostedTab(activeTabId).catch((err) => {
        log.warn('close active popped-out tab failed', { tabId: activeTabId, err });
      });
    }
    return true;
  });

  // 「+」新建的页签:乐观登记为本窗口承载,并请 main 收编(主窗据广播不画它)。
  const handleTabCreated = useCallback(
    (tabId: string) => {
      addHostedTabId(tabId);
      const created = isGlobalTabId(tabId) ? null : sessionId;
      // 不可持久化会话的新页签只存在于本 renderer:带上内存态,窗口崩溃时 main 才能把它交回。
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
          <WindowControls key={windowChromeRevision} onClose={closeAllHostedTabs} />
        </div>
      )}
    </>
  );

  return (
    <div className="flex h-screen flex-col bg-content-area text-foreground">
      <div className="relative flex flex-1 flex-col overflow-hidden">
        {assignment && !tearingDown && (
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
