import { asyncQuestionReplyDisplayText, isAnsweredAsyncQuestionClientId, isAsyncQuestionReplyClientId } from './interaction.js';
import { isRemoteExecBackgroundWakeupClientId, syntheticTriggerKind } from './syntheticTrigger.js';
import { presentationText, type PresentationLocalizer } from './presentationLocalization.js';

export const EXECUTION_PAUSE_LOCK_ID = 'execution-pause';

export function isExecutionPausedLocks(locks?: readonly string[] | null): boolean {
  return Array.isArray(locks) && locks.includes(EXECUTION_PAUSE_LOCK_ID);
}

/** Whether any interaction lock other than `execution-pause` blocks queue editing/reordering/resuming. */
export function hasBlockingQueueInteractionLock(locks?: readonly string[] | null): boolean {
  return Array.isArray(locks) && locks.some((lock) => lock !== EXECUTION_PAUSE_LOCK_ID);
}

export function isQueueEffectivelyPaused(state: {
  queuePaused?: boolean;
  queueInteractionLocks?: readonly string[] | null;
}): boolean {
  return state.queuePaused === true || isExecutionPausedLocks(state.queueInteractionLocks);
}

/**
 * Whether a queued input item should stay hidden from user-facing queue bubbles
 * and panels (answered async question already shown on its card, or internal
 * `cindy_exec` background-command exit wakeup).
 */
export function isHiddenPendingQueueClientId(clientId: unknown): boolean {
  return isAnsweredAsyncQuestionClientId(clientId) || isRemoteExecBackgroundWakeupClientId(clientId);
}

/**
 * Map a visible-queue insertion target index back to the corresponding insertion
 * index in the full `pendingQueue` (preserving the relative position of hidden
 * items that are not rendered in the UI).
 */
export function mapVisibleQueueTargetIndex(
  fullQueue: readonly { clientId: string }[],
  visibleQueue: readonly { clientId: string }[],
  visibleTargetIndex: number,
): number {
  if (visibleTargetIndex < 0) return 0;
  if (visibleTargetIndex >= visibleQueue.length) {
    const lastVisibleId = visibleQueue[visibleQueue.length - 1]?.clientId;
    const lastRawIndex = lastVisibleId
      ? fullQueue.findIndex((item) => item.clientId === lastVisibleId)
      : -1;
    return lastRawIndex >= 0 ? lastRawIndex + 1 : fullQueue.length;
  }
  const anchorId = visibleQueue[visibleTargetIndex]?.clientId;
  const rawIndex = anchorId ? fullQueue.findIndex((item) => item.clientId === anchorId) : -1;
  return rawIndex >= 0 ? rawIndex : fullQueue.length;
}

export interface QueueProjectionLike {
  error: string | null;
  errorRetryText: string | null;
  pendingQueue: readonly unknown[];
  queueAbortPending: boolean;
  queueExpanded: boolean;
  queuePaused: boolean;
  queueInteractionLocks?: readonly string[];
}

export interface QueuePanelSummary {
  detail: string;
  hiddenCount: number;
  hint: string;
  title: string;
  visibleCount: number;
}

export interface QueueRowProjectionLike {
  steeringQueueClientIds: readonly string[];
  queueEditLocks: readonly string[];
  queueInteractionLocks: readonly string[];
  steerUnsupported?: boolean;
}

export type QueueRowActionId = 'moveUp' | 'moveDown' | 'steer' | 'edit' | 'remove';

export interface QueueRowActionPresentation {
  disabled: boolean;
  disabledReason: string | null;
  targetIndex?: number | null;
}

export interface QueueRowPresentation {
  actions: Record<QueueRowActionId, QueueRowActionPresentation>;
  editLocked: boolean;
  hint: string | null;
  interactionLocked: boolean;
  orcaOrigin: boolean;
  steering: boolean;
  /**
   * 合成 UI 指令行的遮蔽标签语义(桌面「失败后继续」等隐藏 prompt 在 session 忙时
   * 会排进 pendingQueue):'continue' = 续跑指令、'generic' = 其它系统指令、null =
   * 普通用户消息。非 null 时渲染层必须用遮蔽标签替代原文(裸 prompt 不能给用户看),
   * 且 edit / steer 已被禁用(任何合成指令都不该被改写;删除/排序保留)。
   */
  syntheticKind: 'continue' | 'generic' | null;
  title: string;
}

