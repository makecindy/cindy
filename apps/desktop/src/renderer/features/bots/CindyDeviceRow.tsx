import { canonicalBotSessionId } from './botStore';
import { companionDragProps } from './companionDragProps';
import {
  preventMiddleClickAutoscroll,
  type SidebarClickModifiers,
} from '@/lib/sidebarNewWindowActivation';
import { COMPACT_TEAMMATE_ROW_CLASS } from './teammateRowStyle';
import { SIDEBAR_LIST_ROW_ACTIVE_CLASS, SIDEBAR_LIST_ROW_HEIGHT_CLASS } from '@/features/cc-agent/sidebar/listRowStyle';
import type { KeyboardEventHandler, MouseEventHandler, PointerEventHandler, ReactNode } from 'react';
import { Pin } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { isLiveBlackCatAvatar } from './botAvatarIdentity';
import { BotAvatar } from './BotAvatar';
import { resolveCompanionCatState, type CompanionCatState } from './companionCatState';
import { companionPresenceKey } from './companionSidebarVisibility';
import { TeammateRowStatus, TeammateRunningPreview } from './TeammateStatusDot';
import type { TeammateStatus } from '@cindy/maker-shared/teammate-status';
import { CindyDevicePicker } from './CindyDevicePicker';
import type { CindyDeviceOption } from './cindyDeviceRoster';

export function CindyDeviceRow({
  current,
  options,
  selected,
  compact = false,
  status,
  catState,
  subtitle,
  timestamp,
  typing,
  onOpen,
  onSelect,
  onIntent,
  onPointerDown,
  onContextMenu,
  onKeyDown,
  trailingAction,
  children,
}: {
  current: CindyDeviceOption;
  options: readonly CindyDeviceOption[];
  selected: boolean;
  compact?: boolean;
  status: TeammateStatus;
  catState?: CompanionCatState;
  subtitle: ReactNode;
  timestamp: ReactNode;
  typing?: boolean;
  onOpen: (event?: SidebarClickModifiers) => void;
  onSelect: (option: CindyDeviceOption) => void;
  onIntent?: () => void;
  onPointerDown?: PointerEventHandler<HTMLButtonElement>;
  onContextMenu?: MouseEventHandler<HTMLButtonElement>;
  onKeyDown?: KeyboardEventHandler<HTMLButtonElement>;
  trailingAction?: ReactNode;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const bot = current.bot;
  const showRunning = typing && status !== 'awaiting';
  const mutedClass = selected ? 'opacity-70' : 'text-[var(--sidebar-list-muted)]';
  return (
    <div
      data-testid="cindy-device-row"
      className={cn(
        'group relative flex w-full items-center gap-2.5 rounded-lg px-2.5 transition-colors',
        compact ? COMPACT_TEAMMATE_ROW_CLASS : SIDEBAR_LIST_ROW_HEIGHT_CLASS,
        selected
          ? SIDEBAR_LIST_ROW_ACTIVE_CLASS
          : 'text-[var(--sidebar-nav-text)] hover:bg-sidebar-item-hover',
      )}
    >
      <button
        type="button" {...companionDragProps(current.route, bot.name)}
        onMouseEnter={onIntent}
        onFocus={onIntent}
        onPointerDown={onPointerDown}
        onMouseDown={preventMiddleClickAutoscroll}
        onClick={(event) => onOpen(event)}
        onAuxClick={(event) => {
          if (event.button !== 1) return;
          event.preventDefault();
          event.stopPropagation();
          onOpen(event);
        }}
        aria-current={selected ? 'page' : undefined}
        onContextMenu={onContextMenu}
        onKeyDown={onKeyDown}
        className="absolute inset-0 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        aria-label={`${bot.name} · ${current.label}`}
      />
      <span className={cn('relative flex shrink-0', isLiveBlackCatAvatar(bot.avatar) ? 'z-10' : 'pointer-events-none')}>
        <BotAvatar
          bot={bot}
          size={compact ? 'strip' : 'row'}
          miniSessionId={'deviceId' in bot ? bot.sessionId : isLiveBlackCatAvatar(bot.avatar) ? canonicalBotSessionId(bot) : null}
          liveState={catState ?? resolveCompanionCatState({ status, online: !('deviceId' in bot) || bot.online })}
          livePriority={selected ? 'high' : 'normal'}
          sidebarPresenceKey={companionPresenceKey(bot.id, 'deviceId' in bot ? bot.deviceId : undefined)}
          interactive
        />
      </span>
      <div className="pointer-events-none relative grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-0.5">
        <span className="flex min-w-0 items-center gap-2">
          {'pinnedAt' in bot && bot.pinnedAt ? (
            <Pin size={11} aria-label={t('bots.list.pinned')} className="shrink-0" />
          ) : null}
          <span
            className={cn(
              'min-w-0 truncate text-14 leading-5',
              current.unread && 'font-medium',
            )}
          >
            {bot.name}
          </span>
          <CindyDevicePicker
            options={options}
            current={current}
            onSelect={onSelect}
            className={cn(
              'pointer-events-auto min-w-0 shrink px-1 text-11 text-inherit focus-visible:ring-inset',
              compact && 'h-auto min-h-6 leading-tight before:[--button-face-outset:0px]',
              '[--button-face-bg:transparent] [--button-face-border:transparent] [--button-face-outset:0px]',
              'enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:hsl(var(--sidebar-item-hover))] enabled:[&:not([aria-disabled=true])]:active:[--button-face-bg:hsl(var(--sidebar-item-hover))]',
              selected &&
                'enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:color-mix(in_srgb,currentColor_10%,transparent)] enabled:[&:not([aria-disabled=true])]:active:[--button-face-bg:color-mix(in_srgb,currentColor_16%,transparent)]',
            )}
          />
        </span>
        <span data-teammate-timestamp className={cn('min-h-4 justify-self-end whitespace-nowrap text-right text-11 tabular-nums', mutedClass)}>{timestamp}</span>
        <span
          className={cn('min-w-0 truncate text-12 leading-4', !showRunning && mutedClass)}
          title={typeof subtitle === 'string' ? subtitle : undefined}
        >
          {showRunning ? <TeammateRunningPreview>{subtitle}</TeammateRunningPreview> : subtitle}
        </span>
        <span className="flex min-h-4 items-center justify-end gap-1">
          <TeammateRowStatus status={status} unreadCount={current.unreadCount} inline />
          {trailingAction}
        </span>
      </div>
      {children}
    </div>
  );
}
