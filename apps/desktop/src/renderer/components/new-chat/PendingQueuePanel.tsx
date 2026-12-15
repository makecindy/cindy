import { Button } from '@/components/ui/button';

import {
  AlarmClock,
  ArrowUp,
  Bot,
  ChevronDown,
  ChevronUp,
  GripVertical,
  Pencil,
  Puzzle,
  Send,
  Trash2,
} from 'lucide-react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { SortableList } from '@/components/sidebar/SortableList';
import { SentInlineAtomBody } from '@/components/chat/SentInlineAtomBody';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { BotAvatar } from '@/features/bots/BotAvatar';
import { useBotProfiles } from '@/features/bots/botStore';
import { cn } from '@/lib/utils';
import type { QueuedMessage } from '@/lib/makerChatStore';
import { QueueSourceDeviceTag } from '@/components/chat/MessageSourceLabels';
import { messageSourceIdEntries } from '@cindy/maker-shared/message-source';
import { isHiddenPendingQueueClientId, mapVisibleQueueTargetIndex } from '@cindy/maker-shared/queue';
import {
  activatePendingQueueRowFocus,
  activatePendingQueueRowHover,
  deactivatePendingQueueRowFocus,
  deactivatePendingQueueRowHover,
  emptyPendingQueueRowActivityState,
  isPendingQueueBodyTipOpen,
  isPendingQueueRowActive,
  prunePendingQueueRowActivity,
} from './pendingQueueRowActivity';
import { getPendingQueueRowPresentation } from './pendingQueueRowPresentation';
import {
  acquireQueueEditLock,
  acquireQueueInteractionLock,
  releaseQueueEditLock,
  releaseQueueInteractionLock,
  type QueueEditLockOwner,
  type QueueInteractionLockOwner,
} from './pendingQueueLocks';

interface PendingQueuePanelProps {
  queue: QueuedMessage[];
  expanded: boolean;
  onToggle: () => void;
  onRemove: (clientId: string) => void;
  editingClientId?: string | null;
  onEditBegin?: (entry: QueuedMessage) => void;
  onSteer?: (clientId: string) => Promise<boolean>;
  steeringClientIds?: string[];
  paused?: boolean;
  turnRunning?: boolean;
  onResume?: () => void;
  onReorder?: (clientId: string, targetIndex: number) => void;
  onInteractionLock?: (lockId: string, locked: boolean) => void;
  onEditLock?: (clientId: string, locked: boolean) => void;
  ariaLabel?: string;
  mergedWithBelow?: boolean;
  steerShortcutLabel?: string;
}

const COLLAPSED_VISIBLE_ROWS = 3;
const COLLAPSE_THRESHOLD_ROWS = 4;
const QUEUE_INTERACTION_LOCK_ID = 'pending-queue-panel';

function getQueuedMessageId(entry: QueuedMessage): string {
  return entry.clientId;
}

function equalIds(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((id, idx) => id === right[idx]);
}

function resolveSingleMove(
  oldIds: string[],
  nextIds: string[],
): { clientId: string; targetIndex: number } | null {
  if (oldIds.length !== nextIds.length || equalIds(oldIds, nextIds)) return null;

  for (let oldIndex = 0; oldIndex < oldIds.length; oldIndex += 1) {
    const withoutMoved = [...oldIds];
    const [clientId] = withoutMoved.splice(oldIndex, 1);
    if (!clientId) continue;

    for (let newIndex = 0; newIndex <= withoutMoved.length; newIndex += 1) {
      const candidate = [...withoutMoved];
      candidate.splice(newIndex, 0, clientId);
      if (!equalIds(candidate, nextIds)) continue;

      return { clientId, targetIndex: oldIndex < newIndex ? newIndex + 1 : newIndex };
    }
  }

  return null;
}

function isPendingQueueSteerShortcut(event: ReactKeyboardEvent): boolean {
  return (
    event.key === 'Enter' &&
    (event.metaKey || event.ctrlKey) &&
    !event.shiftKey &&
    !event.altKey &&
    !event.nativeEvent.repeat &&
    !event.nativeEvent.isComposing
  );
}