export function stopOptionsForProjection(
  projection: Pick<QueueProjectionLike, 'pendingQueue'>,
): { keepQueue?: boolean; pauseQueue?: boolean } | undefined {
  return projection.pendingQueue.length > 0
    ? { keepQueue: true, pauseQueue: true }
    : undefined;
}

export function buildQueuePanelSummary(
  projection: QueueProjectionLike,
  readOnlyReason?: string | null,
  collapsedVisibleRows = 3,
  localizer?: PresentationLocalizer,
): QueuePanelSummary {
  const queueCount = projection.pendingQueue.filter(
    (item) => !isHiddenPendingQueueClientId((item as { clientId?: unknown } | null)?.clientId),
  ).length;
  const expanded = projection.queueExpanded || queueCount <= collapsedVisibleRows;
  const visibleCount = expanded ? queueCount : Math.max(0, collapsedVisibleRows);
  const hiddenCount = Math.max(0, queueCount - visibleCount);

  if (projection.error) {
    return {
      detail: projection.errorRetryText
        ? presentationText(localizer, 'message.queuePresentation.panel.sendFailedRetryable', '发送失败 · 可重试')
        : presentationText(localizer, 'message.queuePresentation.panel.sendFailed', '发送失败'),
      hiddenCount,
      hint: readOnlyReason
        ?? presentationText(localizer, 'message.queuePresentation.panel.errorHint', '先处理队列错误，再继续发送新的消息。'),
      title: presentationText(localizer, 'message.queuePresentation.panel.errorTitle', '队列需要处理'),
      visibleCount,
    };
  }
  if (projection.queueAbortPending) {
    return {
      detail: queueCount > 0
        ? presentationText(localizer, 'message.queuePresentation.panel.abortQueued', `${queueCount} 条消息保留在队列里`, { count: queueCount })
        : presentationText(localizer, 'message.queuePresentation.panel.abortWaiting', '等待桌面端确认停止'),
      hiddenCount,
      hint: readOnlyReason
        ?? presentationText(localizer, 'message.queuePresentation.panel.abortHint', '停止完成前先不要重复发送，保留的消息会继续显示在这里。'),
      title: presentationText(localizer, 'message.queuePresentation.panel.abortTitle', '停止处理中'),
      visibleCount,
    };
  }
  if (isQueueEffectivelyPaused(projection)) {
    return {
      detail: presentationText(localizer, 'message.queuePresentation.panel.pausedDetail', `${queueCount} 条消息等待恢复`, { count: queueCount }),
      hiddenCount,
      hint: readOnlyReason
        ?? presentationText(localizer, 'message.queuePresentation.panel.pausedHint', '点“继续”后会按当前顺序继续发送到桌面端。'),
      title: presentationText(localizer, 'message.queuePresentation.panel.pausedTitle', '队列已暂停'),
      visibleCount,
    };
  }
  return {
    detail: presentationText(localizer, 'message.queuePresentation.panel.defaultDetail', `${queueCount} 条消息 · 按桌面端顺序发送`, { count: queueCount }),
    hiddenCount,
    hint: readOnlyReason
      ?? presentationText(localizer, 'message.queuePresentation.panel.defaultHint', '可调整顺序、插话、编辑或删除普通队列消息。'),
    title: presentationText(localizer, 'message.queuePresentation.panel.defaultTitle', '待发送队列'),
    visibleCount,
  };
}

