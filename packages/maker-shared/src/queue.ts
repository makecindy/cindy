import { isRealAutomationOrigin, sanitizeSourceMessageClientId } from './messageSource.js';
import { asyncQuestionReplyDisplayText, isAnsweredAsyncQuestionClientId, isAsyncQuestionReplyClientId } from './interaction.js';
import { isRemoteExecBackgroundWakeupClientId, syntheticTriggerKind } from './syntheticTrigger.js';
import { presentationText, type PresentationLocalizer } from './presentationLocalization.js';

export const EXECUTION_PAUSE_LOCK_ID = 'execution-pause';

export function isExecutionPausedLocks(locks?: readonly string[] | null): boolean {
  return Array.isArray(locks) && locks.includes(EXECUTION_PAUSE_LOCK_ID);
}

export function hasBlockingQueueInteractionLock(locks?: readonly string[] | null): boolean {
  return Array.isArray(locks) && locks.some((lock) => lock !== EXECUTION_PAUSE_LOCK_ID);
}

export function isQueueEffectivelyPaused(state: {
  queuePaused?: boolean;
  queueInteractionLocks?: readonly string[] | null;
}): boolean {
  return state.queuePaused === true || isExecutionPausedLocks(state.queueInteractionLocks);
}

export function isHiddenPendingQueueClientId(clientId: unknown): boolean {
  return isAnsweredAsyncQuestionClientId(clientId) || isRemoteExecBackgroundWakeupClientId(clientId);
}

export interface SessionQueueBlock {
  code: 'NOT_FOUND' | 'STARTUP_FAILED';
  queuedMessageId: string;
  nextAction: 'list_session_queue';
}

export function visibleSessionQueueBlock(value: unknown): SessionQueueBlock | undefined {
  if (!value || typeof value !== 'object' || !('code' in value)
    || (value.code !== 'NOT_FOUND' && value.code !== 'STARTUP_FAILED')
    || !('nextAction' in value) || value.nextAction !== 'list_session_queue' || !('queuedMessageId' in value)) return;
  const id = sanitizeSourceMessageClientId(value.queuedMessageId);
  if (!id || id !== value.queuedMessageId || isHiddenPendingQueueClientId(id)) return;
  return { code: value.code, queuedMessageId: id, nextAction: 'list_session_queue' };
}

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

export type QueueMoveAnchor = { beforeClientId: string } | { afterClientId: string };

export const QUEUE_MOVE_ANCHOR_STALE = 'QUEUE_MOVE_ANCHOR_STALE';

export function isQueueMoveAnchorStaleError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return message.includes(QUEUE_MOVE_ANCHOR_STALE);
}

function validQueueMoveAnchorId(value: unknown): string | undefined {
  const id = sanitizeSourceMessageClientId(value);
  return id && id === value ? id : undefined;
}

export function queueMoveAnchor(
  fullQueue: readonly { clientId: string }[],
  clientId: string,
  targetIndex: number,
): QueueMoveAnchor | undefined {
  const fromIndex = fullQueue.findIndex((item) => item.clientId === clientId);
  if (fromIndex < 0 || !Number.isFinite(targetIndex)) return undefined;
  const insertIndex = Math.max(0, Math.min(Math.trunc(targetIndex), fullQueue.length));
  if (insertIndex < fromIndex) {
    const before = validQueueMoveAnchorId(fullQueue[insertIndex]?.clientId);
    return before ? { beforeClientId: before } : undefined;
  }
  if (insertIndex > fromIndex + 1) {
    const after = validQueueMoveAnchorId(fullQueue[insertIndex - 1]?.clientId);
    return after ? { afterClientId: after } : undefined;
  }
  return undefined;
}