function queueRowSourceIdTitle(
  entry: QueuedMessage,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string | null {
  const lines = messageSourceIdEntries(entry).map(({ kind, id }) =>
    t(`chat.userMessage.sourceIds.${kind}`, { id }),
  );
  return lines.length > 0 ? lines.join('\n') : null;
}

export function PendingQueuePanel({
  queue,
  expanded,
  onToggle,
  onRemove,
  editingClientId = null,
  onEditBegin,
  onSteer,
  steeringClientIds = [],
  paused = false,
  onResume,
  onReorder,
  onInteractionLock,
  onEditLock,
  ariaLabel,
  mergedWithBelow = false,
  steerShortcutLabel,
  turnRunning = false,
}: PendingQueuePanelProps): ReactElement | null {
  const { t } = useTranslation();
  const botProfiles = useBotProfiles();
  const resolvedAriaLabel = ariaLabel ?? t('newChat.pendingQueue.regionAria');
  const [rowActivity, setRowActivity] = useState(emptyPendingQueueRowActivityState);
  const [bodyTipClientId, setBodyTipClientId] = useState<string | null>(null);
  const [revealedBodyTipClientId, setRevealedBodyTipClientId] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const editingLockOwnerRef = useRef<QueueEditLockOwner | null>(null);
  const onEditLockRef = useRef(onEditLock);
  const interactionLockedRef = useRef(false);
  const interactionLockOwnerRef = useRef<QueueInteractionLockOwner | null>(null);
  const onInteractionLockRef = useRef(onInteractionLock);

  const displayQueue = useMemo(
    () => queue.filter((entry) => !isHiddenPendingQueueClientId(entry.clientId)),
    [queue],
  );
  const visibleQueue = useMemo(
    () =>
      expanded || displayQueue.length <= COLLAPSE_THRESHOLD_ROWS
        ? displayQueue
        : displayQueue.slice(0, COLLAPSED_VISIBLE_ROWS),
    [displayQueue, expanded],
  );
  const hiddenCount = Math.max(0, displayQueue.length - visibleQueue.length);
  const hasCollapsibleTail = displayQueue.length > COLLAPSE_THRESHOLD_ROWS;
  const showFooter = hasCollapsibleTail || paused;

  useEffect(() => {
    onEditLockRef.current = onEditLock;
  }, [onEditLock]);

  useEffect(() => {
    onInteractionLockRef.current = onInteractionLock;
  }, [onInteractionLock]);

  const setInteractionLocked = useCallback((locked: boolean) => {
    if (interactionLockedRef.current === locked) return;
    interactionLockedRef.current = locked;
    interactionLockOwnerRef.current = locked
      ? acquireQueueInteractionLock(QUEUE_INTERACTION_LOCK_ID, onInteractionLockRef.current)
      : releaseQueueInteractionLock(interactionLockOwnerRef.current);
  }, []);

  const handleDragActiveChange = useCallback(
    (active: boolean) => {
      setInteractionLocked(active);
      setDragActive(active);
      if (active) setBodyTipClientId(null);
    },
    [setInteractionLocked],
  );

  useEffect(() => () => setInteractionLocked(false), [setInteractionLocked]);

  const dismissBodyTip = useCallback(() => setBodyTipClientId(null), []);

  useEffect(() => {
    if (bodyTipClientId === null) return undefined;
    const timer = window.setTimeout(
      () => setRevealedBodyTipClientId(bodyTipClientId),
      QUEUE_BODY_TIP_HOVER_DELAY_MS,
    );
    return () => {
      window.clearTimeout(timer);
      setRevealedBodyTipClientId((current) => (current === bodyTipClientId ? null : current));
    };
  }, [bodyTipClientId]);

  const acquireEditLock = useCallback((clientId: string) => {
    editingLockOwnerRef.current = acquireQueueEditLock(
      editingLockOwnerRef.current,
      clientId,
      onEditLockRef.current,
    );
  }, []);

  const releaseEditLock = useCallback((clientId?: string | null) => {
    editingLockOwnerRef.current = releaseQueueEditLock(editingLockOwnerRef.current, clientId);
  }, []);

  useEffect(() => () => releaseEditLock(), [releaseEditLock]);

  useEffect(() => {
    if (editingClientId !== null && !queue.some((q) => q.clientId === editingClientId)) {
      releaseEditLock(editingClientId);
    }
    setRowActivity((activity) =>
      prunePendingQueueRowActivity(activity, queue.map(getQueuedMessageId)),
    );
    setBodyTipClientId((current) =>
      current !== null && !queue.some((q) => q.clientId === current) ? null : current,
    );
  }, [editingClientId, queue, releaseEditLock]);

  useEffect(() => {
    if (editingClientId !== null) acquireEditLock(editingClientId);
    else releaseEditLock();
  }, [acquireEditLock, editingClientId, releaseEditLock]);

  const beginEdit = useCallback(
    (entry: QueuedMessage) => {
      if (!onEditBegin) return;
      if (steeringClientIds.includes(entry.clientId)) return;
      acquireEditLock(entry.clientId);
      onEditBegin(entry);
    },
    [acquireEditLock, onEditBegin, steeringClientIds],
  );

  const handleSortableReorder = useCallback(
    (nextVisibleIds: string[]) => {
      if (!onReorder) return;
      const currentVisibleIds = visibleQueue.map(getQueuedMessageId);
      const move = resolveSingleMove(currentVisibleIds, nextVisibleIds);
      if (!move) return;
      onReorder(move.clientId, mapVisibleQueueTargetIndex(queue, displayQueue, move.targetIndex));
    },
    [displayQueue, onReorder, queue, visibleQueue],
  );

  if (displayQueue.length === 0) return null;

  return (
    <div
      role="region"
      aria-label={resolvedAriaLabel}
      className={cn(
        'w-full overflow-hidden',
        mergedWithBelow
          ? 'border-b border-[var(--chat-input-border)]'
          : 'rounded-xl border border-[var(--chat-input-border)] bg-[var(--chat-input-bg)]',
      )}
    >
      <SortableList
        items={visibleQueue}
        getId={getQueuedMessageId}
        onReorder={handleSortableReorder}
        disabled={!onReorder}
        handle=".pending-queue-drag-handle"
        filter="button:not(.pending-queue-drag-handle), input, textarea, select, a, [data-no-drag]"
        onDragActiveChange={handleDragActiveChange}
        role="list"
        ariaLabel={t('newChat.pendingQueue.listAria')}
        rowClassName="pending-queue-sortable-row"
        className="pending-queue-scroll flex max-h-[196px] flex-col gap-0 overflow-y-auto overscroll-contain px-1 pb-0.5 pt-1.5 [scrollbar-gutter:stable_both-edges]"
        renderItem={(entry, originalIdx) => {
          const rowPresentation = getPendingQueueRowPresentation(entry);
          const senderBotProfile = rowPresentation.senderBotId
            ? botProfiles.find((item) => item.id === rowPresentation.senderBotId)
            : undefined;
          const queueRowSenderLabel =
            senderBotProfile?.name ||
            rowPresentation.senderLabel ||
            (rowPresentation.isSession
              ? t('newChat.pendingQueue.sessionSenderFallback')
              : rowPresentation.isPlugin
                ? t('newChat.pendingQueue.pluginSenderFallback')
                : null);
          const isPendingEnqueue = entry.isPendingEnqueue === true;
          const isRowActive = isPendingQueueRowActive(rowActivity, entry.clientId);
          const isRowEditing = entry.clientId === editingClientId;
          const isSteering = steeringClientIds.includes(entry.clientId);
          const showActions = !isPendingEnqueue && (isRowActive || isSteering || isRowEditing);
          const canSteerRow = Boolean(onSteer) && rowPresentation.canSteer;
          const canEditRow =
            Boolean(onEditBegin) &&
            rowPresentation.canEdit &&
            (editingClientId === null || isRowEditing);
          const chatMessageContent = entry.chatMessage.content ?? entry.text;
          const agentReferences =
            entry.chatMessage.agentReferences?.length
              ? entry.chatMessage.agentReferences
              : (entry.agentReferences ?? []);
          const hasStructuredAtoms =
            !rowPresentation.isSyntheticTrigger &&
            (entry.chatMessage.quotesEncoded === true ||
              (entry.chatMessage.pastedTextRanges?.length ?? 0) > 0 ||
              (entry.chatMessage.slashCommandRanges?.length ?? 0) > 0 ||
              agentReferences.length > 0 ||
              (entry.mentions?.length ?? 0) > 0);
          const actionSlotWidth = canSteerRow
            ? canEditRow
              ? 'w-[68px]'
              : 'w-[44px]'
            : canEditRow
              ? 'w-[44px]'
              : 'w-5';
          const dragDisabled = !onReorder || isPendingEnqueue || isRowEditing || isSteering;
          const bodyTipText = rowPresentation.isSyntheticTrigger
            ? null
            : rowPresentation.displayText;
          const bodyTipOpen = isPendingQueueBodyTipOpen(
            bodyTipClientId,
            revealedBodyTipClientId,
            {
              clientId: entry.clientId,
              syntheticTrigger: rowPresentation.isSyntheticTrigger,
              editing: isRowEditing,
              dragActive,
            },
          );
          const syncBodyTip = (overflowed: boolean) =>
            setBodyTipClientId(overflowed ? entry.clientId : null);
          const steerTipText = (() => {
            if (isSteering) return t('newChat.pendingQueue.steeringAction');
            const base = t(
              turnRunning
                ? 'newChat.pendingQueue.steerRunningTip'
                : 'newChat.pendingQueue.steerPausedTip',
            );
            return steerShortcutLabel ? `${base} · ${steerShortcutLabel}` : base;
          })();
          const pendingRowContent = rowPresentation.isSyntheticTrigger
            ? t(rowPresentation.syntheticKind === 'continue'
                ? 'newChat.pendingQueue.syntheticContinueLabel'
                : 'newChat.pendingQueue.syntheticTriggerLabel')
            : hasStructuredAtoms ? (
                <SentInlineAtomBody
                  agentReferences={agentReferences}
                  className="relative top-px inline-flex min-w-0 max-w-full items-center gap-1 text-13 leading-[1.25]"
                  content={chatMessageContent}
                  pastedTextRanges={entry.chatMessage.pastedTextRanges}
                  quotesEncoded={entry.chatMessage.quotesEncoded}
                  slashCommandRanges={entry.chatMessage.slashCommandRanges}
                  workingDir={entry.createOpts.workingDir}
                />
              )
            : rowPresentation.displayText || t('newChat.pendingQueue.noTextContent');
          const handleRowKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
            if (!isPendingQueueSteerShortcut(e)) return;
            if (!canSteerRow || !onSteer || isSteering || isRowEditing) return;
            e.preventDefault();
            e.stopPropagation();
            void onSteer(entry.clientId);
          };
          const handleDragHandleKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
            if (isPendingQueueSteerShortcut(e)) return;
            if (dragDisabled || !onReorder) return;
            const visibleIndex = displayQueue.findIndex((item) => item.clientId === entry.clientId);
            if (visibleIndex < 0) return;

            let targetIndex: number | null = null;
            switch (e.key) {
              case 'ArrowUp':
                if (visibleIndex > 0) targetIndex = visibleIndex - 1;
                break;
              case 'ArrowDown':
                if (visibleIndex < displayQueue.length - 1) targetIndex = visibleIndex + 2;
                break;
              case 'Home':
                if (visibleIndex > 0) targetIndex = 0;
                break;
              case 'End':
                if (visibleIndex < displayQueue.length - 1) targetIndex = displayQueue.length;
                break;
              case 'Enter':
              case ' ':
                e.preventDefault();
                e.stopPropagation();
                setRowActivity((activity) =>
                  activatePendingQueueRowFocus(activity, entry.clientId),
                );
                return;
              default:
                return;
            }

            if (targetIndex === null) return;
            e.preventDefault();
            e.stopPropagation();
            setRowActivity((activity) => activatePendingQueueRowFocus(activity, entry.clientId));
            onReorder(entry.clientId, mapVisibleQueueTargetIndex(queue, displayQueue, targetIndex));
          };

          return (
            <div
              role="listitem"
              tabIndex={canSteerRow && !isPendingEnqueue ? 0 : undefined}
              aria-keyshortcuts={canSteerRow ? 'Meta+Enter Control+Enter' : undefined}
              onKeyDown={handleRowKeyDown}
              onMouseEnter={() => {
                setRowActivity((activity) =>
                  activatePendingQueueRowHover(activity, entry.clientId, editingClientId),
                );
              }}
              onMouseLeave={() => {
                setRowActivity((activity) =>
                  deactivatePendingQueueRowHover(activity, entry.clientId),
                );
              }}
              onFocusCapture={(event) => {
                setRowActivity((activity) =>
                  activatePendingQueueRowFocus(activity, entry.clientId),
                );
                syncBodyTip(
                  !isQueueRowChildTipTarget(event.target) &&
                    isQueueRowBodyOverflowed(
                      event.currentTarget.querySelector<HTMLElement>(
                        QUEUE_ROW_BODY_SELECTOR,
                      ),
                    ),
                );
              }}
              onBlurCapture={(event) => {
                const nextFocusTarget = event.relatedTarget;
                if (
                  nextFocusTarget instanceof Node &&
                  event.currentTarget.contains(nextFocusTarget)
                )
                  return;
                setRowActivity((activity) =>
                  deactivatePendingQueueRowFocus(activity, entry.clientId),
                );
                setBodyTipClientId((current) => (current === entry.clientId ? null : current));
              }}
              aria-selected={isRowActive}
              className={cn(
                'group flex gap-1.5 rounded-lg border border-transparent px-2 py-0.5',
                'items-center',
                (isRowActive || isRowEditing) && 'bg-[var(--chat-input-chip-bg)]',
              )}
            >
              <button
                type="button"
                disabled={dragDisabled}
                onKeyDown={handleDragHandleKeyDown}
                aria-label={t('newChat.pendingQueue.dragAria', { index: originalIdx + 1 })}
                aria-keyshortcuts="ArrowUp ArrowDown Home End"
                className={cn(
                  'pending-queue-drag-handle flex h-5 w-5 shrink-0 touch-none select-none items-center justify-center rounded-lg',
                  'appearance-none border-0 bg-transparent p-0',
                  'text-[var(--cmd-palette-item-meta)] opacity-0 transition-opacity',
                  !dragDisabled &&
                    'cursor-grab group-hover:opacity-100 focus:opacity-100 active:cursor-grabbing',
                  dragDisabled && 'cursor-default',
                )}
              >
                <GripVertical size={12} strokeWidth={2} aria-hidden />
              </button>
              {rowPresentation.isOrca ||
              rowPresentation.isScheduler ||
              rowPresentation.isSession ||
              rowPresentation.isPlugin ? (
                <div
                  aria-label={t(
                    rowPresentation.isScheduler
                      ? 'newChat.pendingQueue.schedulerRowAria'
                      : rowPresentation.senderBotId
                        ? 'newChat.pendingQueue.botRowAria'
                        : rowPresentation.isSession
                          ? 'newChat.pendingQueue.sessionRowAria'
                        : rowPresentation.isPlugin
                          ? 'newChat.pendingQueue.pluginRowAria'
                        : 'newChat.pendingQueue.orcaRowAria',
                    { sender: queueRowSenderLabel },
                  )}
                  className="relative top-px flex min-w-0 flex-1 items-center gap-1.5"
                >
                  {rowPresentation.senderBotId ? (
                    <BotAvatar
                      bot={{
                        name: queueRowSenderLabel ?? rowPresentation.senderBotId,
                        avatar: senderBotProfile?.avatar ?? null,
                        avatarColor: senderBotProfile?.avatarColor ?? null,
                      }}
                      size="xs"
                      className="h-3.5 w-3.5 text-10"
                    />
                  ) : rowPresentation.isSession ? (
                    <Send
                      size={13}
                      strokeWidth={2}
                      aria-hidden
                      className="shrink-0 text-[var(--msg-assistant-text)]"
                    />
                  ) : rowPresentation.isPlugin ? (
                    <Puzzle
                      size={13}
                      strokeWidth={2}
                      aria-hidden
                      className="shrink-0 text-[var(--msg-assistant-text)]"
                    />
                  ) : rowPresentation.isScheduler ? (
                    <AlarmClock
                      size={13}
                      strokeWidth={2}
                      aria-hidden
                      className="shrink-0 text-[var(--msg-assistant-text)]"
                    />
                  ) : (
                    <Bot
                      size={13}
                      strokeWidth={2}
                      aria-hidden
                      className="shrink-0 text-[var(--msg-assistant-text)]"
                    />
                  )}
                  <span
                    title={queueRowSourceIdTitle(entry, t) ?? undefined}
                    className="min-w-0 max-w-[120px] shrink truncate text-13 font-semibold leading-[1.25] text-[var(--msg-assistant-text)]"
                  >
                    {queueRowSenderLabel}
                  </span>
                  <Tip
                    text={bodyTipText}
                    controlledOpen={bodyTipOpen}
                    onOpenChange={dismissBodyTip}
                    contentClassName={queueBodyTipClassName}
                  >
                    <span
                      data-queue-row-body
                      onPointerOver={(event) =>
                        syncBodyTip(
                          !isQueueRowChildTipTarget(event.target) &&
                            isQueueRowBodyOverflowed(event.currentTarget),
                        )
                      }
                      onPointerLeave={() =>
                        setBodyTipClientId((current) =>
                          current === entry.clientId ? null : current,
                        )
                      }
                      className={cn(
                        'min-w-0 flex-1 truncate text-13 leading-[1.25]',
                        isRowActive
                          ? 'text-[var(--msg-assistant-text)]'
                          : 'text-[var(--settings-section-desc)]',
                      )}
                    >
                      {rowPresentation.isSyntheticTrigger
                        ? t(
                            rowPresentation.syntheticKind === 'continue'
                            ? 'newChat.pendingQueue.syntheticContinueLabel'
                            : 'newChat.pendingQueue.syntheticTriggerLabel',
                          )
                        : rowPresentation.displayText || t('newChat.pendingQueue.noTextContent')}
                    </span>
                  </Tip>
                </div>
              ) : (
                <>
                {entry.sourceDevice ? <QueueSourceDeviceTag device={entry.sourceDevice} /> : null}
                <Tip
                  text={bodyTipText}
                  controlledOpen={bodyTipOpen}
                  onOpenChange={dismissBodyTip}
                  contentClassName={queueBodyTipClassName}
                >
                  <p
                    data-queue-row-body
                    onPointerOver={(event) =>
                      syncBodyTip(
                        !isQueueRowChildTipTarget(event.target) &&
                          isQueueRowBodyOverflowed(event.currentTarget),
                      )
                    }
                    onPointerLeave={() =>
                      setBodyTipClientId((current) =>
                        current === entry.clientId ? null : current,
                      )
                    }
                    className={cn(
                      'relative top-px min-w-0 flex-1 truncate text-13 leading-[1.25]',
                      isRowActive
                        ? 'text-[var(--msg-assistant-text)]'
                        : 'text-[var(--settings-section-desc)]',
                    )}
                  >
                    {pendingRowContent}
                  </p>
                </Tip>
                </>
              )}

              {entry.waitingForRemoteAccount && <span className="text-12 text-[var(--text-secondary)]">{t('newChat.pendingQueue.waitingForDevice')}</span>}
              {isPendingEnqueue ? (
                <span
                  aria-hidden
                  className="flex h-5 w-5 shrink-0 items-center justify-center text-[var(--cmd-palette-item-meta)]"
                >
                  <Spinner size={12} strokeWidth={2.25} />
                </span>
              ) : isRowEditing ? (
                <span aria-hidden className="h-5 w-5 shrink-0" />
              ) : showActions ? (
                <div
                  data-pending-queue-row-action="true"
                  className={cn('flex shrink-0 items-center justify-end gap-1', actionSlotWidth)}
                >
                  {canSteerRow && onSteer && (
                    <Tip text={steerTipText} side="top">
                      <button
                        type="button"
                        onClick={() => {
                          void onSteer(entry.clientId);
                        }}
                        disabled={isSteering}
                        aria-label={t(
                          isSteering
                            ? 'newChat.pendingQueue.steeringAria'
                            : 'newChat.pendingQueue.steerAria',
                          { index: originalIdx + 1 },
                        )}
                        className={cn(
                          iconButtonClassName,
                          'disabled:cursor-wait disabled:opacity-70',
                        )}
                      >
                        {isSteering ? (
                          <Spinner size={12} strokeWidth={2.25} />
                        ) : (
                          <ArrowUp size={12} strokeWidth={2.25} aria-hidden />
                        )}
                      </button>
                    </Tip>
                  )}
                  {canEditRow && !isSteering && (
                    <Tip text={t('newChat.pendingQueue.editAction')} side="top">
                      <button
                        type="button"
                        onClick={() => beginEdit(entry)}
                        aria-label={t('newChat.pendingQueue.editAria', { index: originalIdx + 1 })}
                        className={iconButtonClassName}
                      >
                        <Pencil size={11} strokeWidth={2.25} aria-hidden />
                      </button>
                    </Tip>
                  )}
                  {!isSteering && (
                    <Tip text={t('newChat.pendingQueue.removeAction')} side="top">
                      <button
                        type="button"
                        onClick={() => onRemove(entry.clientId)}
                        aria-label={t('newChat.pendingQueue.removeAria', {
                          index: originalIdx + 1,
                        })}
                        className={iconButtonClassName}
                      >
                        <Trash2 size={11} strokeWidth={2.25} aria-hidden />
                      </button>
                    </Tip>
                  )}
                </div>
              ) : (
                <span aria-hidden className={cn('h-5 shrink-0', actionSlotWidth)} />
              )}
            </div>
          );
        }}
      />

      {showFooter && (
        <div
          className={cn(
            'grid w-full select-none grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 border-t px-2 py-1.5 text-12 leading-none',
            'border-[var(--chat-input-border)]',
          )}
        >
          {paused && (
            <span className="min-w-0 truncate text-[var(--warning-fg)]">
              {t('newChat.pendingQueue.pausedFooter')}
            </span>
          )}
          {hasCollapsibleTail ? (
            <button
              type="button"
              onClick={onToggle}
              aria-expanded={expanded}
              className={cn(
                'col-start-2 flex h-5 items-center justify-center gap-1 rounded-full px-2',
                'text-[var(--cmd-palette-item-meta)] hover:bg-[var(--chat-input-chip-bg)] hover:text-[var(--msg-assistant-text)]',
              )}
            >
              {expanded
                ? t('newChat.pendingQueue.showLess')
                : t('newChat.pendingQueue.showMore', { count: hiddenCount })}
              {expanded ? (
                <ChevronUp size={13} aria-hidden />
              ) : (
                <ChevronDown size={13} aria-hidden />
              )}
            </button>
          ) : (
            <span aria-hidden className="col-start-2 h-5" />
          )}
          <div className="col-start-3 flex min-w-0 justify-end">
            {paused && onResume && (
              <Button
                variant="secondary"
                size="xxs"
                compact
                type="button"
                onClick={onResume}
                aria-label={t('newChat.pendingQueue.resumeAria')}
                className="min-w-[64px]"
              >
                {t('newChat.pendingQueue.resumeAction')}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

const queueBodyTipClassName =
  'max-h-[min(60vh,480px)] overflow-hidden whitespace-pre-wrap';

const QUEUE_ROW_BODY_SELECTOR = '[data-queue-row-body]';
const QUEUE_ROW_CHILD_TIP_SELECTOR =
  '[data-pending-queue-row-action="true"], [data-inline-reference-chip]';

const QUEUE_BODY_TIP_HOVER_DELAY_MS = 500;

function isQueueRowBodyOverflowed(node: HTMLElement | null): boolean {
  return Boolean(node && node.scrollWidth > node.clientWidth);
}

function isQueueRowChildTipTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(QUEUE_ROW_CHILD_TIP_SELECTOR) !== null;
}

const iconButtonClassName = cn(
  'flex h-5 w-5 shrink-0 items-center justify-center rounded-full border',
  'border-[var(--chat-input-border)] bg-[var(--chat-input-bg)]',
  'text-[var(--settings-section-desc)] hover:text-[var(--msg-assistant-text)]',
);
