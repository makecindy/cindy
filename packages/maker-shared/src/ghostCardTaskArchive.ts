/**
 * 插件卡片上的归档任务按钮(data-ghost-task-archive)与任务页之间的约定,电脑端与手机端共用。
 * 每个客户端用 createGhostCardTaskAutoArchive() 建一份自己的状态(只在内存)。
 *
 * - 点按钮:卡片只发出「归档这个任务」的请求,由打开这个任务的任务页走与该端其它入口
 *   同一套归档流程(带确认)。插件拿不到这个能力。
 * - 合并后自动归档:普通任务页登记「这里离开时可以自动归档」;任务里有卡片(可以不止一张)
 *   上有插件标了 -auto 的 PR，且宿主确认任务全部关联 PR 已合并时，自动归档进入待生效，卡片上显示提示和
 *   「取消」。
 *   - 打开并离开任务后重新向宿主核对资格。尚未合并的 PR 随后再查，重新打开任务则取消在途检查。
 *   - 用户点了「取消」,或待生效之后这个任务里出现了用户发的消息(电脑、手机、IM 都算,
 *     自动化与插件代发的不算),本次就取消:提示改为「本次不会自动归档」,离开时不归档,手动的归档按钮照旧可用。
 *     取消一直保留到任务里不再有符合条件的卡片(PR 重新打开、关了开关),之后重新开始。
 *   状态只在内存里,重启或刷新后不保留:下次打开任务时重新登记。
 */

export type TaskPrArchiveStatus = 'disabled' | 'waiting' | 'ready';
/** Opaque revision of the host's latest human message. Older per-card reads lack it. */
export interface TaskArchiveSnapshot {
  status: TaskPrArchiveStatus;
  /** A waiting response may be inconclusive; only this evidence releases continuation protection. */
  hasUnmergedPr?: true;
  /** No effective card opts in, rather than just temporarily being unable to archive. */
  optedOut?: true;
  humanRevision?: string;
}

export type ReadTaskArchiveStatus = () => Promise<TaskPrArchiveStatus>;
type LeaveCheck = (isCurrent: () => boolean, readStatus: ReadTaskArchiveStatus) => Promise<'waiting' | void>;
interface Departure {
  continuedWithoutCard: boolean;
  read: () => Promise<TaskArchiveSnapshot>;
  isOwnerCurrent: () => boolean;
}

type Listener = (sessionId: string) => void;

export type GhostCardTaskAutoArchiveState = 'inactive' | 'pending' | 'cancelled';

export interface GhostCardTaskAutoArchive {
  /** 卡片上的归档按钮被点了:交给打开这个任务的任务页。 */
  requestArchive(sessionId: string): void;
  onArchiveRequest(listener: Listener): () => void;
  /** 自动归档的状态变了(登记、待生效、取消):卡片据此重画提示。 */
  onChange(listener: Listener): () => void;
  /** 登记任务视图。注销最后一个视图时，返回本次是否在没有卡片判据时继续发过消息。 */
  enable(sessionId: string): () => boolean;
  /** 一张卡片是否(不再)符合自动归档:宿主查到已合并、插件标了 -auto。 */
  setArmed(sessionId: string, cardId: string, on: boolean, observedMerge?: boolean): void;
  /** 当前符合条件的卡片(手机离开时据此重新核对宿主的最新判断)。 */
  armedCards(sessionId: string): string[];
  /** 展示沿用现有取消记录；不新增持久状态，也不改变离开任务时的归档判据。 */
  getState(sessionId: string): GhostCardTaskAutoArchiveState;
  /** 当前是否等待离开后自动归档。 */
  isPending(sessionId: string): boolean;
  /** 本次不自动归档(用户点了取消,或在任务里发了消息)。 */
  cancel(sessionId: string): void;
  /** 真人发送入口，不依赖历史加载。未确认合并时先记在本次访问。 */
  cancelPending(sessionId: string): void;
  /**
   * 任务页报告最后一条用户发的消息。待生效之后它变了就取消本次;待生效时还不知道的,以第一次
   * 报告为准。只在历史加载完成后报告,免得「还没读到」被当成「来了新消息」。
   */
  noteUserMessage(sessionId: string, clientId: string | null): void;
  /** Last view left. Only an explicitly enabled, unmerged PR warrants a later check. */
  checkAfterLeave(sessionId: string, departure: Departure, check: LeaveCheck): void;
}