export function buildQueueRowPresentation(input: {
  busy?: boolean;
  item: { clientId: string; origin?: unknown; text?: string; sourcePlugin?: unknown };
  originalIndex: number;
  projection: QueueRowProjectionLike;
  queueLength: number;
  readOnlyReason?: string | null;
}, localizer?: PresentationLocalizer): QueueRowPresentation {
  const steering = input.projection.steeringQueueClientIds.includes(input.item.clientId);
  const editLocked = input.projection.queueEditLocks.includes(input.item.clientId);
  const executionPaused = isExecutionPausedLocks(input.projection.queueInteractionLocks);
  // `execution-pause` pauses dispatch and steering while still permitting queue
  // edit/reorder/remove in AgentInputCoordinator; other locks remain row-wide.
  const interactionLocked = hasBlockingQueueInteractionLock(input.projection.queueInteractionLocks);
  const orcaOrigin = isOrcaQueueItem(input.item);
  const sessionOrigin = readRecord(input.item.origin)?.kind === 'session'
    && !readRecord(input.item.sourcePlugin)?.pluginId;
  const syntheticKind = syntheticTriggerKind(input.item.text ?? '');
  const moveUpTarget = queueMoveTargetIndex(input.originalIndex, input.queueLength, 'up');
  const moveDownTarget = queueMoveTargetIndex(input.originalIndex, input.queueLength, 'down');
  const baseDisabledReason = queueRowBaseDisabledReason({
    busy: input.busy === true,
    editLocked,
    interactionLocked,
    readOnlyReason: input.readOnlyReason,
    steering,
  }, localizer);
  // 合成指令行只封 edit / steer(对齐桌面 canEdit / canSteer=false),删除与排序
  // 照常——用户可以取消一条排队中的续跑,但不能改写或抢发它的内容。
  const syntheticEditReason = syntheticKind
    ? presentationText(localizer, 'message.queuePresentation.row.syntheticEditDisabled', '系统指令消息不支持编辑或插话发送。')
    : null;
  // 自动化 / 插件排进来的消息(对齐桌面 canEdit / canSteer=false):改写后
  // 落库气泡的来源标签就不再属实;删除与排序照常。
  const autoSentReason = !orcaOrigin && !sessionOrigin && isAutoSentQueueItem(input.item)
    ? presentationText(localizer, 'message.queuePresentation.row.autoSentEditDisabled', '自动发送的消息不支持编辑或插话发送。')
    : null;
  // 协同成员或其他任务发来的消息不能改写(对齐桌面 canEdit=false),但可以插话:插话不改正文与来源。
  const orcaEditReason = orcaOrigin || sessionOrigin
    ? presentationText(localizer, 'message.queuePresentation.row.orcaEditDisabled', '协同消息不支持编辑。')
    : null;
  const executionPausedSteerReason = executionPaused
    ? presentationText(localizer, 'message.queue.paused', '队列已暂停，排队消息不会自动发送')
    : null;
  const steerUnsupportedReason = input.projection.steerUnsupported === true
    ? presentationText(localizer, 'message.queue.steerUnsupportedNotice', '当前引擎不支持插话，排队的消息会在当前这一轮结束后发送。')
    : null;

  return {
    actions: {
      moveUp: queueRowAction(baseDisabledReason, moveUpTarget, presentationText(localizer, 'message.queuePresentation.row.first', '已经是队列第一条。')),
      moveDown: queueRowAction(baseDisabledReason, moveDownTarget, presentationText(localizer, 'message.queuePresentation.row.last', '已经是队列最后一条。')),
      steer: queueRowAction(baseDisabledReason ?? executionPausedSteerReason ?? steerUnsupportedReason ?? syntheticEditReason ?? autoSentReason),
      edit: queueRowAction(baseDisabledReason ?? syntheticEditReason ?? autoSentReason ?? orcaEditReason),
      remove: queueRowAction(baseDisabledReason),
    },
    editLocked,
    hint: queueRowHint({
      editLocked,
      interactionLocked,
      readOnlyReason: input.readOnlyReason,
      steering,
      syntheticKind,
    }, localizer),
    interactionLocked,
    orcaOrigin,
    steering,
    syntheticKind,
    title: steering
      ? presentationText(localizer, 'message.queuePresentation.row.steering', '插话发送中')
      : orcaOrigin
        ? presentationText(localizer, 'message.queuePresentation.row.orcaTitle', `协同队列 ${input.originalIndex + 1}`, { index: input.originalIndex + 1 })
        : presentationText(localizer, 'message.queuePresentation.row.title', `队列 ${input.originalIndex + 1}`, { index: input.originalIndex + 1 }),
  };
}

