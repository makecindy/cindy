import { isAsyncQuestionReplyClientId } from '@cindy/maker-shared/interaction';
import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, CircleAlert, ListEnd, Merge, Pause, Pencil, Play, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { QueuedMessage, RemoteQueueDelivery } from '@/lib/makerChatStore';
import { toMessageAutomationOrigin } from '@/lib/messageAutomationOrigin';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import {
  getPendingQueueRowPresentation,
  resolvePendingQueueRowAvailability,
} from '../new-chat/pendingQueueRowPresentation';
import { resolveQueueHoldRow } from '../new-chat/pendingQueueHold';
import { UserMessage } from './UserMessage';

export interface PendingQueueBubbleProps {
  pluginUi: import('@/cindy-brain/PluginUiContributions').PluginUiMessageCandidates;
  entry: QueuedMessage;
  sessionId?: string;
  viewerAccountId?: string | null;
  index: number;
  count: number;
  editingClientId: string | null;
  steeringClientIds: readonly string[];
  editLocks: readonly string[];
  interactionLocks: readonly string[];
  stopIndex?: number;
  holdPerMessage?: boolean;
  mergeCount?: number;
  onMerge?(all: boolean): void;
  onHold?(clientId: string): void;
  onReleaseHold?(clientId: string): void;
  readOnly?: boolean;
  retainedUnsent?: boolean;
  hideRetryDelivery?: boolean;
  localSend?: boolean;
  missingWorkdirClientId?: string;
  simplifiedBotConversation?: boolean;
  editShortcut?: string;
  onEdit(entry: QueuedMessage): void;
  onSteer?(clientId: string): Promise<boolean>;
  onRemove(clientId: string): void;
  onMove(clientId: string, targetIndex: number): void;
  onRetryDelivery?(clientId: string): void;
  onDiscardDelivery?(clientId: string, delivery: RemoteQueueDelivery): void;
}

export function RemoteQueueStatus({ entry, readOnly, hideRetryDelivery, onRetryDelivery, onDiscardDelivery }: Pick<
  PendingQueueBubbleProps, 'entry' | 'readOnly' | 'hideRetryDelivery' | 'onRetryDelivery' | 'onDiscardDelivery'
>) {
  const { t, i18n } = useTranslation();
  const { confirm } = useConfirmDialog();
  const delivery = entry.remoteDelivery;
  if (!delivery) return null;
  if (delivery.state === 'waiting') {
    return <span>{t('newChat.remoteOutbox.waitingForPrevious')}</span>;
  }
  const unconfirmed = delivery.state === 'unconfirmed';
  const disabled = readOnly || delivery.checking;
  const missing = delivery.missingAttachments ?? [];
  const reason = delivery.refusal !== 'attachmentMissing'
    ? delivery.refusal && t(`newChat.remoteOutbox.${delivery.refusal}`)
    : missing.length === 0
      ? t('newChat.remoteOutbox.attachmentMissingUnnamed')
      : missing.length === 1
        ? t('newChat.remoteOutbox.attachmentMissingNamed', { name: missing[0] })
        : t('newChat.remoteOutbox.attachmentMissingList', {
            names: new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(missing),
          });
  const remove = async () => {
    if (!onDiscardDelivery || disabled) return;
    if (await confirm({
      title: t('newChat.remoteOutbox.deleteConfirmTitle'),
      description: t(unconfirmed ? 'newChat.remoteOutbox.deleteUnconfirmedBody' : 'newChat.remoteOutbox.deleteConfirmBody'),
      confirmText: t('newChat.remoteOutbox.delete'),
      cancelText: t('newChat.remoteOutbox.cancel'),
      confirmVariant: 'destructive',
    })) onDiscardDelivery(entry.clientId, delivery);
  };
  return (
    <div className="flex min-w-0 max-w-full flex-col items-end gap-1" data-remote-delivery={delivery.state}>
      <div className="flex flex-wrap items-center justify-end gap-1">
        <span>{t(unconfirmed ? 'newChat.remoteOutbox.deliveryUnconfirmed' : 'newChat.remoteOutbox.notSent')}</span>
        {!hideRetryDelivery && (
          <Button size="xs" variant="secondary" tone="quiet" disabled={disabled || !onRetryDelivery} loading={delivery.checking}
            onClick={() => onRetryDelivery?.(entry.clientId)}>
            {t('newChat.remoteOutbox.retry')}
          </Button>
        )}
        <Button size="xs" variant="secondary" tone="quiet" disabled={disabled || !onDiscardDelivery} onClick={() => void remove()}>
          {t('newChat.remoteOutbox.delete')}
        </Button>
      </div>
      {unconfirmed && delivery.refusal === 'attachmentMissing' && (
        <span className="max-w-full break-words text-right">{t('newChat.remoteOutbox.attachmentMissingMayHaveArrived')}</span>
      )}
      {reason && <span className="max-w-full break-words text-right [overflow-wrap:anywhere]">{reason}</span>}
    </div>
  );
}