export function readQueueMoveAnchor(opts: unknown): QueueMoveAnchor | 'invalid' | undefined {
  if (!opts || typeof opts !== 'object') return undefined;
  const hasBefore = Object.hasOwn(opts, 'beforeClientId') && (opts as { beforeClientId?: unknown }).beforeClientId !== undefined;
  const hasAfter = Object.hasOwn(opts, 'afterClientId') && (opts as { afterClientId?: unknown }).afterClientId !== undefined;
  if (!hasBefore && !hasAfter) return undefined;
  if (hasBefore && hasAfter) return 'invalid';
  const value = hasBefore
    ? (opts as { beforeClientId?: unknown }).beforeClientId
    : (opts as { afterClientId?: unknown }).afterClientId;
  const id = validQueueMoveAnchorId(value);
  if (!id) return 'invalid';
  return hasBefore ? { beforeClientId: id } : { afterClientId: id };
}

export function readQueueHoldReleaseTarget(opts: unknown): { releaseClientId: string } | 'invalid' | undefined {
  if (!opts || typeof opts !== 'object' || !Object.hasOwn(opts, 'releaseClientId')) return undefined;
  const value = (opts as { releaseClientId?: unknown }).releaseClientId;
  if (value === undefined) return undefined;
  const id = validQueueMoveAnchorId(value);
  return id ? { releaseClientId: id } : 'invalid';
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
  queueHoldPerMessage?: boolean;
}

export type QueueRowActionId = 'moveUp' | 'moveDown' | 'steer' | 'edit' | 'remove';

export interface QueueRowActionPresentation {
  disabled: boolean;
  disabledReason: string | null;
  targetIndex?: number | null;
}

export interface QueueRowHoldPresentation extends QueueRowActionPresentation {
  kind: 'hold' | 'release';
}