export function queueMoveTargetIndex(
  currentIndex: number,
  queueLength: number,
  direction: 'up' | 'down',
): number | null {
  if (!Number.isInteger(currentIndex) || !Number.isInteger(queueLength)) return null;
  if (currentIndex < 0 || currentIndex >= queueLength) return null;
  if (direction === 'up') return currentIndex > 0 ? currentIndex - 1 : null;
  return currentIndex < queueLength - 1 ? currentIndex + 2 : null;
}

export function isOrcaQueueItem(
  item: Pick<{ origin?: unknown }, 'origin'>,
): boolean {
  const origin = readRecord(item.origin);
  return origin?.kind === 'orca';
}

/**
 * 自动化(scheduler)、其他任务经工具(session)或插件任务(主机盖章的 sourcePlugin)
 * 排进来的消息。Orca 消息另有来源标题与文案。
 */
export function isAutoSentQueueItem(
  item: { origin?: unknown; sourcePlugin?: unknown },
): boolean {
  const kind = readRecord(item.origin)?.kind;
  if (kind === 'scheduler' || kind === 'session') return true;
  const plugin = readRecord(item.sourcePlugin);
  return typeof plugin?.pluginId === 'string' && plugin.pluginId.trim().length > 0;
}

/**
 * 排队条目给人看的正文。自动化调度或其他任务经工具发来（origin.kind 为 scheduler /
 * session）的条目，`text` 是发给 Agent 的原文——可能带静默运行协议等只给 Agent 的内容
 * （来源身份不再写进正文，而是派发时在 wire 消息上另加统一的 `[消息来源]` 说明）——
 * 可见正文以落库的 `persistedContent` 为准；带附件时落库是主机构造的
 * `{text, images, files}` 信封，取其中 text（只在确有附件时解包，正文本身是 JSON 的消息
 * 原样显示）。异步问题的回答同样以落库正文为准：`text` 是发给 Agent 的原生回答格式与
 * 延迟回答说明，落库的是「题目 + 回答」。其它条目沿用 `text`。桌面排队面板、手机待发送
 * 气泡与共享访客投影共用此判据。
 */
export function queueItemVisibleText(item: QueueVisibleTextItem): string {
  const { text, replaceRanges } = queueItemVisibleSource(item);
  return replaceRanges ? replacePastedRanges(text, replaceRanges) : text;
}

type QueueVisibleTextItem = {
  clientId?: string;
  text?: string;
  persistedContent?: string;
  files?: readonly unknown[];
  origin?: unknown;
  sourcePlugin?: unknown;
  chatMessage?: { pastedTextRanges?: readonly { start: number; end: number; display: string }[] };
};

/**
 * 与 `queueItemVisibleText` 同一判据，但不替换粘贴段：返回未折叠的可见正文，
 * 以及（正文是信封里的 text 时）它对应的 `pastedTextRanges`。需要自己按范围渲染
 * 粘贴标签的界面（桌面待发气泡）用它，避免范围与已折叠的正文错位。
 */
export function queueItemVisibleSource(item: QueueVisibleTextItem): {
  text: string;
  replaceRanges: readonly { start: number; end: number; display: string }[] | null;
} {
  const text = item.text ?? '';
  if (isAsyncQuestionReplyClientId(item.clientId)) {
    return { text: asyncQuestionReplyDisplayText(persistedUserText(item.persistedContent) ?? text), replaceRanges: null };
  }
  if (!isAutoSentQueueItem(item)) return { text, replaceRanges: null };
  const persisted = item.persistedContent ?? text;
  const ranges = item.chatMessage?.pastedTextRanges;
  if (!item.files?.length && !ranges?.length) return { text: persisted, replaceRanges: null };
  try {
    const envelope = JSON.parse(persisted) as unknown;
    const envelopeText = readRecord(envelope)?.text;
    if (typeof envelopeText === 'string') {
      return {
        text: envelopeText,
        replaceRanges: ranges?.length && rangesFit(envelopeText, ranges) ? ranges : null,
      };
    }
  } catch {
    // Not an envelope: the persisted row is already the visible text.
  }
  return { text: persisted, replaceRanges: null };
}

