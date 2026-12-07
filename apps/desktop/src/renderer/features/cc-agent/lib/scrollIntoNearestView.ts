import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

/**
 * scrollIntoNearestView — 把目标元素滚进 viewport 的统一封装
 * ---------------------------------------------------------------------------
 * 通用约定:
 *   - block: 'nearest' —— 已可见时滚动距离为 0,不触发任何动画
 *   - behavior 由 prefers-reduced-motion 决定 —— 启用减弱动画的用户拿到
 *     instant scroll;否则 smooth animation。matchMedia 同步 API,Electron
 *     renderer 永远在浏览器环境,typeof window 检查仅做 SSR-safety 兜底
 *
 * 调用方负责传 element(可能为 null,helper 内部短路)。常见来源:
 *   - useRef.current
 *   - document.querySelector('[data-session-id="..."]')
 */
export function scrollIntoNearestView(el: Element | null | undefined): void {
  if (!el) return;
  el.scrollIntoView({
    block: 'nearest',
    behavior: scrollBehavior(),
  });
}

function scrollBehavior(): ScrollBehavior {
  const reduceMotion =
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  return reduceMotion ? 'auto' : 'smooth';
}

/** 侧栏列表滚动后顶部渐隐带的高度(px):遮罩与定位留白共用。 */
export const SIDEBAR_TOP_FADE_PX = 24;

/**
 * 定位项目(命令面板回车、项目链接)时把项目组滚进侧栏可视区。
 * 组放得下时与 nearest 一致,只滚最少距离;组比可视区高时改为把项目标题行对齐到顶部 ——
 * nearest 从下往上定位只对齐组的底边,项目名会停在可视区上方。
 * 顶部留出渐隐带高度,标题不会落进遮罩里发灰。
 */
export function scrollProjectGroupIntoView(
  container: HTMLElement | null | undefined,
  group: Element | null | undefined,
): void {
  if (!container || !group) return;
  const view = container.getBoundingClientRect();
  const top = view.top + SIDEBAR_TOP_FADE_PX;
  const groupRect = group.getBoundingClientRect();
  const headerRect = (group.querySelector('[data-project-header]') ?? group).getBoundingClientRect();
  let delta = 0;
  if (groupRect.height <= view.bottom - top) {
    if (groupRect.top < top) delta = groupRect.top - top;
    else if (groupRect.bottom > view.bottom) delta = groupRect.bottom - view.bottom;
  } else if (headerRect.top < top || headerRect.bottom > view.bottom) {
    delta = headerRect.top - top;
  }
  if (delta === 0) return;
  container.scrollTo({ top: container.scrollTop + delta, behavior: scrollBehavior() });
}

/** The open task unpinned in the commit whose effects are running now (see useMarkActiveTaskUnpinned). */
let activeTaskUnpinnedInCommit: string | null = null;

/**
 * Called by the sidebar with the open task and whether it is pinned. When the pin is removed, the
 * task's row remounts elsewhere: in the main list, or under its project when the project is pinned
 * too. Reading the pin from the task data (not from which row unmounted) also covers a collapsed
 * pinned section, where the task had no row. The mark is set in a layout effect, which runs before
 * any passive effect of the commit, and cleared in a passive effect, which for this parent runs
 * after the passive effects of the rows below it; so only rows mounting in that commit see it.
 */
export function useMarkActiveTaskUnpinned(sessionId: string | undefined, pinned: boolean): void {
  const previous = useRef({ sessionId, pinned });
  useLayoutEffect(() => {
    const was = previous.current;
    previous.current = { sessionId, pinned };
    if (sessionId && was.sessionId === sessionId && was.pinned && !pinned) {
      activeTaskUnpinnedInCommit = sessionId;
    }
  }, [sessionId, pinned]);
  useEffect(() => {
    activeTaskUnpinnedInCommit = null;
  }, [sessionId, pinned]);
}

/**
 * The open task's row scrolls itself into view when it becomes active, or mounts already active
 * (a project or section expanding around it). In the inbox a row also remounts when its task moves
 * to another section (e.g. a reply sends it from Pending to Working); that move must not scroll
 * the sidebar (2026-11-18 user decision), so in the inbox only becoming active scrolls.
 * Unpinning (from any device or entry point) remounts the open task's row outside the pinned rows;
 * that move must not scroll either, while pinning still reveals the task at the top
 * (2026-12-07 user decision).
 */
export function useScrollActiveRowIntoView(
  ref: RefObject<Element | null>,
  isActive: boolean,
  { navigationOnly, inboxMode }: { navigationOnly: boolean; inboxMode: boolean },
): void {
  const mounted = useRef(false);
  useEffect(() => {
    const mounting = !mounted.current;
    mounted.current = true;
    const row = ref.current;
    if (!row || !isActive || navigationOnly || (mounting && inboxMode)) return;
    const sessionId = row.getAttribute('data-session-id');
    if (mounting && sessionId != null && sessionId === activeTaskUnpinnedInCommit) return;
    // Opening a pinned task can activate two rows. Keep the sidebar at the copy the user chose.
    const focusedRow = row.ownerDocument.activeElement?.closest('[data-sidebar-session-row="true"]');
    if (focusedRow && focusedRow !== row &&
        focusedRow.getAttribute('data-session-id') === sessionId) return;
    scrollIntoNearestView(row);
  // navigationOnly / inboxMode are fixed for a mounted row; only a change of isActive scrolls.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isActive]);
}
