import { Fragment, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Check,
  Copy,
  Ellipsis,
  Link2,
  MessageSquarePlus,
  MessagesSquare,
  SmilePlus,
  Pencil,
  Share,
  Split,
  Trash2,
  Undo2,
  Volume2,
  Square,
} from 'lucide-react';
import { useStableTranslation as useTranslation } from '@/hooks/useStableTranslation';
import { cn } from '@/lib/utils';
import { MENU_ITEM_CLASS } from '@/features/cc-agent/sidebar/menuStyles';
import { CHAT_COLOR_TRANSITION_CLASS, CHAT_ICON_BUTTON_CLASS } from './chatChrome';
import { MessageReadAloudContext } from './MessageReadAloudContext';
import { PluginUiSlot, PluginUiMessageMenuItem, runPluginUiEntry, type PluginUiEntry, type PluginUiMessageCandidates } from '@/cindy-brain/PluginUiContributions';
import { ChatReplyIcon } from './ChatReplyIcon';
import { Spinner } from '@/components/ui/spinner';
import type { ForkAtMessageRunOptions } from './useForkAtMessage';
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tip, Tooltip } from '@/components/ui/tooltip';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { toast } from '@/lib/toast';
import { MessageRelativeTimeText } from './MessageRelativeTimeText';
import { formatAbsolute } from '@/hooks/useRelativeTime';
import { SHARE_EXCLUDE_ATTR } from '@/lib/shareConversationImage';
import { formatCompactTokens, formatTurnCostMoney } from '@/lib/usageFormat';
import { buildTurnUsageTooltipLines } from '@/lib/turnUsageTooltip';
import { messageCostParts } from '@cindy/maker-shared/usage-cost-details';
import { UsageCostPopover } from '@/components/status/UsageCostPopover';
import { TurnGenerationTrace } from '@/components/status/TurnGenerationTrace';
import { traceHasChart } from '@cindy/maker-shared/usage-format';
import type { TurnUsageDetails } from '../../../shared/turnUsageDetails';
import {
  legacyUsdMoney,
  type RegionalMoney,
} from '../../../shared/regionalMoney';

interface MessageActionBarProps {
  pluginUi: PluginUiMessageCandidates;
  sessionId?: string;
  clientId?: string;
  createdAt?: string;
  copyText: string;
  copyLinkText?: string;
  align: 'left' | 'right';
  messageRole?: 'user' | 'assistant';
  simplifiedBotConversation?: boolean;
  readAloudMessage?: { sessionId: string; messageId: string; text: string };
  compact?: boolean;
  companionFooter?: boolean;
  onFork?: (options?: ForkAtMessageRunOptions) => Promise<void>;
  onAddToChat?: () => void;
  onShareAsImage?: () => void;
  replyAction?: { inline?: boolean; onClick: () => void; label: string; count?: number };
  quoteAction?: { onClick: () => void; label: string };
  menuActions?: Array<{ key: string; label: string; icon: ReactNode; onSelect: () => void; disabled?: boolean }>;
  reactionAction?: { label: string; open: boolean; onOpenChange: (open: boolean) => void; onCloseAutoFocus?: (event: Event) => void; disabled?: boolean; content: ReactNode };
  onDelete?: () => Promise<void>;
  onEdit?: () => void;
  editDisabledReason?: string;
  editInMenu?: boolean;
  onRewind?: () => void;
  rewindInFlight?: boolean;
  turnMoney?: RegionalMoney;
  turnCostUsd?: number;
  turnCostIsEstimate?: boolean;
  userTurnMoney?: RegionalMoney;
  userTurnCostUsd?: number;
  userTurnCostIsEstimate?: boolean;
  turnUsageDetails?: TurnUsageDetails;
}

const COPIED_RESET_MS = 2000;

const actionButtonClass = cn(
  CHAT_ICON_BUTTON_CLASS,
  'group h-6 w-6 border-none bg-transparent',
  'enabled:hover:bg-[var(--cmd-palette-item-hover)]',
);
const actionIconClass = cn(
  CHAT_COLOR_TRANSITION_CLASS,
  'text-[var(--cmd-palette-item-meta)] group-hover:text-[var(--msg-assistant-text)]',
);

