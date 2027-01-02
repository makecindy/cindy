import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Plus, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Tip } from '@/components/ui/tooltip';
import { VendorIcon, engineIconKindOf } from '@/components/sidebar/VendorIcon';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { AgentKind, Session } from '@/lib/ccAgent.types';
import { makerChatStore } from '@/lib/makerChatStore';
import { getSessionDisplayTitle, toStoredSessionTitle } from '../lib/sessionDisplayTitle';

export interface SessionTabsBarProps {
  activeSessionId: string | null;
  sessions: readonly Session[];
  onActivate: (sessionId: string) => void;
  onCreateNew: (agentKind: AgentKind) => void;
  onClose: (sessionId: string, neighborId: string | null) => void;
  onRename: (sessionId: string, newTitle: string) => void;
  canCreateNew?: boolean;
}

const PEEK_PX = 80;

export function SessionTabsBar({
  activeSessionId,
  sessions,
  onActivate,
  onCreateNew,
  canCreateNew = true,
  onClose,
  onRename,
}: SessionTabsBarProps) {
  const { t } = useTranslation();
  const unnamedLabel = t('ccAgent.common.unnamedSession');
  const runningMap = useSyncExternalStore(
    makerChatStore.subscribeAll,
    makerChatStore.getRunningSnapshot,
    makerChatStore.getRunningSnapshot,
  );
  const scrollRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef(new Map<string, HTMLDivElement>());

  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const committedRef = useRef(false);

  const enterRename = useCallback((sessionId: string, currentTitle: string) => {
    setEditValue(currentTitle);
    committedRef.current = false;
    setRenamingId(sessionId);
  }, []);

  const cancelRename = useCallback(() => {
    setRenamingId(null);
  }, []);

  const commitRename = useCallback(() => {
    if (committedRef.current) return;
    committedRef.current = true;
    const id = renamingId;
    setRenamingId(null);
    if (!id) return;
    const trimmed = editValue.trim();
    const target = sessions.find((s) => s.id === id);
    const original = target?.title ?? '';
    const displayed = target ? getSessionDisplayTitle(target, unnamedLabel, t) : '';
    if (!trimmed || trimmed === original || trimmed === displayed) return;
    onRename(id, target ? toStoredSessionTitle(target, trimmed) : trimmed);
  }, [renamingId, editValue, sessions, onRename, unnamedLabel, t]);

  useEffect(() => {
    if (renamingId && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [renamingId]);

  const firstScrollRef = useRef(true);
  useEffect(() => {
    if (!activeSessionId) return;
    const el = tabRefs.current.get(activeSessionId);
    const scroller = scrollRef.current;
    if (!el || !scroller) return;

    const idx = sessions.findIndex((s) => s.id === activeSessionId);
    const peekRight = idx >= 0 && idx < sessions.length - 1 ? PEEK_PX : 0;
    const peekLeft = idx > 0 ? PEEK_PX : 0;

    const tabLeft = el.offsetLeft;
    const tabRight = tabLeft + el.offsetWidth;
    const viewLeft = scroller.scrollLeft;
    const viewRight = viewLeft + scroller.clientWidth;

    let target: number;
    if (tabLeft - peekLeft < viewLeft) {
      target = Math.max(0, tabLeft - peekLeft);
    } else if (tabRight + peekRight > viewRight) {
      target = tabRight + peekRight - scroller.clientWidth;
    } else {
      return;
    }

    if (firstScrollRef.current) {
      firstScrollRef.current = false;
      scroller.scrollLeft = target;
    } else {
      scroller.scrollTo({ left: target, behavior: 'smooth' });
    }
  }, [activeSessionId, sessions]);

  function handleTabClick(e: React.MouseEvent, sessionId: string): void {
    if (renamingId) return;
    if (e.detail > 1) return;
    if (sessionId !== activeSessionId) onActivate(sessionId);
  }

  function handleTabDoubleClick(e: React.MouseEvent, sessionId: string, title: string): void {
    e.stopPropagation();
    e.preventDefault();
    enterRename(sessionId, title);
  }

  function handleClose(e: React.MouseEvent, sessionId: string): void {
    e.stopPropagation();
    if (sessions.length <= 1) return;
    const idx = sessions.findIndex((s) => s.id === sessionId);
    const neighbor = sessions[idx + 1]?.id ?? sessions[idx - 1]?.id ?? null;
    onClose(sessionId, neighbor);
  }

  function handleWheel(e: React.WheelEvent<HTMLDivElement>): void {
    const el = scrollRef.current;
    if (!el) return;
    if (e.shiftKey || e.deltaX !== 0) return;
    const overflow = el.scrollWidth - el.clientWidth;
    if (overflow <= 0) return;
    e.preventDefault();
    el.scrollLeft += e.deltaY;
  }

  const closable = sessions.length > 1;

  return (
    <div
      className={cn(
        'relative flex h-9 w-full shrink-0 items-stretch',
        'border-b border-[var(--cmd-palette-border)]',
        'bg-[hsl(var(--content-area))]',
      )}
      style={WINDOW_DRAG_STYLE}
    >
      <div
        ref={scrollRef}
        className={cn(
          'min-w-0 flex-1 flex overflow-x-auto overflow-y-hidden',
          'workdir-tabs-scroll',
        )}
        onWheel={handleWheel}
      >
        {sessions.map((session) => {
          const sessionId = session.id;
          const title = getSessionDisplayTitle(session, unnamedLabel, t).trim() || unnamedLabel;
          const vendor = engineIconKindOf(session.agentKind);
          const isActive = sessionId === activeSessionId;
          const isRunning = runningMap.has(sessionId);
          const isEditing = renamingId === sessionId;
          const tabBody = (
            <div
              ref={(node) => {
                if (node) tabRefs.current.set(sessionId, node);
                else tabRefs.current.delete(sessionId);
              }}
              onClick={(e) => handleTabClick(e, sessionId)}
              onDoubleClick={(e) => handleTabDoubleClick(e, sessionId, title)}
              style={WINDOW_NO_DRAG_STYLE}
              className={cn(
                'group/tab relative flex h-full shrink-0 items-center gap-1.5 px-2',
                'border-r border-[var(--cmd-palette-border)]',
                'cursor-pointer text-12 transition-colors',
                isActive
                  ? 'bg-[var(--chat-input-chip-bg)] text-foreground font-medium'
                  : 'text-[var(--cmd-palette-item-meta)] hover:bg-[var(--chat-input-chip-bg)] hover:text-foreground',
              )}
            >
              <VendorIcon
                vendor={vendor}
                size={13}
                running={isRunning}
                className={cn(!isRunning && isActive && 'text-foreground')}
              />
              {isEditing ? (
                <input
                  ref={inputRef}
                  value={editValue}
                  onChange={(e) => setEditValue(e.target.value)}
                  onBlur={commitRename}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      commitRename();
                    }
                    if (e.key === 'Escape' && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
                      e.preventDefault();
                      cancelRename();
                    }
                  }}
                  onClick={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => e.stopPropagation()}
                  className={cn(
                    'max-w-[160px] h-5 px-1 rounded-full',
                    'text-12 font-medium text-foreground',
                    'bg-transparent outline-none',
                    'border-[1.5px] border-[var(--focus-ring)]',
                  )}
                />
              ) : (
                <span className="max-w-[160px] truncate">{title}</span>
              )}
              {closable && !isEditing && (
                <button
                  type="button"
                  onClick={(e) => handleClose(e, sessionId)}
                  aria-label={t('ccAgent.workdirBrowse.sessionTabs.closeSession', { title })}
                  className={cn(
                    'ml-1 inline-flex size-4 shrink-0 items-center justify-center rounded-full',
                    'text-[var(--cmd-palette-item-meta)]',
                    'opacity-0 transition-opacity duration-150',
                    'group-hover/tab:opacity-100 focus-visible:opacity-100',
                    isActive && 'opacity-100',
                    'hover:bg-[var(--cmd-palette-border)] hover:text-foreground',
                  )}
                >
                  <X size={12} strokeWidth={2} />
                </button>
              )}
            </div>
          );
          return (
            <Tip
              key={sessionId}
              text={title}
              side="bottom"
              delay={400}
              disabled={isEditing}
            >
              {tabBody}
            </Tip>
          );
        })}
      </div>

      {canCreateNew && (
      <div className="flex shrink-0 items-center border-l border-[var(--cmd-palette-border)] px-1.5" style={WINDOW_NO_DRAG_STYLE}>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={t('ccAgent.workdirBrowse.sessionTabs.newSession')}
              className={cn(
                'flex size-6 items-center justify-center rounded-lg',
                'text-[var(--settings-section-desc)]',
                'hover:bg-[var(--chat-input-chip-bg)] hover:text-foreground',
                'data-[state=open]:bg-[var(--chat-input-chip-bg)] data-[state=open]:text-foreground',
                'transition-colors outline-none',
              )}
            >
              <Plus size={14} strokeWidth={2} />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            sideOffset={4}
            className="min-w-[140px]"
          >
            <DropdownMenuItem
              onSelect={() => onCreateNew('cc')}
            >
              <VendorIcon vendor="cc" size={14} className="mr-2 text-foreground" />
              Claude
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => onCreateNew('codex')}
            >
              <VendorIcon vendor="codex" size={14} className="mr-2 text-foreground" />
              Codex
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      )}
    </div>
  );
}
