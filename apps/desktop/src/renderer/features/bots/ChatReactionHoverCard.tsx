import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactElement } from 'react';
import { useTranslation } from 'react-i18next';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { SHARE_EXCLUDE_ATTR } from '@/lib/shareConversationImage';
import { cn } from '@/lib/utils';
import { ReactionGlyph } from './ChatReactionMotion';

const OPEN_DELAY_MS = 250;
const CLOSE_DELAY_MS = 200;
const COMPACT_NAME_LIMIT = 12;
const key = (name: string) => `bots.groupChat.server.${name}`;

export function useReactionHover(scope: string, disabled: boolean) {
  const id = useId();
  const anchor = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const skipFocus = useRef(false);
  const pointerInside = useRef(false);
  const [state, setState] = useState({ scope, open: false, attempt: 0 });
  const open = !disabled && state.scope === scope && state.open;
  const attempt = state.scope === scope ? state.attempt : 0;

  function cancel() {
    clearTimeout(timer.current);
    timer.current = undefined;
  }

  useLayoutEffect(() => () => {
    cancel();
    pointerInside.current = false;
  }, [scope, disabled]);

  function close(restoreFocus = false) {
    cancel();
    pointerInside.current = false;
    if (restoreFocus && list.current?.contains(document.activeElement)) {
      skipFocus.current = true;
      anchor.current?.focus();
      skipFocus.current = false;
    }
    setState(previous => ({ ...previous, open: false }));
  }

  function enter() {
    cancel();
    if (disabled || open) return;
    timer.current = setTimeout(() => {
      timer.current = undefined;
      setState({ scope, open: true, attempt: attempt + 1 });
    }, OPEN_DELAY_MS);
  }

  function leave() {
    cancel();
    if (!open) return;
    timer.current = setTimeout(() => {
      if (!pointerInside.current && document.activeElement !== anchor.current && !list.current?.contains(document.activeElement)) close();
    }, CLOSE_DELAY_MS);
  }

  function pointerLeave() {
    pointerInside.current = false;
    leave();
  }

  function contentEnter() {
    pointerInside.current = true;
    cancel();
  }

  return {
    id, open, attempt, anchor, list, close, leave, cancel, pointerLeave, contentEnter,
    trigger: {
      'aria-describedby': open ? id : undefined,
      onPointerEnter: (event: PointerEvent) => {
        if (event.pointerType === 'touch') return;
        pointerInside.current = true;
        enter();
      },
      onPointerLeave: pointerLeave,
      onFocus: () => {
        if (!skipFocus.current) enter();
      },
      onBlur: leave,
      onKeyDown: (event: KeyboardEvent) => {
        if (event.key === 'ArrowDown' && list.current) {
          event.preventDefault();
          list.current.focus();
        }
      },
    },
  };
}

export function ChatReactionHoverCard({ hover, button, emoji, count, names, returned, failed }: {
  hover: ReturnType<typeof useReactionHover>;
  button: ReactElement;
  emoji: string;
  count: number;
  names?: string;
  returned?: number;
  failed: boolean;
}) {
  const { t } = useTranslation();
  const large = count > COMPACT_NAME_LIMIT;
  const remaining = returned === undefined ? 0 : Math.max(count - returned, 0);
  const title = t(key('reactionPeople'), { count });
  const glyph = <div className={cn('flex shrink-0 items-center justify-center rounded-lg bg-[var(--surface-hover)]',
    large ? 'size-7 text-16' : 'size-9 text-20')} aria-hidden><ReactionGlyph emoji={emoji} /></div>;
  const body = failed ? t(key('reactorsLoadFailed')) : names;

  return <Popover open={hover.open} onOpenChange={open => { if (!open) hover.close(); }}>
    <PopoverAnchor asChild>{button}</PopoverAnchor>
    {hover.open && <PopoverContent id={hover.id} role={large ? 'region' : 'tooltip'}
      {...{ [SHARE_EXCLUDE_ATTR]: '' }} side="top" sideOffset={6} collisionPadding={12}
      aria-label={large ? title : undefined}
      className={cn('flex max-h-[var(--radix-popover-content-available-height)] max-w-[calc(100vw-24px)] flex-col gap-2 border-[var(--border-default)]',
        large ? 'w-64 p-3' : 'w-56 items-center p-3 text-center')}
      onOpenAutoFocus={event => event.preventDefault()}
      onCloseAutoFocus={event => event.preventDefault()}
      onInteractOutside={event => {
        if (hover.anchor.current?.contains(event.target as Node)) event.preventDefault();
      }}
      onEscapeKeyDown={event => {
        if (event.isComposing || event.keyCode === 229) { event.preventDefault(); return; }
        event.preventDefault();
        hover.close(true);
      }}
      onPointerEnter={hover.contentEnter} onPointerLeave={hover.pointerLeave}
      onFocus={hover.cancel} onBlur={hover.leave}
      onWheel={event => event.stopPropagation()}>
      {large ? <>
        <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border-default)] pb-2">
          {glyph}
          <div className="min-w-0">
            <div className="text-13 font-medium">{title}</div>
            {remaining > 0 && <div className="text-11 text-[var(--text-secondary)]">{t(key('reactorsShown'), { count: returned })}</div>}
          </div>
        </div>
        <div ref={hover.list} tabIndex={-1} className="h-28 min-h-0 overflow-y-auto overscroll-contain break-words text-12 focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--focus-ring)]">
          {body}
        </div>
        {remaining > 0 && <div className="shrink-0 border-t border-[var(--border-default)] pt-2 text-11 text-[var(--text-secondary)]">
          {t(key('reactorsRemaining'), { count: remaining })}
        </div>}
      </> : <>
        {glyph}
        <div className="min-h-5 max-w-full overflow-y-auto overscroll-contain break-words text-13">{body}</div>
        <div className="shrink-0 text-11 text-[var(--text-secondary)]">{title}</div>
        {remaining > 0 && <div className="shrink-0 text-11 text-[var(--text-secondary)]">{t(key('reactorsRemaining'), { count: remaining })}</div>}
      </>}
    </PopoverContent>}
  </Popover>;
}