export function MessageActionBar({
  pluginUi,
  createdAt,
  copyText,
  copyLinkText,
  align,
  messageRole = align === 'right' ? 'user' : 'assistant',
  simplifiedBotConversation = false,
  readAloudMessage,
  compact = false,
  companionFooter = false,
  onFork,
  onAddToChat,
  onShareAsImage,
  replyAction,
  quoteAction,
  menuActions,
  reactionAction,
  onDelete,
  onEdit,
  editDisabledReason,
  editInMenu = false,
  onRewind,
  rewindInFlight = false,
  turnMoney,
  turnCostUsd,
  turnCostIsEstimate = false,
  userTurnMoney,
  userTurnCostUsd,
  userTurnCostIsEstimate = false,
  turnUsageDetails,
  sessionId,
  clientId,
}: MessageActionBarProps) {
  const { t } = useTranslation();
  const reactionTrigger = useRef<HTMLButtonElement>(null);
  const pointerOpenedReaction = useRef(false);
  const [reactionAnchor, setReactionAnchor] = useState<Element | null>(null);
  const readAloud = useContext(MessageReadAloudContext);
  const pluginMenuEntries = messageRole === 'user' ? pluginUi.userMenu : pluginUi.assistantMenu;
  const [copied, setCopied] = useState(false);
  const [forking, setForking] = useState(false);
  const [forkTipHovered, setForkTipHovered] = useState(false);
  const [menuActionPending, setMenuActionPending] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [foldedSecondary, setFoldedSecondary] = useState(false);
  const menuInteractionFromPointerRef = useRef(false);
  const inFlight = forking || menuActionPending || rewindInFlight;
  const moreInFlight = menuActionPending || rewindInFlight;
  const [focusWithin, setFocusWithin] = useState(false);
  const [rowHovered, setRowHovered] = useState(false);
  const barRootRef = useRef<HTMLDivElement | null>(null);
  const barVisible = simplifiedBotConversation || menuOpen || forking || reactionAction?.open;
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyMountedRef = useRef(false);

  useEffect(() => {
    copyMountedRef.current = true;
    return () => {
      copyMountedRef.current = false;
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const row = barRootRef.current?.closest('[class*="group/message"]') ?? barRootRef.current;
    if (!row) return;
    const enter = () => setRowHovered(true);
    const leave = () => setRowHovered(false);
    row.addEventListener('pointerenter', enter);
    row.addEventListener('pointerleave', leave);
    return () => {
      row.removeEventListener('pointerenter', enter);
      row.removeEventListener('pointerleave', leave);
    };
  }, []);

  const handleCopy = useCallback(
    async (e: React.MouseEvent) => {
      e.stopPropagation();
      try {
        await navigator.clipboard.writeText(copyText);
        if (!copyMountedRef.current) return;
        setCopied(true);
        if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = setTimeout(() => {
          copiedTimerRef.current = null;
          setCopied(false);
        }, COPIED_RESET_MS);
      } catch {
      }
    },
    [copyText],
  );

  const handleFork = useCallback(
    async () => {
      if (!onFork || forking) return;
      setForking(true);
      setForkTipHovered(false);
      try {
        await onFork();
      } catch {
      } finally {
        setForking(false);
        setForkTipHovered(false);
      }
    },
    [onFork, forking],
  );

  const handleCopyLink = useCallback(
    async () => {
      if (!copyLinkText) return;
      try {
        await navigator.clipboard.writeText(copyLinkText);
        toast.success(t('chat.messageActionBar.linkCopied'));
      } catch {
        toast.warning(t('chat.messageActionBar.copyLinkFailed'));
      }
    },
    [copyLinkText, t],
  );

  const handleCopyFromMenu = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(copyText);
      toast.success(t('chat.messageActionBar.copied'));
    } catch {
    }
  }, [copyText, t]);

  const handleDelete = useCallback(async () => {
    if (!onDelete || menuActionPending) return;
    setMenuActionPending(true);
    try {
      await onDelete();
    } catch {
    } finally {
      setMenuActionPending(false);
    }
  }, [menuActionPending, onDelete]);

  const handlePluginMenuAction = async (entry: PluginUiEntry) => {
    if (inFlight) return;
    setMenuActionPending(true);
    try { await runPluginUiEntry(entry, sessionId ?? null); }
    catch { toast.error(t('pluginUi.actionFailed')); }
    finally { setMenuActionPending(false); }
  };

  const absText = formatAbsolute(createdAt);
  const Icon = copied ? Check : Copy;

  const copyBtn = (
    <Tooltip.Root key="copy">
      <Tooltip.Trigger asChild>
        <button
          type="button"
          onClick={handleCopy}
          disabled={moreInFlight}
          className={actionButtonClass}
          aria-label={t('chat.messageActionBar.copy')}
        >
          <Icon
            size={14}
            strokeWidth={2}
            className={cn(
              'text-[var(--cmd-palette-item-meta)]',
              !copied && 'group-hover:text-[var(--msg-assistant-text)]',
              CHAT_COLOR_TRANSITION_CLASS,
            )}
          />
        </button>
      </Tooltip.Trigger>
      <Tooltip.Content>{t('chat.messageActionBar.copy')}</Tooltip.Content>
    </Tooltip.Root>
  );

  const shareBtn = onShareAsImage && (
    <Tooltip.Root key="share">
      <Tooltip.Trigger asChild>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onShareAsImage();
          }}
          disabled={inFlight}
          className={actionButtonClass}
          aria-label={t('chat.shareImage.entry')}
        >
          <Share
            size={14}
            strokeWidth={2}
            className={actionIconClass}
          />
        </button>
      </Tooltip.Trigger>
      <Tooltip.Content>{t('chat.shareImage.entry')}</Tooltip.Content>
    </Tooltip.Root>
  );

  const forkBtn = !simplifiedBotConversation && onFork && (
    <Tooltip.Root key="fork" open={!forking && forkTipHovered} onOpenChange={setForkTipHovered}>
      <Tooltip.Trigger asChild>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            void handleFork();
          }}
          disabled={inFlight}
          className={actionButtonClass}
          aria-label={t('chat.messageActionBar.fork')}
        >
          {forking ? (
            <Spinner size={14} strokeWidth={2} className="text-[var(--cmd-palette-item-meta)]" />
          ) : (
            <Split
              size={14}
              strokeWidth={2}
              className={actionIconClass}
            />
          )}
        </button>
      </Tooltip.Trigger>
      <Tooltip.Content>{t('chat.messageActionBar.fork')}</Tooltip.Content>
    </Tooltip.Root>
  );

  const inlineReplyAction = companionFooter && !replyAction?.inline ? undefined : replyAction;
  const replyBtn = (inlineReplyAction || (simplifiedBotConversation && onAddToChat)) && (
    <Tooltip.Root key="reply">
      <Tooltip.Trigger asChild>
        <button
          type="button"
          data-chat-toolbar-secondary={compact ? '' : undefined}
          onClick={(event) => {
            event.stopPropagation();
            (inlineReplyAction?.onClick ?? onAddToChat)?.();
          }}
          disabled={inFlight}
          className={cn(actionButtonClass, inlineReplyAction?.count && 'w-auto min-w-6 gap-1 px-1')}
          aria-label={inlineReplyAction?.label ?? t('chat.messageActionBar.reply')}
        >
          {inlineReplyAction ? <MessagesSquare size={14} strokeWidth={2} className={actionIconClass} />
            : <ChatReplyIcon size={14} strokeWidth={2} className={actionIconClass} />}
          {!!inlineReplyAction?.count && <span className={cn('text-12 tabular-nums', actionIconClass)}>{inlineReplyAction.count}</span>}
        </button>
      </Tooltip.Trigger>
      <Tooltip.Content>{inlineReplyAction?.label ?? t('chat.messageActionBar.reply')}</Tooltip.Content>
    </Tooltip.Root>
  );

  const botReplyBtn = !quoteAction && inlineReplyAction && simplifiedBotConversation && onAddToChat && (
    <Tooltip.Root key="bot-reply">
      <Tooltip.Trigger asChild>
        <button
          type="button"
          data-chat-toolbar-secondary={compact ? '' : undefined}
          onClick={(event) => {
            event.stopPropagation();
            onAddToChat();
          }}
          disabled={inFlight}
          className={actionButtonClass}
          aria-label={t('chat.messageActionBar.reply')}
        >
          <ChatReplyIcon size={14} strokeWidth={2} className={actionIconClass} />
        </button>
      </Tooltip.Trigger>
      <Tooltip.Content>{t('chat.messageActionBar.reply')}</Tooltip.Content>
    </Tooltip.Root>
  );

  const quoteBtn = quoteAction && (
    <Tip key="quote" text={quoteAction.label}>
      <button
        type="button"
        data-chat-toolbar-secondary={compact ? '' : undefined}
        onClick={(event) => {
          event.stopPropagation();
          quoteAction.onClick();
        }}
        disabled={inFlight}
        className={actionButtonClass}
        aria-label={quoteAction.label}
      >
        <ChatReplyIcon size={14} strokeWidth={2} className={actionIconClass} />
      </button>
    </Tip>
  );

  const reactionBtn = reactionAction && (
    <Popover key="reaction" open={reactionAction.open} onOpenChange={open => {
      setReactionAnchor(open ? reactionTrigger.current?.closest('[data-reaction-anchor]') ?? null : null);
      reactionAction.onOpenChange(open);
    }}>
      {reactionAction.open && reactionAnchor && <PopoverAnchor virtualRef={{ current: reactionAnchor }} />}
      <Tip text={reactionAction.label}>
        <PopoverTrigger asChild>
          <button ref={reactionTrigger} type="button" className={actionButtonClass} disabled={inFlight || reactionAction.disabled}
            aria-label={reactionAction.label} onClick={event => {
              pointerOpenedReaction.current = event.detail > 0;
              event.stopPropagation();
            }}>
            <SmilePlus size={14} strokeWidth={2} className={actionIconClass} />
          </button>
        </PopoverTrigger>
      </Tip>
      {reactionAction.open && <PopoverContent side="top" align={align === 'right' ? 'start' : 'end'}
        collisionBoundary={reactionAnchor?.closest('[data-testid="bot-group-timeline"], .thread-panel') ?? undefined} collisionPadding={8}
        className="w-fit p-1" aria-label={reactionAction.label} tabIndex={-1}
        onCloseAutoFocus={reactionAction.onCloseAutoFocus}
        onOpenAutoFocus={event => {
          if (pointerOpenedReaction.current && event.currentTarget instanceof HTMLElement) {
            event.preventDefault();
            event.currentTarget.focus({ preventScroll: true });
          }
        }}>
        {reactionAction.content}
      </PopoverContent>}
    </Popover>
  );

  const timeText = absText && (
    <Tooltip.Root key="time">
      <Tooltip.Trigger asChild>
        <time
          dateTime={createdAt}
          className={cn(
            'inline-flex h-6 items-center text-12 font-normal whitespace-nowrap',
            'relative top-[0.5px]',
            align === 'right' && 'mr-1.5',
            'text-[var(--settings-section-desc)] cursor-default',
          )}
        >
          <MessageRelativeTimeText createdAt={createdAt} live={!!barVisible || rowHovered || focusWithin} />
        </time>
      </Tooltip.Trigger>
      {absText && (
        <Tooltip.Content>
          <span className="whitespace-pre-line">{absText}</span>
        </Tooltip.Content>
      )}
    </Tooltip.Root>
  );

  const [costText, tokensText] = (() => {
    if (compact || align !== 'left') return [null, null];
    const effectiveTurnMoney =
      turnMoney ??
      (typeof turnCostUsd === 'number' && turnCostUsd > 0
        ? legacyUsdMoney(turnCostUsd)
        : undefined);
    const effectiveUserTurnMoney =
      userTurnMoney ??
      (typeof userTurnCostUsd === 'number' && userTurnCostUsd > 0
        ? legacyUsdMoney(userTurnCostUsd)
        : undefined);
    const displayedMoney = effectiveUserTurnMoney ?? effectiveTurnMoney;
    const displayedCostIsEstimate = effectiveUserTurnMoney
      ? userTurnCostIsEstimate
      : turnCostIsEstimate;
    const isUserTurnTotal = effectiveUserTurnMoney != null;
    const parts = displayedMoney ? messageCostParts(
      displayedCostIsEstimate ? { ...displayedMoney, kind: 'value-estimate' } : displayedMoney,
      turnUsageDetails,
    ) : null;
    const costLabel = parts ? [
      ...parts.conversation.map(money => money.kind === 'value-estimate'
        ? t('chat.messageActionBar.turnCostEstimatedValue', { cost: formatTurnCostMoney(money) })
        : formatTurnCostMoney(money)),
      ...parts.additional.map(formatTurnCostMoney),
    ].join(' + ') : '';

    const turnCostTooltipNode =
      displayedMoney && displayedMoney.amount > 0 && turnUsageDetails ? (
        <span className="whitespace-pre-line">
          {buildTurnUsageTooltipLines({
            details: turnUsageDetails,
            t,
            money: displayedMoney,
            usageOnly: !!sessionId,
            isEstimate: displayedCostIsEstimate,
            ...(isUserTurnTotal ? { title: t('chat.messageActionBar.userTurnCostDetailsTitle') } : {}),
          }).join('\n')}
        </span>
      ) : (
        t(
          displayedCostIsEstimate
            ? 'chat.messageActionBar.turnCostEstimated'
            : 'chat.messageActionBar.turnCost',
        )
      );

    const metaTextClassName = cn(
      'inline-flex h-6 items-center text-12 font-normal whitespace-nowrap',
      'relative top-[0.5px]',
      'ml-1.5',
      'text-[var(--settings-section-desc)] cursor-default',
    );

    const turnTrace = turnUsageDetails?.trace && traceHasChart(turnUsageDetails.trace)
      ? <TurnGenerationTrace trace={turnUsageDetails.trace} /> : undefined;

    const costText = displayedMoney && displayedMoney.amount > 0 && (
      <UsageCostPopover key="cost" sessionId={sessionId} clientId={clientId}
        className={metaTextClassName} label={costLabel} fallback={turnCostTooltipNode}
        header={turnTrace} />
    );

    const tokensText = !(displayedMoney && displayedMoney.amount > 0) &&
      turnUsageDetails &&
      turnUsageDetails.totalTokens > 0 && (() => {
        const label = t('chat.messageActionBar.turnTokens', {
          tokens: formatCompactTokens(turnUsageDetails.totalTokens),
        });
        const lines = buildTurnUsageTooltipLines({ details: turnUsageDetails, t }).join('\n');
        return turnTrace ? (
          <UsageCostPopover key="tokens" className={metaTextClassName} label={label} header={turnTrace}
            fallback={<div className="whitespace-pre-line text-12 text-[var(--text-secondary)]">{lines}</div>} />
        ) : (
          <Tooltip.Root key="tokens">
            <Tooltip.Trigger asChild>
              <span className={metaTextClassName}>{label}</span>
            </Tooltip.Trigger>
            <Tooltip.Content>
              <span className="whitespace-pre-line">{lines}</span>
            </Tooltip.Content>
          </Tooltip.Root>
        );
      })();

    const videoSettlements = turnUsageDetails?.videoSettlements;
    if (!videoSettlements?.length) return [costText, tokensText];
    const videoLines = videoSettlements.map(item => item.state === 'pending'
      ? t('chat.messageActionBar.videoSettlementPending')
      : t('chat.messageActionBar.videoSettlementCharged', { cost: `${item.currency === 'CNY' ? '¥' : '$'}${item.chargedAmount}` }));
    const videoLabel = videoLines.length === 1 ? videoLines[0]
      : videoSettlements.some(item => item.state === 'pending') ? t('chat.messageActionBar.videoSettlementPending')
      : t('chat.messageActionBar.videoSettlementComplete');
    return [<Fragment key="video-settlement-cost">{costText || tokensText}<Tooltip.Root key="video-settlement">
      <Tooltip.Trigger asChild><span className={metaTextClassName}>{videoLabel}</span></Tooltip.Trigger>
      <Tooltip.Content><span className="whitespace-pre-line">{videoSettlements.map((item, index) => `${item.model}: ${videoLines[index]}`).join('\n')}</span></Tooltip.Content>
    </Tooltip.Root></Fragment>, null];
  })();

  const editBtn = (onEdit || editDisabledReason) && !editInMenu && (
    <Tooltip.Root key="edit">
      <Tooltip.Trigger asChild>
        <span className="inline-flex">
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onEdit?.();
          }}
          disabled={inFlight || !!editDisabledReason}
          className={actionButtonClass}
          aria-label={t('chat.messageActionBar.edit')}
          aria-description={editDisabledReason}
        >
          <Pencil
            size={14}
            strokeWidth={2}
            className={actionIconClass}
          />
        </button>
        </span>
      </Tooltip.Trigger>
      <Tooltip.Content>{editDisabledReason ?? t('chat.messageActionBar.edit')}</Tooltip.Content>
    </Tooltip.Root>
  );

  const canReadAloud = readAloudMessage && readAloud?.available
    && readAloud.sessionId === readAloudMessage.sessionId && readAloud.canRead(readAloudMessage.text);
  const reading = canReadAloud && readAloud.messageId === readAloudMessage.messageId;
  const readAloudLabel = t(reading ? 'bots.voiceMode.stopReadAloud' : 'bots.voiceMode.readAloud');
  const foldedQuoteAction = compact && foldedSecondary
    ? quoteAction ?? (simplifiedBotConversation && onAddToChat
      ? { onClick: onAddToChat, label: t('chat.messageActionBar.reply') }
      : undefined)
    : undefined;
  const foldedReplyAction = compact && foldedSecondary ? inlineReplyAction : undefined;
  const foldedReadAloud = Boolean(compact && foldedSecondary && canReadAloud);
  const hasFoldedSecondaryMenuItems = Boolean(foldedQuoteAction || foldedReplyAction || foldedReadAloud);

  const canRewind = Boolean(onRewind);
  const onEditInMenu = editInMenu ? onEdit : undefined;
  const addToChatInMenu = simplifiedBotConversation ? undefined : onAddToChat;
  const moreTriggerRef = useRef<HTMLButtonElement>(null);
  const pendingTopicRef = useRef(false);
  const moreMenu = (compact || companionFooter || addToChatInMenu || menuActions?.length || copyLinkText || onEditInMenu || canRewind || onDelete || pluginMenuEntries.length > 0) && (
    <DropdownMenu
      key="more"
      open={menuOpen}
      onOpenChange={(next) => {
        if (next && compact) {
          const secondary = barRootRef.current?.querySelectorAll<HTMLElement>('[data-chat-toolbar-secondary]');
          setFoldedSecondary(Boolean(secondary?.length && [...secondary].some((el) => getComputedStyle(el).display === 'none')));
        }
        setMenuOpen(next);
      }}
    >
      <DropdownMenuTrigger asChild>
        <Tip text={t('chat.messageActionBar.moreActions')}>
          <button
            type="button"
            onClick={(e) => e.stopPropagation()}
            onPointerDown={() => {
              menuInteractionFromPointerRef.current = true;
            }}
            onKeyDown={() => {
              menuInteractionFromPointerRef.current = false;
            }}
            disabled={moreInFlight}
            className={cn(actionButtonClass, 'data-[state=open]:bg-[var(--cmd-palette-item-hover)]')}
            ref={moreTriggerRef}
            aria-label={t('chat.messageActionBar.moreActions')}
          >
            {moreInFlight ? (
              <Spinner size={14} strokeWidth={2} className="text-[var(--cmd-palette-item-meta)]" />
            ) : (
              <Ellipsis
                size={14}
                strokeWidth={2}
                className={actionIconClass}
              />
            )}
          </button>
        </Tip>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={align === 'left' ? 'start' : 'end'}
        sideOffset={4}
        onPointerDownCapture={() => {
          menuInteractionFromPointerRef.current = true;
        }}
        onPointerDownOutside={() => {
          menuInteractionFromPointerRef.current = true;
        }}
        onKeyDownCapture={() => {
          menuInteractionFromPointerRef.current = false;
        }}
        onCloseAutoFocus={(event) => {
          if (pendingTopicRef.current) {
            pendingTopicRef.current = false;
            event.preventDefault();
            moreTriggerRef.current?.focus();
            replyAction?.onClick();
          } else if (menuInteractionFromPointerRef.current) event.preventDefault();
        }}
        className="min-w-[184px]"
      >
        {foldedQuoteAction && (
          <DropdownMenuItem
            disabled={inFlight}
            onSelect={(event) => {
              event.stopPropagation();
              foldedQuoteAction.onClick();
            }}
            className={MENU_ITEM_CLASS}
          >
            <ChatReplyIcon size={14} strokeWidth={2} className="shrink-0" />
            {foldedQuoteAction.label}
          </DropdownMenuItem>
        )}
        {foldedReplyAction && (
          <DropdownMenuItem
            disabled={inFlight}
            onSelect={(event) => {
              event.stopPropagation();
              pendingTopicRef.current = true;
            }}
            className={MENU_ITEM_CLASS}
          >
            <MessagesSquare size={14} strokeWidth={2} className="shrink-0" />
            {foldedReplyAction.label}
          </DropdownMenuItem>
        )}
        {foldedReadAloud && readAloudMessage && readAloud && (
          <DropdownMenuItem
            disabled={readAloud.disabled && !reading}
            onSelect={(event) => {
              event.stopPropagation();
              readAloud.toggle(readAloudMessage.messageId, readAloudMessage.text);
            }}
            className={MENU_ITEM_CLASS}
          >
            {reading ? <Square size={14} strokeWidth={2} className="shrink-0" /> : <Volume2 size={14} strokeWidth={2} className="shrink-0" />}
            {readAloudLabel}
          </DropdownMenuItem>
        )}
        {hasFoldedSecondaryMenuItems && <DropdownMenuSeparator />}
        {compact && (
          <DropdownMenuItem
            onSelect={(event) => {
              event.stopPropagation();
              void handleCopyFromMenu();
            }}
            className={MENU_ITEM_CLASS}
          >
            <Copy size={14} strokeWidth={2} className="shrink-0" />
            {t('chat.messageActionBar.copy')}
          </DropdownMenuItem>
        )}
        {(compact || companionFooter) && onShareAsImage && (
          <DropdownMenuItem
            onSelect={(event) => {
              event.stopPropagation();
              onShareAsImage();
            }}
            className={MENU_ITEM_CLASS}
          >
            <Share size={14} strokeWidth={2} className="shrink-0" />
            {t('chat.shareImage.entry')}
          </DropdownMenuItem>
        )}
        {companionFooter && replyAction && (
          <DropdownMenuItem className={MENU_ITEM_CLASS} disabled={inFlight}
            onSelect={(event) => { event.stopPropagation(); pendingTopicRef.current = true; }}>
            <MessagesSquare size={14} strokeWidth={2} className="shrink-0" />
            {replyAction.label}
          </DropdownMenuItem>
        )}
        {addToChatInMenu && (
          <DropdownMenuItem
            onSelect={(event) => {
              event.stopPropagation();
              addToChatInMenu();
            }}
            className={MENU_ITEM_CLASS}
          >
            <MessageSquarePlus size={14} strokeWidth={2} className="shrink-0" />
            {t('chat.quote.addToChat')}
          </DropdownMenuItem>
        )}
        {menuActions?.map((action) => (
          <DropdownMenuItem
            key={action.key}
            disabled={action.disabled}
            onSelect={(event) => {
              event.stopPropagation();
              action.onSelect();
            }}
            className={MENU_ITEM_CLASS}
          >
            {action.icon}
            {action.label}
          </DropdownMenuItem>
        ))}
        {copyLinkText && (
          <DropdownMenuItem
            onSelect={(event) => {
              event.stopPropagation();
              void handleCopyLink();
            }}
            className={MENU_ITEM_CLASS}
          >
            <Link2 size={14} strokeWidth={2} className="shrink-0" />
            {t('chat.messageActionBar.copyLink')}
          </DropdownMenuItem>
        )}
        {onEditInMenu && (
          <DropdownMenuItem
            disabled={inFlight}
            onSelect={(event) => {
              event.stopPropagation();
              onEditInMenu();
            }}
            className={MENU_ITEM_CLASS}
          >
            <Pencil size={14} strokeWidth={2} className="shrink-0" />
            {t('chat.messageActionBar.edit')}
          </DropdownMenuItem>
        )}
        {canRewind && (
          <DropdownMenuItem
            disabled={rewindInFlight}
            onSelect={(event) => {
              event.stopPropagation();
              if (!rewindInFlight) onRewind?.();
            }}
            className={MENU_ITEM_CLASS}
          >
            <Undo2 size={14} strokeWidth={2} className="shrink-0" />
            {t('chat.messageActionBar.rewind')}
          </DropdownMenuItem>
        )}
        {pluginMenuEntries.length > 0 && (
          <>
            {(compact || companionFooter && (onShareAsImage || replyAction) || addToChatInMenu || menuActions?.length || copyLinkText || onEditInMenu || canRewind) && <DropdownMenuSeparator />}
            {pluginMenuEntries.map(entry => <PluginUiMessageMenuItem key={`${entry.instanceId}:${entry.contribution.id}`}
              entry={entry} sessionId={sessionId ?? null} clientId={clientId} disabled={inFlight} className={MENU_ITEM_CLASS}
              onSelect={() => void handlePluginMenuAction(entry)} />)}
          </>
        )}
        {onDelete && (
          <>
            {(addToChatInMenu || menuActions?.length || copyLinkText || onEditInMenu || canRewind || pluginMenuEntries.length > 0) && (
              <DropdownMenuSeparator />
            )}
            <DropdownMenuItem
              disabled={menuActionPending}
              onSelect={(event) => {
                event.stopPropagation();
                void handleDelete();
              }}
              variant="danger"
              className={MENU_ITEM_CLASS}
            >
              <Trash2 size={14} strokeWidth={2} className="shrink-0" />
              {t('chat.messageActionBar.delete')}
            </DropdownMenuItem>
          </>
        )}
        {(compact || companionFooter) && absText && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="whitespace-pre-line text-12 font-normal text-[var(--settings-section-desc)]">
              {absText}
            </DropdownMenuLabel>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const readAloudBtn = canReadAloud && (
    <Tooltip.Root key="read-aloud">
      <Tooltip.Trigger asChild>
        <button
          type="button"
          data-chat-toolbar-secondary={compact ? '' : undefined}
          className={actionButtonClass}
          aria-label={readAloudLabel}
          aria-pressed={Boolean(reading)}
          aria-busy={Boolean(reading && readAloud.phase === 'preparing')}
          disabled={readAloud.disabled && !reading}
          onClick={(event) => {
            event.stopPropagation();
            readAloud.toggle(readAloudMessage.messageId, readAloudMessage.text);
          }}
        >
          {reading && readAloud.phase === 'preparing' ? (
            <Spinner size={14} strokeWidth={2} className={actionIconClass} />
          ) : reading ? (
            <Square size={14} strokeWidth={2} className={actionIconClass} />
          ) : (
            <Volume2 size={14} strokeWidth={2} className={actionIconClass} />
          )}
        </button>
      </Tooltip.Trigger>
      <Tooltip.Content>
        {readAloud.disabled && !reading ? t('bots.voiceMode.finishBeforeReadAloud') : readAloudLabel}
      </Tooltip.Content>
    </Tooltip.Root>
  );

  const items = companionFooter
    ? [copyBtn, quoteBtn || botReplyBtn, replyBtn, readAloudBtn, editBtn, moreMenu,
        (costText || tokensText) ? <span key="usage" className="inline-flex items-center">{costText || tokensText}</span> : null]
    : compact
    ? align === 'left' ? [quoteBtn || botReplyBtn, replyBtn, readAloudBtn, reactionBtn, editBtn, moreMenu] : [moreMenu, editBtn, reactionBtn, readAloudBtn, replyBtn, quoteBtn || botReplyBtn]
    : align === 'left'
      ? [
          copyBtn,
          shareBtn,
          forkBtn,
          quoteBtn,
          replyBtn,
          readAloudBtn,
          reactionBtn,
          editBtn,
          moreMenu,
          timeText,
          costText || tokensText,
        ]
      : [timeText, copyBtn, shareBtn, forkBtn, quoteBtn, replyBtn, readAloudBtn, reactionBtn, editBtn, moreMenu];

  return (
    <div
      ref={barRootRef}
      {...{ [SHARE_EXCLUDE_ATTR]: '' }}
      data-chat-copy-exclude
      onFocus={(event) => {
        if (event.currentTarget.contains(event.target)) setFocusWithin(true);
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusWithin(false);
      }}
      className={cn(
        'flex flex-wrap items-center gap-0.5',
        companionFooter && 'gap-1 [&>button]:h-8 [&>button]:w-8',
        align === 'right' ? 'justify-end' : 'justify-start',
        companionFooter && (align === 'right' ? 'mr-1.5' : 'ml-1.5'),
        'transition-opacity duration-[var(--motion-enter)] ease-[var(--motion-ease-out)] motion-reduce:transition-none',
        barVisible
          ? 'opacity-100'
          : 'opacity-0 pointer-events-none focus-within:opacity-100 focus-within:pointer-events-auto group-hover/message:opacity-100 group-hover/message:pointer-events-auto',
        moreInFlight && 'opacity-60 pointer-events-none',
      )}
    >
      {pluginUi.messageActions ? <>{items}<PluginUiSlot position="message.actions" sessionId={sessionId} clientId={clientId} role={messageRole} /></> : items}
    </div>
  );
}

export function BubbleHoverToolbar({ side, placement = 'side', open = false, marker, children }: {
  side: 'left' | 'right';
  placement?: 'side' | 'overlay';
  open?: boolean;
  marker?: `data-${string}`;
  children: ReactNode;
}) {
  const left = side === 'left';
  return (
    <div data-chat-copy-exclude {...{ [SHARE_EXCLUDE_ATTR]: '' }} {...(marker ? { [marker]: '' } : {})} data-open={open ? '' : undefined}
      className={cn(
        'chat-bubble-toolbar pointer-events-none absolute z-raised w-max rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-0.5 opacity-0 transition-opacity duration-[var(--motion-fast)] ease-[var(--motion-ease-out)] has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100 group-hover/message:pointer-events-auto group-hover/message:opacity-100 motion-reduce:transition-none [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100',
        placement === 'overlay'
          ? 'chat-thread-hover-toolbar -top-2 right-0'
          : cn('top-0', left ? 'right-full mr-1.5' : 'left-full ml-1.5'),
      )}>
      {children}
    </div>
  );
}