export interface QueueRowPresentation {
  actions: Record<QueueRowActionId, QueueRowActionPresentation>;
  held: boolean;
  holdAction: QueueRowHoldPresentation | null;
  editLocked: boolean;
  hint: string | null;
  interactionLocked: boolean;
  orcaOrigin: boolean;
  steering: boolean;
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

export const SCHEDULED_RUN_CONTEXT_MARKER = '\n\n---\n[Scheduled run context]\n';

export function stripScheduledRunContext(text: string): string | null {
  const index = text.lastIndexOf(SCHEDULED_RUN_CONTEXT_MARKER);
  if (index <= 0) return null;
  const tail = text.slice(index + SCHEDULED_RUN_CONTEXT_MARKER.length);
  if (!/(?:^|\n)firedAtEpochMs: \d+(?:\n|$)/.test(tail)) return null;
  const head = text.slice(0, index);
  return head.trim().length > 0 ? head : null;
}

export function isStoredRowSteerBlocked(row: {
  silent?: unknown;
  feishuCardReply?: unknown;
  feishuGuestScope?: unknown;
  peerInbox?: unknown;
  channelGuestInput?: unknown;
}): boolean {
  return Boolean(
    row.silent || row.feishuCardReply || row.feishuGuestScope || row.peerInbox || row.channelGuestInput,
  );
}

export function buildQueueRowPresentation(input: {
  busy?: boolean;
  item: {
    clientId: string;
    origin?: unknown;
    text?: string;
    sourcePlugin?: unknown;
    held?: unknown;
    steerBlocked?: unknown;
  };
  originalIndex: number;
  projection: QueueRowProjectionLike;
  queueLength: number;
  readOnlyReason?: string | null;
}, localizer?: PresentationLocalizer): QueueRowPresentation {
  const steering = input.projection.steeringQueueClientIds.includes(input.item.clientId);
  const editLocked = input.projection.queueEditLocks.includes(input.item.clientId);
  const executionPaused = isExecutionPausedLocks(input.projection.queueInteractionLocks);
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
  const syntheticEditReason = syntheticKind
    ? presentationText(localizer, 'message.queuePresentation.row.syntheticEditDisabled', '系统指令消息不支持编辑或插话发送。')
    : null;
  const autoSent = !orcaOrigin && !sessionOrigin && isAutoSentQueueItem(input.item);
  const autoSentEditReason = autoSent
    ? presentationText(localizer, 'message.queuePresentation.row.autoSentEditOnlyDisabled', '自动发送的消息不支持编辑。')
    : null;
  const autoSentSteerReason = (input.item.steerBlocked === true || (autoSent && !isRealAutomationOrigin(input.item.origin)))
    ? presentationText(localizer, 'message.queuePresentation.row.autoSentEditDisabled', '自动发送的消息不支持编辑或插话发送。')
    : null;
  const orcaEditReason = orcaOrigin || sessionOrigin
    ? presentationText(localizer, 'message.queuePresentation.row.orcaEditDisabled', '协同消息不支持编辑。')
    : null;
  const executionPausedSteerReason = executionPaused
    ? presentationText(localizer, 'message.queue.paused', '队列已暂停，排队消息不会自动发送')
    : null;
  const steerUnsupportedReason = input.projection.steerUnsupported === true
    ? presentationText(localizer, 'message.queue.steerUnsupportedNotice', '当前引擎不支持插话，排队的消息会在当前这一轮结束后发送。')
    : null;
  const held = input.item.held === true;
  const heldSteerReason = held
    ? presentationText(localizer, 'message.queuePresentation.row.heldSteerDisabled', '这条已暂停，先继续发送再插话。')
    : null;
  const removeDisabledReason = queueRowBaseDisabledReason({
    busy: input.busy === true,
    editLocked: false,
    interactionLocked,
    readOnlyReason: input.readOnlyReason,
    steering,
  }, localizer);

  return {
    actions: {
      moveUp: queueRowAction(baseDisabledReason, moveUpTarget, presentationText(localizer, 'message.queuePresentation.row.first', '已经是队列第一条。')),
      moveDown: queueRowAction(baseDisabledReason, moveDownTarget, presentationText(localizer, 'message.queuePresentation.row.last', '已经是队列最后一条。')),
      steer: queueRowAction(baseDisabledReason ?? heldSteerReason ?? executionPausedSteerReason ?? steerUnsupportedReason ?? syntheticEditReason ?? autoSentSteerReason),
      edit: queueRowAction(baseDisabledReason ?? syntheticEditReason ?? autoSentEditReason ?? orcaEditReason),
      remove: queueRowAction(removeDisabledReason),
    },
    held,
    holdAction: input.projection.queueHoldPerMessage === true
      ? { kind: held ? 'release' : 'hold', ...queueRowAction(removeDisabledReason) }
      : null,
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

function hasSourcePluginId(item: { sourcePlugin?: unknown }): boolean {
  const plugin = readRecord(item.sourcePlugin);
  return typeof plugin?.pluginId === 'string' && plugin.pluginId.trim().length > 0;
}

function isGhostAgentEnvelope(record: Record<string, unknown> | null): boolean {
  const ghostAgent = readRecord(record?.ghostAgent);
  return ghostAgent !== null
    && typeof ghostAgent.ghostId === 'string'
    && ghostAgent.ghostId.trim().length > 0;
}

function isUserContentEnvelope(record: Record<string, unknown> | null): boolean {
  return record !== null
    && typeof record.text === 'string'
    && Array.isArray(record.images)
    && Array.isArray(record.files);
}

export function isAutoSentQueueItem(
  item: { origin?: unknown; sourcePlugin?: unknown },
): boolean {
  const kind = readRecord(item.origin)?.kind;
  if (kind === 'scheduler' || kind === 'session') return true;
  return hasSourcePluginId(item);
}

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
  const hasStructuredHostFields = Boolean(item.files?.length || ranges?.length);
  const maybePluginEnvelope = !hasStructuredHostFields && hasSourcePluginId(item) && persisted.startsWith('{');
  if (!hasStructuredHostFields && !maybePluginEnvelope) return { text: persisted, replaceRanges: null };
  try {
    const envelope = readRecord(JSON.parse(persisted) as unknown);
    const envelopeText = envelope?.text;
    if (typeof envelopeText === 'string'
      && (hasStructuredHostFields || isGhostAgentEnvelope(envelope) || isUserContentEnvelope(envelope))) {
      return {
        text: envelopeText,
        replaceRanges: ranges?.length && rangesFit(envelopeText, ranges) ? ranges : null,
      };
    }
  } catch {
  }
  return { text: persisted, replaceRanges: null };
}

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