function pendingTaskLetterOrigin({ origin, chatMessage, clientId, remoteDelivery }: QueuedMessage) {
  if (origin?.kind !== 'session' || origin.groupRequest || origin.groupThread || origin.pluginReply) return;
  if (chatMessage.sourcePlugin || chatMessage.sourceGroup || chatMessage.hookSource) return;
  if (remoteDelivery || chatMessage.blockedByGhost || chatMessage.askUserStatus === 'pending') return;
  if (isAsyncQuestionReplyClientId(clientId)) return;
  return toMessageAutomationOrigin(origin);
}

export function PendingQueueBubble({
  pluginUi,
  entry,
  sessionId,
  viewerAccountId,
  index,
  count,
  editingClientId,
  steeringClientIds,
  editLocks,
  interactionLocks,
  stopIndex = -1,
  holdPerMessage = false,
  mergeCount = 0,
  onMerge,
  onHold,
  onReleaseHold,
  readOnly,
  retainedUnsent,
  hideRetryDelivery,
  localSend,
  missingWorkdirClientId,
  simplifiedBotConversation = false,
  editShortcut,
  onEdit,
  onSteer,
  onRemove,
  onMove,
  onRetryDelivery,
  onDiscardDelivery,
}: PendingQueueBubbleProps) {
  const { t } = useTranslation();
  const presentation = getPendingQueueRowPresentation(entry);
  const pendingAttachmentNames = entry.sharedTaskAuthor && !entry.chatMessage.files?.length && !entry.chatMessage.images?.length
    && Array.isArray(entry.files)
    ? entry.files.map(file => {
        const name = typeof file?.name === 'string' ? file.name.trim() : '';
        if (name && name.length <= 255 && !/[\\/:\p{Cc}\p{Bidi_Control}]/u.test(name)) return name;
        return file?.category === 'image' ? t('ccAgent.autoTitle.image') : t('ccAgent.autoTitle.file');
      })
    : undefined;
  const editing = editingClientId === entry.clientId;
  const holdRow = resolveQueueHoldRow(stopIndex, index, { held: entry.held === true, perMessage: holdPerMessage });
  const heldStatus = holdPerMessage && holdRow.isHeld;
  const workdirMissing = !heldStatus && !entry.waitingForRemoteAccount && entry.clientId === missingWorkdirClientId;
  const queueStatus = t(heldStatus
    ? 'newChat.pendingQueue.heldStatus'
    : entry.waitingForRemoteAccount
      ? 'newChat.pendingQueue.waitingForDevice'
      : workdirMissing ? 'newChat.pendingQueue.workdirMissing' : 'newChat.pendingQueue.queued');
  const { sending, availability, canEdit } = resolvePendingQueueRowAvailability({
    entry,
    index,
    count,
    steeringClientIds,
    editLocks,
    interactionLocks,
    readOnly,
    readOnlyReason: readOnly ? t('newChat.pendingQueue.regionAria') : null,
  });
  const busy = Object.values(availability.actions).every((action) => action.disabled);
  const holdAvailable = Boolean(onHold) && !readOnly && holdRow.canHold && !busy;
  const releaseAvailable = Boolean(onReleaseHold) && !readOnly && holdRow.canRelease && !busy;
  const movableRow = holdRow.movable;
  const canSteer = Boolean(onSteer) && !availability.actions.steer.disabled && holdRow.canSteer;
  const canMoveUp = !availability.actions.moveUp.disabled && movableRow;
  const canMoveDown = !availability.actions.moveDown.disabled && movableRow;
  const canRemove = !availability.actions.remove.disabled;
  const hasMenuItems = canSteer || holdAvailable || releaseAvailable || canEdit || canMoveUp || canMoveDown || canRemove;
  const menuDisabled = busy || !hasMenuItems;
  const [open, setOpen] = useState(false);
  const sentAt = new Date(entry.chatMessage.createdAt ?? 0).getTime();
  const [statusShown, setStatusShown] = useState(!localSend || Date.now() - sentAt >= 600);
  useEffect(() => {
    if (statusShown) return;
    const timer = setTimeout(() => setStatusShown(true), Math.max(0, sentAt + 600 - Date.now()));
    return () => clearTimeout(timer);
  }, [sentAt, statusShown]);
  useEffect(() => {
    if (menuDisabled) setOpen(false);
  }, [menuDisabled]);
  const letterOrigin = simplifiedBotConversation && presentation.isSession
    && !presentation.isSyntheticTrigger && !editing && !retainedUnsent
    ? pendingTaskLetterOrigin(entry)
    : undefined;
  const senderLabel =
    presentation.senderLabel ??
    (presentation.isSession
      ? t('newChat.pendingQueue.sessionSenderFallback')
      : presentation.isPlugin
        ? t('newChat.pendingQueue.pluginSenderFallback')
        : null);
  const body = presentation.isSyntheticTrigger
    ? t(
        presentation.syntheticKind === 'continue'
          ? 'newChat.pendingQueue.syntheticContinueLabel'
          : 'newChat.pendingQueue.syntheticTriggerLabel',
      )
    : presentation.isOrca || presentation.isScheduler || presentation.isSession || presentation.isPlugin
      ? (presentation.rangedSourceText ?? presentation.displayText)
      : entry.chatMessage.content;
  const status = (
    <div className={`flex max-w-full items-center justify-end gap-1 text-12 text-[var(--text-secondary)] ${simplifiedBotConversation ? "min-h-8" : "min-h-6"}`}>
      {entry.remoteDelivery ? <RemoteQueueStatus entry={entry} readOnly={readOnly} hideRetryDelivery={hideRetryDelivery}
        onRetryDelivery={onRetryDelivery} onDiscardDelivery={onDiscardDelivery} /> : editing ? (
        <>
          <Pencil size={14} />
          <span>{t('newChat.pendingQueue.editingInComposer')}</span>
        </>
      ) : !statusShown || sending ? null : (
        <>
          <DropdownMenu
            open={menuDisabled ? false : open}
            onOpenChange={(next) => {
              if (!menuDisabled) setOpen(next);
            }}
          >
          <DropdownMenuTrigger asChild disabled={menuDisabled}>
            <button
              type="button"
              disabled={menuDisabled}
              className={`flex items-center gap-1 rounded-lg px-1 enabled:hover:bg-[var(--surface-hover)] disabled:cursor-default ${simplifiedBotConversation ? "min-h-8" : "min-h-6"}`}
              aria-label={queueStatus}
              title={heldStatus ? t('newChat.pendingQueue.heldMessageHint') : undefined}
            >
              {heldStatus ? <Pause size={14} /> : workdirMissing ? <CircleAlert size={14} /> : <ListEnd size={14} />}
              <span>{queueStatus}</span>
              {!menuDisabled && <ChevronDown size={12} />}
            </button>
          </DropdownMenuTrigger>
          {!menuDisabled && (
          <DropdownMenuContent align="end">
            {canSteer && onSteer && (
              <DropdownMenuItem
                className="gap-2"
                onSelect={() => {
                  if (!menuDisabled) void onSteer(entry.clientId);
                }}
              >
                <ArrowUp size={16} className="shrink-0" />
                {t('newChat.pendingQueue.steerAction')}
              </DropdownMenuItem>
            )}
            {holdAvailable && (
              <DropdownMenuItem
                className="gap-2"
                onSelect={() => {
                  if (!menuDisabled) onHold?.(entry.clientId);
                }}
              >
                <Pause size={16} className="shrink-0" />
                {t('newChat.pendingQueue.holdAction')}
              </DropdownMenuItem>
            )}
            {releaseAvailable && (
              <DropdownMenuItem
                className="gap-2"
                onSelect={() => {
                  if (!menuDisabled) onReleaseHold?.(entry.clientId);
                }}
              >
                <Play size={16} className="shrink-0" />
                {t('newChat.pendingQueue.releaseHoldAction')}
              </DropdownMenuItem>
            )}
            {canEdit && onMerge && mergeCount >= 2 && (
              <DropdownMenuItem className="gap-2" onSelect={() => onMerge(false)}>
                <Merge size={16} className="shrink-0" />
                {t('newChat.pendingQueue.mergePrevious')}
              </DropdownMenuItem>
            )}
            {canEdit && onMerge && mergeCount > 2 && (
              <DropdownMenuItem className="gap-2" onSelect={() => onMerge(true)}>
                <Merge size={16} className="shrink-0" />
                {t('newChat.pendingQueue.mergePreviousGroup', { count: mergeCount })}
              </DropdownMenuItem>
            )}
            {canEdit && (
              <DropdownMenuItem
                className="gap-2"
                aria-keyshortcuts={editShortcut === '↑' ? 'ArrowUp' : undefined}
                onSelect={() => {
                  if (!menuDisabled) onEdit(entry);
                }}
              >
                <Pencil size={16} className="shrink-0" />
                {t('newChat.pendingQueue.editAction')}
                {editShortcut && <DropdownMenuShortcut aria-hidden>{editShortcut}</DropdownMenuShortcut>}
              </DropdownMenuItem>
            )}
            {canMoveUp && (
              <DropdownMenuItem
                className="gap-2"
                onSelect={() => {
                  if (!menuDisabled) onMove(entry.clientId, index - 1);
                }}
              >
                <ArrowUp size={16} className="shrink-0" />
                {t('newChat.pendingQueue.moveUp')}
              </DropdownMenuItem>
            )}
            {canMoveDown && (
              <DropdownMenuItem
                className="gap-2"
                onSelect={() => {
                  if (!menuDisabled) onMove(entry.clientId, index + 2);
                }}
              >
                <ArrowDown size={16} className="shrink-0" />
                {t('newChat.pendingQueue.moveDown')}
              </DropdownMenuItem>
            )}
            {canRemove && (
              <DropdownMenuItem
                className="gap-2"
                onSelect={() => {
                  if (!menuDisabled) onRemove(entry.clientId);
                }}
              >
                <Trash2 size={16} className="shrink-0" />
                {t('newChat.pendingQueue.cancelSend')}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
          )}
        </DropdownMenu>
        </>
      )}
    </div>
  );
  return (
    <div
      data-pending-queue-message={entry.clientId}
      data-queue-hold={heldStatus ? 'held' : holdRow.isHeld ? 'stop' : holdRow.isAfterStop ? 'after-stop' : undefined}
      className={holdRow.dimmed && !editing ? 'group opacity-45' : 'group'}
    >
      {holdRow.isHeld && !holdPerMessage && (
        <div className="mb-1 text-right">
          <Tip text={t('newChat.pendingQueue.heldHint')} side="top">
            <span className="inline-flex max-w-full items-center gap-1 text-12 text-[var(--text-secondary)]">
              <Pause size={13} aria-hidden />
              {t('newChat.pendingQueue.heldRowLabel')}
            </span>
          </Tip>
        </div>
      )}
      {senderLabel && !letterOrigin && (
        <div className="mb-1 text-right text-12 text-[var(--text-secondary)]">{senderLabel}</div>
      )}
      <UserMessage
        pluginUi={pluginUi}
        {...entry.chatMessage}
        {...(presentation.isSyntheticTrigger
          ? {
              agentReferences: [],
              pastedTextRanges: [],
              slashCommandRanges: [],
              quotesEncoded: false,
            }
          : {})}
        content={body}
        pendingAttachmentNames={pendingAttachmentNames}
        sharedAuthorName={entry.chatMessage.sharedAuthorName ?? entry.sharedTaskAuthor?.displayName}
        sharedAuthorMemberId={entry.chatMessage.sharedAuthorMemberId ?? entry.sharedTaskAuthor?.memberId}
        sharedAuthorAccountId={entry.chatMessage.sharedAuthorAccountId ?? entry.sharedTaskAuthor?.accountId}
        viewerAccountId={viewerAccountId}
        automationOrigin={letterOrigin ?? entry.chatMessage.automationOrigin}
        ownBubble={entry.origin || presentation.isSyntheticTrigger || presentation.isScheduler || presentation.isSession || presentation.isOrca || presentation.isPlugin ? false : undefined}
        isSyntheticTrigger={presentation.isSyntheticTrigger || entry.chatMessage.isSyntheticTrigger}
        isLocalPending={Boolean(localSend || entry.remoteDelivery) && !entry.origin && !presentation.isSyntheticTrigger && !presentation.isScheduler && !presentation.isSession && !presentation.isOrca && !presentation.isPlugin}
        sessionId={sessionId}
        workingDir={entry.createOpts.workingDir ?? ''}
        sourceDevice={entry.sourceDevice ?? entry.chatMessage.sourceDevice}
        sourcePlugin={entry.sourcePlugin ?? entry.chatMessage.sourcePlugin}
        pendingIndicator={
          retainedUnsent ? <CircleAlert size={14} aria-hidden className="text-[var(--error-fg)]" />
            : editing ? <Pencil size={14} /> : sending && statusShown && !entry.remoteDelivery ? <Spinner size={14} /> : null
        }
        simplifiedBotConversation={simplifiedBotConversation}
        pendingEditing={editing}
        pendingActions={status}
      />
    </div>
  );
}
