/**
 * 群聊时间线与话题里右键头像／名字弹出的成员菜单：首项为 `@ 名字`，自己的伙伴提供「打开私聊」，
 * 并提供「复制名称」。一个时间线只挂一个菜单，避免每条消息各自持有浮层实例。
 */
import { useRef, type KeyboardEvent, type MouseEvent, type SyntheticEvent } from 'react';
import { AtSign, Copy, MessageSquare } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { toast } from '@/lib/toast';
import type { BotGroupMemberView } from '../../../shared/botGroupChat';
import { botGroupMemberDisplayName } from './BotGroupTimelineModel';

export interface BotGroupMemberContextMenuState {
  member: BotGroupMemberView;
  x: number;
  y: number;
  origin: HTMLElement | null;
}

/** A menu-only member can still activate the button with Enter or Space. */
export function memberContextMenuHandlers(
  member: BotGroupMemberView | undefined,
  show: ((member: BotGroupMemberView, x: number, y: number, origin: HTMLElement) => void) | undefined,
) {
  if (!member || member.isSelf || !show) return undefined;
  const openAtTrigger = (event: SyntheticEvent<HTMLElement>) => {
    const origin = event.currentTarget;
    const rect = origin.getBoundingClientRect();
    show(member, rect.left + 10, rect.bottom, origin);
  };
  return {
    openAtTrigger,
    onContextMenu(event: MouseEvent<HTMLElement>) {
      event.preventDefault();
      event.stopPropagation();
      show(member, event.clientX, event.clientY, event.currentTarget);
    },
    onKeyDown(event: KeyboardEvent<HTMLElement>) {
      if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
      event.preventDefault();
      event.stopPropagation();
      openAtTrigger(event);
    },
  };
}

const settingsKey = (name: string) => `bots.groupChat.server.settings.${name}`;

function memberIdentitySummary(
  member: BotGroupMemberView,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const role = member.assistant
    ? t('bots.groupChat.mention.groupBuddyTag')
    : member.actorKind === 'bot' || (!member.actorKind && !member.role)
      ? member.ownerName ? t(settingsKey('companionOf'), { name: member.ownerName }) : null
      : t(settingsKey(member.role === 'owner' ? 'owner' : member.role === 'admin' ? 'admin' : member.role === 'guest' ? 'guest' : 'member'));
  const orgDetail = member.actorKind === 'human'
    ? (member.departmentPath || member.department || (member.nickname && member.orgName ? member.orgName : null))
    : null;
  const status = member.status === 'active'
    ? ''
    : member.status === 'paused'
      ? t('bots.groupChat.memberStatus.paused')
      : t('bots.groupChat.memberStatus.unavailable');
  return [role, orgDetail, status].filter(Boolean).join(' · ');
}

export function BotGroupMemberContextMenu({
  state,
  canMention,
  canOpenDirectChat,
  onClose,
  onMention,
  onFocusComposer,
  onOpenDirectChat,
}: {
  state: BotGroupMemberContextMenuState | null;
  canMention: boolean;
  canOpenDirectChat: boolean;
  onClose: () => void;
  onMention?: (member: BotGroupMemberView) => void;
  onFocusComposer?: () => void;
  onOpenDirectChat?: (member: BotGroupMemberView) => void;
}) {
  const { t } = useTranslation();
  const restoreFocusRef = useRef(true);
  const pointerDownRef = useRef(false);
  const afterCloseRef = useRef<(() => void) | null>(null);
  const lastStateRef = useRef<BotGroupMemberContextMenuState | null>(null);
  if (state && state !== lastStateRef.current) {
    lastStateRef.current = state;
    restoreFocusRef.current = true;
    pointerDownRef.current = false;
    afterCloseRef.current = null;
  }
  const active = state ?? lastStateRef.current;
  const member = active?.member ?? null;
  const displayName = member ? botGroupMemberDisplayName(member) : '';
  const summary = member ? memberIdentitySummary(member, t) : '';

  return (
    <DropdownMenu
      open={Boolean(state)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DropdownMenuTrigger asChild>
        <span
          aria-hidden="true"
          className="pointer-events-none fixed h-0 w-0"
          style={{ left: active?.x ?? 0, top: active?.y ?? 0 }}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        data-testid="bot-group-member-context-menu"
        className="min-w-44 max-w-64"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const afterClose = afterCloseRef.current;
          afterCloseRef.current = null;
          if (afterClose) {
            afterClose();
            return;
          }
          if (restoreFocusRef.current) active?.origin?.focus({ preventScroll: true });
        }}
        onInteractOutside={() => {
          restoreFocusRef.current = false;
        }}
        onPointerDownCapture={(event) => {
          if (event.button !== 0 || event.ctrlKey) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          pointerDownRef.current = true;
        }}
        onClickCapture={(event) => {
          if (event.button !== 0 || event.ctrlKey) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
      >
        {summary ? (
          <>
            <DropdownMenuLabel className="truncate font-normal" title={summary}>
              {summary}
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
          </>
        ) : null}
        {member && canMention && onMention ? (
          <DropdownMenuItem
            aria-label={t('bots.groupChat.mention.memberAction', { name: displayName })}
            onSelect={() => {
              restoreFocusRef.current = false;
              onMention(member);
              // Re-focus after Radix removes its modal aria-hidden/focus guard.
              afterCloseRef.current = () => { onFocusComposer?.(); };
              onClose();
            }}
          >
            <AtSign size={14} aria-hidden className="mr-2 shrink-0" />
            <span className="min-w-0 truncate">{displayName}</span>
          </DropdownMenuItem>
        ) : null}
        {member && canOpenDirectChat && onOpenDirectChat ? (
          <DropdownMenuItem
            onSelect={() => {
              restoreFocusRef.current = false;
              onClose();
              onOpenDirectChat(member);
            }}
          >
            <MessageSquare size={14} aria-hidden className="mr-2 shrink-0" />
            <span className="min-w-0 truncate">{t('bots.groupChat.mention.openDirectChat')}</span>
          </DropdownMenuItem>
        ) : null}
        {member ? (
          <DropdownMenuItem
            onSelect={() => {
              restoreFocusRef.current = !pointerDownRef.current;
              onClose();
              if (displayName && navigator.clipboard?.writeText) {
                void navigator.clipboard.writeText(displayName).then(
                  () => toast.success(t('chat.messageActionBar.copied')),
                  () => undefined,
                );
              }
            }}
          >
            <Copy size={14} aria-hidden className="mr-2 shrink-0" />
            <span className="min-w-0 truncate">{t('bots.groupChat.mention.copyName')}</span>
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
