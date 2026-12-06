/**
 * sessionScrollStore — 每个会话「上次浏览位置」的内存快照表。
 * ---------------------------------------------------------------------------
 * 背景:切会话时父组件用 key={sessionId} 强制 MessageStream 整体卸载再重建,
 * 组件内部所有滚动状态归零。要支持「切回某个会话时回到上次浏览位置」,位置就
 * 不能存在组件内,得放到组件外的这张表里。
 *
 * 设计:
 *   - 纯内存 Map,只活在 app 运行期,重启清空 —— 与「来回切着看」的使用场景
 *     吻合,不必落盘(也避免持久化跨版本失效 / DOM 结构变化导致旧锚点失效)。
 *   - 锚点用 render-item 的 stable key + 该 item 顶端被滚到视口上方的像素偏移,
 *     而非绝对 scrollTop —— 绝对值在图片 / markdown 异步加载改变上方高度后会失真,
 *     按条目相对定位才稳。
 */

import { bookmarkHistoryReadingTail, historyReadingTailChanged, type HistoryReadingTail } from '@cindy/maker-shared/message-window';

/** 一个会话的滚动位置快照。 */
export interface SessionScrollSnapshot {
  /** 渲染窗口起始锚点(MessageStream 的 firstVisibleItemKey)。
   *  null = 默认窗口(末尾若干 item);非 null = 用户曾向上扩窗到更早的位置,
   *  还原时需要先把窗口重建到这里,viewportTopKey 才会落在窗口内。 */
  windowAnchorKey: string | null;
  /** 离开时视口顶端那条 render-item 的 stable key。 */
  viewportTopKey: string;
  /** 条目顶端相对视口的偏移；负值保留视口顶部到条目之间的间距。 */
  offset: number;
  /** Visible message inside a work group; optional for older snapshots. */
  messageClientId?: string;
  /** Source message used to reload an evicted reading position. */
  restoreClientId?: string;
  messageOffset?: number;
  /** Intrinsic estimates for the last mounted window, valid at this content width. */
  itemHeights?: { width: number; byKey: Record<string, number> };
  /** 离开时是否贴在底部。true 时不需要还原,重建后正常 pin 到底即可。 */
  isNearBottom: boolean;
  /** 离开时源历史的尾部，不依赖已加载的详情。 */
  readingTail?: HistoryReadingTail;
  /** 当前渲染窗口覆盖的最老原始消息 clientId(窗口首 item 的首个源行)。
   *  渲染窗口外的原始行没有 DOM —— store 裁剪活动视图的窗口时只允许裁到它
   *  之下;折叠/隐藏让「贴底」不再等价于「前缀离屏」,必须按窗口覆盖裁。
   *  窗口未建立或旧版快照无此字段时缺省,store 侧保守不裁。 */
  windowFloorClientId?: string;
  /** 每个挂载视图(MessageStream mount)的渲染窗口地板;同会话多面板各自跟踪。 */
  renderFloorsByView?: Record<string, string>;
  /**
   * render-window-bidirectional: 锚定窗口的向后 item 上界。
   * 仅在 windowAnchorKey !== null 时写入；null 表示旧版快照（无此字段）或默认窗口。
   * 还原时用于重建足够大的窗口，确保 viewportTopKey 落在 DOM 中。
   */
  anchoredForwardCount?: number;
}

interface SessionViewMemory {
  scroll?: SessionScrollSnapshot;
  /**
   * 当前缓存消息窗口是否已经成功完成过一轮自动历史补载。
   *
   * 这里只记 completed,不记精确轮数:一次 mount 可能只拉 1 页就撑满视口,
   * 离开时消息缓存又会裁掉刚补进来的前缀。若下次 mount 从 1/5 继续算,
   * 仍会把同一页历史重新拉一遍。重挂载时应把自动预算整体视作已用完;
   * 用户明确上滑 / 翻页的加载路径不读取这个标记,仍可继续加载。缓存窗口被
   * 整体丢弃时清除此标记,让新窗口重新获得一次自动补载预算。
   */
  automaticHistoryLoadCompleted?: true;
}

const store = new Map<string, SessionViewMemory>();
const bookmarkWriters = new Map<string, Set<() => void>>();

export function sessionScrollKey(sessionId: string, deviceId?: string | null): string {
  return deviceId ? JSON.stringify([deviceId, sessionId]) : sessionId;
}

export function subscribeSessionScrollInvalidation(key: string, invalidate: () => void): () => void {
  const writers = bookmarkWriters.get(key) ?? new Set<() => void>();
  writers.add(invalidate);
  bookmarkWriters.set(key, writers);
  return () => {
    writers.delete(invalidate);
    if (writers.size === 0) bookmarkWriters.delete(key);
  };
}

export function invalidateSessionScrollBookmark(sessionId: string, deviceId?: string | null): void {
  const key = sessionScrollKey(sessionId, deviceId);
  resetSessionScrollToLatest(key);
  bookmarkWriters.get(key)?.forEach((invalidate) => invalidate());
}

export function saveSessionScroll(sessionId: string, snapshot: SessionScrollSnapshot): void {
  const previous = store.get(sessionId);
  // 滚动保存不知道渲染地板:整体替换会抹掉所有挂载视图的地板,之后跟随面的
  // 字段级更新只会重建自己那份 —— 双面板下深读者的地板丢失,下一拍会裁掉它
  // 仍在渲染的行。地板由 updateRenderWindowFloor 单独维护,这里保留旧值。
  const retainedFloors = snapshot.renderFloorsByView ?? previous?.scroll?.renderFloorsByView;
  const readingTail = snapshot.readingTail;
  const bookmark = readingTail?.hasEarlier
    ? { ...snapshot, readingTail: bookmarkHistoryReadingTail(readingTail) } : snapshot;
  const scroll = retainedFloors ? { ...bookmark, renderFloorsByView: retainedFloors } : bookmark;
  store.set(sessionId, { ...previous, scroll });
}

