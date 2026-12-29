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

const MIN_PILL_WIDTH = 72;
const PILL_GAP = 4;

function useFittingCount(total: number) {
  const rowRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const [fitting, setFitting] = useState(total);
  const measure = useCallback(() => {
    const row = rowRef.current;
    if (!row) return;
    const items = [...row.children] as HTMLElement[];
    const wrapped = items.findIndex((item) => item.offsetTop > 0);
    const needed = items.reduce((width, item) => width + item.offsetWidth + PILL_GAP + 1, 0);
    const available = row.clientWidth + (moreRef.current ? moreRef.current.offsetWidth + PILL_GAP : 0);
    const name = items[0]?.querySelector<HTMLElement>('[data-pinned-topic-name]');
    const squeezed = name && items[0]!.offsetWidth < MIN_PILL_WIDTH && name.scrollWidth > name.clientWidth;
    setFitting(squeezed ? 0 : wrapped < 0 || needed <= available ? items.length : wrapped);
  }, []);
  useLayoutEffect(measure);
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    return () => observer.disconnect();
  }, [measure]);
  return { rowRef, moreRef, fitting: Math.min(fitting, total) };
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

export function BotDmPinnedTopics({ pinned, openRootClientId }: {
  pinned: BotDmPinnedTopicsValue;
  openRootClientId?: string | null;
}) {
  const { t } = useTranslation();
  const { deviceId, topics, openingSessionId, open } = pinned;
  const writeBlocked = useTopicWriteBlocked(deviceId);
  const writePin = useDmTopicPinWriter(deviceId);
  const { rowRef, moreRef, fitting } = useFittingCount(topics.length);
  const [menu, setMenu] = useState<{ x: number; y: number; open: boolean; sessionId: string } | null>(null);
  const returnRef = useRef<HTMLElement | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const menuOpen = Boolean(menu?.open && topics.some((topic) => topic.sessionId === menu.sessionId));
  const pointerGuard = useTeammateMenuPointerGuard(menuOpen ? menu : null);
  const collapsed = topics.slice(fitting);
  if (moreOpen && collapsed.length === 0) setMoreOpen(false);
  const nameOf = (topic: BotDmPinnedTopic) => topic.title || t('bots.groupChat.server.topic');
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
      className="flex min-w-11 shrink-[9999] items-center gap-1"
      style={WINDOW_NO_DRAG_STYLE}
    >
      <span aria-hidden className="mr-1 h-4 w-px shrink-0 bg-[var(--border-default)]" />
      <div ref={rowRef} className="relative flex h-7 min-w-0 flex-wrap content-start gap-x-1 overflow-hidden">
        {topics.map((topic, index) => {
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
              className={cn(
                'flex h-7 max-w-[min(180px,100%)] items-center gap-1.5 rounded-full border px-2.5 text-13 transition-colors duration-[var(--motion-fast)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] motion-reduce:transition-none',
                active
                  ? 'border-[var(--border-default)] bg-[var(--surface-elevated)] font-medium text-[var(--text-primary)]'
                  : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] aria-busy:bg-[var(--surface-hover)]',
                index >= fitting && 'invisible',
              )}
            >
              <Pin size={12} aria-hidden fill="currentColor" className="shrink-0" />
              <span data-pinned-topic-name className="min-w-0 truncate">{nameOf(topic)}</span>
              {topic.unread && <UnreadDot label={t('bots.dmThread.newReply')} />}
            </button>
          );
        })}
      </div>
      {collapsed.length > 0 && (
        <DropdownMenu open={moreOpen} onOpenChange={setMoreOpen}>
          <DropdownMenuTrigger asChild>
            <button
              ref={moreRef}
              type="button"
              data-testid="bot-pinned-topics-more"
              aria-label={`${t('ccAgent.sidebar.pinned')} · ${collapsed.length}`}
              className="flex h-7 shrink-0 items-center gap-1 rounded-full px-2 text-12 tabular-nums text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] data-[state=open]:bg-[var(--surface-hover)]"
            >
              <span aria-hidden>+{collapsed.length}</span>
              {collapsed.some((topic) => topic.unread) && <UnreadDot />}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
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