export function createGhostCardTaskAutoArchive(): GhostCardTaskAutoArchive {
  const archiveRequests = new Set<Listener>();
  const changeListeners = new Set<Listener>();
  /** 可以自动归档的任务页(按任务计数:同一任务可能有不止一个视图)。 */
  const enabledViews = new Map<string, { count: number; lastMessage?: string | null; continuedWithoutCard: boolean }>();
  /**
   * 待生效:按任务记着哪些卡片符合条件(任一张符合就待生效,一张退出不影响其它张),以及进入
   * 待生效时最后一条用户消息的 clientId(undefined = 当时还不知道)。
   */
  const armed = new Map<string, { cards: Set<string>; baseline: string | null | undefined }>();
  const left = new Map<string, { timer?: ReturnType<typeof setTimeout> }>();
  const stopChecking = (id: string) => {
    clearTimeout(left.get(id)?.timer);
    left.delete(id);
  };
  const cancelled = new Set<string>();

  const changed = (sessionId: string): void => {
    for (const listener of changeListeners) listener(sessionId);
  };
  const clearCycle = (sessionId: string): boolean => {
    const wasArmed = armed.delete(sessionId);
    const wasCancelled = cancelled.delete(sessionId);
    return wasArmed || wasCancelled;
  };
  const getState = (sessionId: string): GhostCardTaskAutoArchiveState => {
    if (!enabledViews.has(sessionId) || !armed.has(sessionId)) return 'inactive';
    return cancelled.has(sessionId) ? 'cancelled' : 'pending';
  };
  const isPending = (sessionId: string) => getState(sessionId) === 'pending';
  const cancel = (sessionId: string): void => {
    stopChecking(sessionId);
    if (cancelled.has(sessionId)) return;
    cancelled.add(sessionId);
    changed(sessionId);
  };

  return {
    requestArchive(sessionId) {
      for (const listener of archiveRequests) listener(sessionId);
    },
    onArchiveRequest(listener) {
      archiveRequests.add(listener);
      return () => { archiveRequests.delete(listener); };
    },
    onChange(listener) {
      changeListeners.add(listener);
      return () => { changeListeners.delete(listener); };
    },
    enable(sessionId) {
      stopChecking(sessionId);
      const view = enabledViews.get(sessionId) ?? { count: 0, continuedWithoutCard: false };
      view.count += 1;
      enabledViews.set(sessionId, view);
      changed(sessionId);
      return () => {
        view.count -= 1;
        if (view.count > 0) return false;
        enabledViews.delete(sessionId);
        changed(sessionId);
        return view.continuedWithoutCard;
      };
    },
    setArmed(sessionId, cardId, on, observedMerge) {
      const entry = armed.get(sessionId);
      if (on) {
        if (!entry) {
          const view = enabledViews.get(sessionId);
          // A card that actually observed the merge starts a new cycle. Merely
          // loading an already-merged card must not clear a card-free cancellation.
          if (observedMerge && view) clearCycle(sessionId);
          armed.set(sessionId, { cards: new Set([cardId]), baseline: view?.lastMessage });
          // Once the card qualifies, the task's cancellation owns the reply protection.
          if (view?.continuedWithoutCard) {
            view.continuedWithoutCard = false;
            if (!observedMerge) cancelled.add(sessionId);
          }
          changed(sessionId);
        } else entry.cards.add(cardId);
        return;
      }
      if (!entry?.cards.delete(cardId) || entry.cards.size > 0) return;
      // 任务里最后一张符合条件的卡片也退出了:清除本次取消状态,下次重新开始。
      if (clearCycle(sessionId)) changed(sessionId);
    },
    armedCards(sessionId) {
      return [...(armed.get(sessionId)?.cards ?? [])];
    },
    getState,
    isPending,
    cancel,
    cancelPending(sessionId) {
      if (isPending(sessionId)) cancel(sessionId);
      else {
        const view = enabledViews.get(sessionId);
        if (view && !armed.has(sessionId)) view.continuedWithoutCard = true;
      }
    },
    noteUserMessage(sessionId, clientId) {
      const view = enabledViews.get(sessionId);
      if (!view) return; // Once left, only the host's persisted revision can prove a reply.
      const entry = armed.get(sessionId);
      if (clientId === null && (view.lastMessage != null || entry?.baseline != null)) return;
      if (!entry && clientId !== null && view.lastMessage !== undefined && clientId !== view.lastMessage)
        view.continuedWithoutCard = true;
      view.lastMessage = clientId;
      if (!entry) return;
      if (entry.baseline === undefined) entry.baseline = clientId;
      else if (entry.baseline !== clientId) cancel(sessionId);
    },
    checkAfterLeave(sessionId, { continuedWithoutCard, read, isOwnerCurrent }, check) {
      if (enabledViews.has(sessionId) || !isOwnerCurrent()) return;
      stopChecking(sessionId);
      const visit: { timer?: ReturnType<typeof setTimeout> } = {};
      left.set(sessionId, visit);
      const ownsVisit = () => left.get(sessionId) === visit;
      const current = () => ownsVisit() && isOwnerCurrent();
      let baseline: string | undefined;
      let confirmedMerged = false;
      const readStatus: ReadTaskArchiveStatus = async () => {
        if (!current()) return 'disabled';
        const { status, hasUnmergedPr, optedOut, humanRevision } = await read();
        if (!current()) return 'disabled';
        if ((status === 'waiting' && hasUnmergedPr) || (status === 'disabled' && optedOut)) {
          confirmedMerged = false;
          continuedWithoutCard = false;
          if (clearCycle(sessionId)) changed(sessionId);
        }
        if (status === 'disabled' || cancelled.has(sessionId)) return 'disabled';
        baseline ??= humanRevision;
        const continuedAfterLeave = baseline !== humanRevision;
        // Once the host has confirmed the merge, a reply outlives this particular visit.
        if ((continuedWithoutCard && status === 'ready') || (confirmedMerged && continuedAfterLeave)) {
          cancel(sessionId);
          return 'disabled';
        }
        if (status === 'ready') confirmedMerged = true;
        return continuedAfterLeave ? 'disabled' : status;
      };
      const run = async () => {
        try {
          if (current() && await check(current, readStatus) === 'waiting' && current()) {
            visit.timer = setTimeout(() => void run(), 5 * 60_000);
            return;
          }
        } catch {
          // Unknown eligibility or a departed owner never authorizes an archive.
        }
        if (ownsVisit()) stopChecking(sessionId);
      };
      void run();
    },
  };
}
