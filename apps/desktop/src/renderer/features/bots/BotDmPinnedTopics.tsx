import { useCallback, useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { Pin } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuFixedAnchor,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { MENU_ITEM_CLASS } from '@/features/cc-agent/sidebar/menuStyles';
import { cn } from '@/lib/utils';
import type { BotDmPinnedTopic, BotDmPinnedTopicsValue } from './pinnedDmTopicSource';
import { useDmTopicPinWriter, useTopicWriteBlocked } from './dmTopicActions';
import { isPrimaryClick, useTeammateMenuPointerGuard } from './useTeammateMenuPointerGuard';

const GAP = 4;
const DIVIDER_SPACE = 9;
const NARROWEST_PILL = 48;
const FIRST_LIMIT = 8;

function countFittingPills({ available, pills, total, more, readable }: {
  available: number; pills: readonly number[]; total: number; more: number; readable: number;
}): number {
  const needed = pills.reduce((width, pill) => width + pill + GAP, -GAP);
  if (pills.length === total && needed <= available) return total;
  if (total === 1) return available >= readable ? 1 : 0;
  const room = available - more - GAP;
  let used = 0;
  let count = 0;
  for (const pill of pills) {
    if (used + pill > room) break;
    used += pill + GAP;
    count += 1;
  }
  return count || (room >= readable ? 1 : 0);
}

function useFittingPills(total: number) {
  const stripRef = useRef<HTMLDivElement>(null);
  const rulerRef = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState({ limit: FIRST_LIMIT, fitting: FIRST_LIMIT });
  const measure = useCallback(() => {
    const strip = stripRef.current;
    const ruler = rulerRef.current;
    if (!strip || !ruler || strip.clientWidth === 0) return;
    const available = strip.clientWidth - DIVIDER_SPACE;
    const [readable = 0, more = 0, ...pills] = ([...ruler.children] as HTMLElement[]).map((item) => item.offsetWidth + 1);
    const limit = Math.max(1, Math.ceil(available / NARROWEST_PILL));
    const fitting = countFittingPills({ available, pills, total, more, readable });
    setFit((current) => current.limit === limit && current.fitting === fitting ? current : { limit, fitting });
  }, [total]);
  useLayoutEffect(() => {
    const strip = stripRef.current;
    const ruler = rulerRef.current;
    if (!strip || !ruler || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(strip);
    observer.observe(ruler);
    return () => observer.disconnect();
  }, [measure]);
  return { stripRef, rulerRef, measure, limit: fit.limit, fitting: Math.min(fit.fitting, fit.limit, total) };
}

const primaryButtonOnly = {
  onPointerUpCapture: (event: PointerEvent) => {
    if (!isPrimaryClick(event)) event.preventDefault();
  },
  onClickCapture: (event: MouseEvent) => {
    if (isPrimaryClick(event)) return;
    event.preventDefault();
    event.stopPropagation();
  },
};

function UnreadDot({ label }: { label?: string }) {
  return (
    <span
      {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
      data-pinned-topic-unread
      className="size-1.5 shrink-0 rounded-full bg-[var(--bot-unread-bg)]"
    />
  );
}

const pillClass = (active: boolean) => cn(
  'flex h-7 min-w-0 max-w-[180px] items-center gap-1.5 rounded-full border px-2.5 text-13',
  active ? 'border-[var(--border-default)] font-medium' : 'border-transparent',
);
const MORE_CLASS = 'flex h-7 shrink-0 items-center gap-1 rounded-full px-2 text-12 tabular-nums';
const BUTTON_CLASS = 'transition-colors duration-[var(--motion-fast)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] motion-reduce:transition-none';

function PillContent({ name, unread, unreadLabel }: { name: string; unread: boolean; unreadLabel?: string }) {
  return <>
    <Pin size={12} aria-hidden fill="currentColor" className="shrink-0" />
    <span className="min-w-0 truncate">{name}</span>
    {unread && <UnreadDot label={unreadLabel} />}
  </>;
}

export function BotDmPinnedTopics({ pinned, openRootClientId }: {
  pinned: BotDmPinnedTopicsValue;
  openRootClientId?: string | null;
}) {
  const { t } = useTranslation();
  const { deviceId, topics, openingSessionId, open } = pinned;
  const writeBlocked = useTopicWriteBlocked(deviceId);
  const writePin = useDmTopicPinWriter(deviceId);
  const { stripRef, rulerRef, measure, limit, fitting } = useFittingPills(topics.length);
  const moreRef = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; open: boolean; sessionId: string } | null>(null);
  const returnRef = useRef<HTMLElement | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const menuOpen = Boolean(menu?.open && topics.some((topic) => topic.sessionId === menu.sessionId));
  const pointerGuard = useTeammateMenuPointerGuard(menuOpen ? menu : null);
  const collapsed = topics.slice(fitting);
  if (moreOpen && collapsed.length === 0) setMoreOpen(false);
  const nameOf = (topic: BotDmPinnedTopic) => topic.title || t('bots.groupChat.server.topic');
  const candidates = topics.slice(0, limit);
  const anyUnread = topics.some((topic) => topic.unread);
  const measured = JSON.stringify([topics.length, anyUnread, candidates.map((topic) =>
    [nameOf(topic), topic.unread, openRootClientId === topic.rootClientId])]);
  useLayoutEffect(measure, [measure, measured]);
  const openMenu = (event: MouseEvent<HTMLElement>, sessionId: string, returnTo: HTMLElement | null = event.currentTarget) => {
    event.preventDefault();
    event.stopPropagation();
    returnRef.current = returnTo;
    setMoreOpen(false);
    setMenu({ x: event.clientX, y: event.clientY, open: true, sessionId });
  };
  return (
    <div
      role="group"
      aria-label={t('ccAgent.sidebar.pinned')}
      data-testid="bot-pinned-topics"
      ref={stripRef}
      className="relative flex min-w-14 flex-1 items-center gap-1"
    >
      <div aria-hidden className="pointer-events-none invisible absolute inset-x-0 top-0 h-0 overflow-hidden">
        <div ref={rulerRef} data-testid="bot-pinned-topics-ruler" className="flex w-max">
          <span className={cn(pillClass(false), 'shrink-0')}>
            <Pin size={12} className="shrink-0" />
            <span className="w-[4em] shrink-0" />
            {topics[0]?.unread && <UnreadDot />}
          </span>
          <span className={MORE_CLASS}>+{topics.length}{anyUnread && <UnreadDot />}</span>
          {candidates.map((topic) => (
            <span key={topic.sessionId} className={cn(pillClass(openRootClientId === topic.rootClientId), 'shrink-0')}>
              <PillContent name={nameOf(topic)} unread={topic.unread} />
            </span>
          ))}
        </div>
      </div>
      <span aria-hidden className="mr-1 h-4 w-px shrink-0 bg-[var(--border-default)]" />
      {fitting > 0 && (
        <div className="flex min-w-0 gap-1 overflow-hidden">
          {topics.slice(0, fitting).map((topic) => {
            const active = openRootClientId === topic.rootClientId;
            return (
              <button
                key={topic.sessionId}
                type="button"
                data-testid="bot-pinned-topic"
                data-pinned-topic={topic.sessionId}
                aria-current={active || undefined}
                aria-busy={topic.sessionId === openingSessionId || undefined}
                title={nameOf(topic)}
                onClick={() => open(topic)}
                onContextMenu={(event) => openMenu(event, topic.sessionId)}
                style={WINDOW_NO_DRAG_STYLE}
                className={cn(
                  pillClass(active),
                  BUTTON_CLASS,
                  active
                    ? 'bg-[var(--surface-elevated)] text-[var(--text-primary)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] aria-busy:bg-[var(--surface-hover)]',
                )}
              >
                <PillContent name={nameOf(topic)} unread={topic.unread} unreadLabel={t('bots.dmThread.newReply')} />
              </button>
            );
          })}
        </div>
      )}
      {collapsed.length > 0 && (
        <DropdownMenu open={moreOpen} onOpenChange={setMoreOpen}>
          <DropdownMenuTrigger asChild>
            <button
              ref={moreRef}
              type="button"
              data-testid="bot-pinned-topics-more"
              data-active={collapsed.some((topic) => openRootClientId === topic.rootClientId) || undefined}
              aria-label={`${t('ccAgent.sidebar.pinned')} · ${collapsed.length}`}
              style={WINDOW_NO_DRAG_STYLE}
              className={cn(MORE_CLASS, BUTTON_CLASS, fitting === 0 && 'px-1', 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] data-[state=open]:bg-[var(--surface-hover)] data-[active=true]:bg-[var(--surface-elevated)] data-[active=true]:text-[var(--text-primary)]')}
            >
              {fitting === 0 && <Pin size={12} aria-hidden fill="currentColor" className="shrink-0" />}
              <span aria-hidden>{fitting > 0 && '+'}{collapsed.length}</span>
              {collapsed.some((topic) => topic.unread) && <UnreadDot />}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align={fitting === 0 ? 'start' : 'end'}
            className="max-h-80 max-w-72 overflow-y-auto"
            {...primaryButtonOnly}
            onCloseAutoFocus={(event) => { if (menuOpen) event.preventDefault(); }}
          >
            {collapsed.map((topic) => (
              <DropdownMenuItem
                key={topic.sessionId}
                className={MENU_ITEM_CLASS}
                aria-current={openRootClientId === topic.rootClientId || undefined}
                onSelect={() => open(topic)}
                onContextMenu={(event) => openMenu(event, topic.sessionId, moreRef.current)}
              >
                <Pin size={12} aria-hidden fill="currentColor" className="shrink-0" />
                <span className="min-w-0 flex-1 truncate">{nameOf(topic)}</span>
                {topic.unread && <UnreadDot label={t('bots.dmThread.newReply')} />}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {menu && (
        <DropdownMenu open={menuOpen} onOpenChange={(next) => { if (!next) setMenu({ ...menu, open: false }); }}>
          <DropdownMenuFixedAnchor x={menu.x} y={menu.y} />
          <DropdownMenuContent
            align="start"
            {...pointerGuard}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              if (document.activeElement === document.body) returnRef.current?.focus({ preventScroll: true });
            }}
          >
            <DropdownMenuItem
              className={MENU_ITEM_CLASS}
              disabled={writeBlocked}
              onSelect={() => writePin(menu.sessionId, false)}
            >
              {t('ccAgent.sidebar.sessionMenu.unpin')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}