/** 字段级更新裁剪地板 —— 渲染窗口推进时由 MessageStream 调用。
 *  自动跟随(pinToBottom)的程序化滚动不走滚动保存分支,只靠 saveSessionScroll
 *  会让一直跟随的视图永远没有地板快照;这里只 merge 该字段,不碰阅读位置
 *  (isNearBottom/锚点),否则会把上翻读者的位置写成贴底。 */
export function updateRenderWindowFloor(
  sessionId: string,
  windowFloorClientId: string,
  viewId?: string,
): void {
  const previous = store.get(sessionId);
  const scroll: SessionScrollSnapshot = previous?.scroll ?? {
    // 从未存过快照的视图按默认窗口(贴底)起步;这些占位字段不会被消费 ——
    // 地板更新不触发还原,还原只看 isNearBottom(始终为 true → pin 到底)。
    windowAnchorKey: null,
    viewportTopKey: '',
    offset: 0,
    isNearBottom: true,
  };
  // 带 viewId 的写入按视图记录:同会话双面板(如 Orca worker 面板 + 侧栏)各自维护
  // 地板,裁剪聚合所有视图;单槽 windowFloorClientId 仅作旧快照回退,仍是最后写入者。
  const renderFloorsByView = viewId
    ? { ...scroll.renderFloorsByView, [viewId]: windowFloorClientId }
    : scroll.renderFloorsByView;
  store.set(sessionId, { ...previous, scroll: { ...scroll, windowFloorClientId, renderFloorsByView } });
}

/** 挂载视图卸载时移除自己的地板;视图集合空时不影响单槽回退字段。 */
export function clearRenderWindowFloor(sessionId: string, viewId: string): void {
  const previous = store.get(sessionId);
  const scroll = previous?.scroll;
  if (!scroll?.renderFloorsByView || !(viewId in scroll.renderFloorsByView)) return;
  const next = { ...scroll };
  const { [viewId]: _removed, ...rest } = scroll.renderFloorsByView;
  if (Object.keys(rest).length > 0) next.renderFloorsByView = rest;
  else delete next.renderFloorsByView;
  store.set(sessionId, { ...previous, scroll: next });
}

export function readSessionScroll(sessionId: string): SessionScrollSnapshot | undefined {
  return store.get(sessionId)?.scroll;
}

/**
 * 判断已保存的阅读位置快照在重进会话时是否仍应还原：
 * - 离开时本就在底部 → 不还原，直接落到最新消息；
 * - 离开期间会话末尾出现了新消息 → 不再停留在旧历史，改落到最新消息；
 * - 主动上翻阅读历史且无新消息 → 保留阅读位置还原。
 */
export function shouldRestoreSessionScrollSnapshot(
  snapshot: SessionScrollSnapshot | undefined,
  currentTail: HistoryReadingTail | undefined,
): boolean {
  if (!snapshot || snapshot.isNearBottom !== false) return false;
  return !historyReadingTailChanged(snapshot.readingTail, currentTail);
}

/** 记录当前缓存消息窗口已经成功推进过一次自动历史补载。 */
export function markSessionAutomaticHistoryLoadCompleted(sessionId: string): void {
  const previous = store.get(sessionId);
  store.set(sessionId, { ...previous, automaticHistoryLoadCompleted: true });
}

/** 缓存消息窗口被整体重建时,恢复该会话的自动补载预算并保留滚动快照。 */
export function resetSessionAutomaticHistoryLoadCompletion(sessionId: string): void {
  const previous = store.get(sessionId);
  if (!previous?.automaticHistoryLoadCompleted) return;
  const next = { ...previous };
  delete next.automaticHistoryLoadCompleted;
  if (next.scroll) store.set(sessionId, next);
  else store.delete(sessionId);
}

/**
 * 为一次新的 MessageStream mount 恢复自动补载计数。
 * 当前缓存窗口已经完成过补载时直接返回上限,避免切走再切回后重启同一轮补载。
 */
export function restoreSessionAutomaticHistoryLoadAttempts(
  sessionId: string | null | undefined,
  maxAttempts: number,
): number {
  if (!sessionId) return 0;
  return store.get(sessionId)?.automaticHistoryLoadCompleted ? maxAttempts : 0;
}

export function clearSessionScroll(sessionId: string): void {
  store.delete(sessionId);
  bookmarkWriters.get(sessionId)?.forEach((invalidate) => invalidate());
}

/**
 * Reset saved reading-position restore for a session so its next mount opens at
 * the latest messages, while preserving active render-window floors and
 * automatic history-load completion state.
 */
export function resetSessionScrollToLatest(sessionId: string): void {
  const previous = store.get(sessionId);
  if (!previous?.scroll) return;
  const { windowFloorClientId, renderFloorsByView } = previous.scroll;
  if (windowFloorClientId || renderFloorsByView) {
    store.set(sessionId, {
      ...previous,
      scroll: {
        windowAnchorKey: null,
        viewportTopKey: '',
        offset: 0,
        isNearBottom: true,
        ...(windowFloorClientId ? { windowFloorClientId } : {}),
        ...(renderFloorsByView ? { renderFloorsByView } : {}),
      },
    });
    return;
  }
  if (previous.automaticHistoryLoadCompleted) {
    const next = { ...previous };
    delete next.scroll;
    store.set(sessionId, next);
    return;
  }
  store.delete(sessionId);
}