/** Queue items from a client wrap their text in a `{text, images, files}` envelope; the Host stores plain text. */
function persistedUserText(persisted: string | undefined): string | undefined {
  if (!persisted?.startsWith('{')) return persisted || undefined;
  try {
    const envelopeText = readRecord(JSON.parse(persisted) as unknown)?.text;
    return typeof envelopeText === 'string' ? envelopeText : persisted;
  } catch {
    return persisted;
  }
}

function rangesFit(
  text: string,
  ranges: readonly { start: number; end: number; display: string }[],
): boolean {
  let cursor = 0;
  for (const range of ranges) {
    if (!Number.isInteger(range.start) || !Number.isInteger(range.end)
      || range.start < cursor || range.end <= range.start || range.end > text.length
      || typeof range.display !== 'string') return false;
    cursor = range.end;
  }
  return true;
}

function replacePastedRanges(
  text: string,
  ranges: readonly { start: number; end: number; display: string }[],
): string {
  let cursor = 0;
  const parts: string[] = [];
  for (const range of ranges) {
    parts.push(text.slice(cursor, range.start), range.display);
    cursor = range.end;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function queueRowAction(
  baseDisabledReason: string | null,
  targetIndex?: number | null,
  boundaryReason?: string,
): QueueRowActionPresentation {
  if (baseDisabledReason) {
    return {
      disabled: true,
      disabledReason: baseDisabledReason,
      ...(targetIndex !== undefined ? { targetIndex } : {}),
    };
  }
  if (targetIndex === null) {
    return {
      disabled: true,
      disabledReason: boundaryReason ?? '当前操作不可用。',
      targetIndex,
    };
  }
  return {
    disabled: false,
    disabledReason: null,
    ...(targetIndex !== undefined ? { targetIndex } : {}),
  };
}

function queueRowBaseDisabledReason(input: {
  busy: boolean;
  editLocked: boolean;
  interactionLocked: boolean;
  readOnlyReason?: string | null;
  steering: boolean;
}, localizer?: PresentationLocalizer): string | null {
  if (input.readOnlyReason) return input.readOnlyReason;
  if (input.busy) return presentationText(localizer, 'message.queuePresentation.row.busy', '队列操作同步中，完成后再继续操作。');
  if (input.steering) return presentationText(localizer, 'message.queuePresentation.row.steeringDisabled', '插话正在发送到当前 turn，等待桌面端回流后再操作。');
  if (input.editLocked) return presentationText(localizer, 'message.queuePresentation.row.editLocked', '这条队列消息正在编辑中，完成后再操作。');
  if (input.interactionLocked) return presentationText(localizer, 'message.queuePresentation.row.interactionLocked', '队列正在被其它操作锁定，完成后再操作。');
  return null;
}

function queueRowHint(input: {
  editLocked: boolean;
  interactionLocked: boolean;
  readOnlyReason?: string | null;
  steering: boolean;
  syntheticKind?: 'continue' | 'generic' | null;
}, localizer?: PresentationLocalizer): string | null {
  if (input.readOnlyReason) return input.readOnlyReason;
  if (input.syntheticKind) return presentationText(localizer, 'message.queuePresentation.row.syntheticHint', '这是系统自动生成的指令，可以取消，但不能编辑或插话发送。');
  if (input.steering) return presentationText(localizer, 'message.queuePresentation.row.steeringHint', '插话正在发送到当前 turn，暂时不能编辑或移动。');
  if (input.editLocked) return presentationText(localizer, 'message.queuePresentation.row.editHint', '这条消息正在编辑中，桌面端会暂停自动发送。');
  if (input.interactionLocked) return presentationText(localizer, 'message.queuePresentation.row.interactionHint', '队列正在被排序或其它交互锁定，暂时不能编辑。');
  return null;
}

export type QueueSteerExclusion = 'scheduler' | 'plugin' | 'coordination' | 'settings' | 'held' | 'editing' | 'pending' | 'synthetic' | 'unavailable';
export interface QueueSteerPreview {
  token: string | null;
  rows: { clientId: string; reason: QueueSteerExclusion | null }[];
}
export interface QueueSteerResult {
  steered: number;
  remaining: number;
}
