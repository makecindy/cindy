import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ChevronsLeft, ChevronsRight, Clipboard, FileDiff, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Tip } from '@/components/ui/tooltip';
import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';
import { pickFileIcon } from './lib/fileIcon';
import { useOpenTabs } from './hooks/useOpenTabs';
import { getTabs as storeGetTabs } from './lib/openTabsStore';
import { clearFileScroll } from './lib/fileScrollStore';
import { toOsAbsolutePath } from './lib/fileMeta';

const log = createLogger('cc-agent.workdir-browse.file-tabs-bar');

const CONTEXT_MENU_VIEWPORT_PADDING = 8;
const CONTEXT_MENU_ESTIMATED_WIDTH = 192;
const CONTEXT_MENU_ESTIMATED_HEIGHT = 220;

function clampMenuPosition(x: number, y: number): { x: number; y: number } {
  const maxX = Math.max(
    CONTEXT_MENU_VIEWPORT_PADDING,
    window.innerWidth - CONTEXT_MENU_ESTIMATED_WIDTH - CONTEXT_MENU_VIEWPORT_PADDING,
  );
  const maxY = Math.max(
    CONTEXT_MENU_VIEWPORT_PADDING,
    window.innerHeight - CONTEXT_MENU_ESTIMATED_HEIGHT - CONTEXT_MENU_VIEWPORT_PADDING,
  );
  return {
    x: Math.min(Math.max(CONTEXT_MENU_VIEWPORT_PADDING, x), maxX),
    y: Math.min(Math.max(CONTEXT_MENU_VIEWPORT_PADDING, y), maxY),
  };
}

export type PinnedTabStatusTone = 'modified' | 'added' | 'deleted' | 'neutral';

export interface PinnedTab {
  label: string;
  tooltip: string;
  statusLetter: string | null;
  statusLabel: string | null;
  statusTone?: PinnedTabStatusTone;
}

export interface FileTabsBarProps {
  workdir: string;
  activePath: string | null;
  onActivate: (relPath: string) => void;
  onActivateAfterClose?: (relPath: string) => void;
  onClear: () => void;
  onBeforeClose?: (relPath: string) => Promise<boolean>;
  isChatRailCollapsed?: boolean;
  onToggleChatRail?: () => void;
  pinnedTab?: PinnedTab | null;
  onClosePinnedTab?: () => void;
  pinnedTrailing?: ReactNode;
}

const PINNED_TAB_STATUS_CLASS: Record<PinnedTabStatusTone, string> = {
  modified: 'text-[var(--warning-fg)]',
  added: 'text-[var(--diff-add-fg)]',
  deleted: 'text-[var(--diff-del-fg)]',
  neutral: 'text-[var(--text-secondary)]',
};

interface DropIndicator {
  insertAt: number;
}

interface ContextMenuState {
  pos: { x: number; y: number };
  relPath: string;
}

interface DragGhost {
  x: number;
  y: number;
  relPath: string;
}

export function FileTabsBar({
  workdir,
  activePath,
  onActivate,
  onActivateAfterClose,
  onClear,
  onBeforeClose,
  isChatRailCollapsed,
  onToggleChatRail,
  pinnedTab = null,
  onClosePinnedTab,
  pinnedTrailing = null,
}: FileTabsBarProps) {
  const { t } = useTranslation();
  const { tabs, closeTabs, reorderTabs } = useOpenTabs(workdir);
  const [dragSrcIdx, setDragSrcIdx] = useState<number | null>(null);
  const [dropIndicator, setDropIndicator] = useState<DropIndicator | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [dragGhost, setDragGhost] = useState<DragGhost | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (contextMenu === null) return;
    const close = () => setContextMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [contextMenu]);

  useEffect(() => {
    if (contextMenu && !tabs.includes(contextMenu.relPath)) {
      setContextMenu(null);
    }
  }, [tabs, contextMenu]);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);
  const tabRefs = useRef(new Map<string, HTMLDivElement>());

  useEffect(() => {
    if (!activePath) return;
    const el = tabRefs.current.get(activePath);
    const scroller = scrollRef.current;
    if (!el || !scroller) return;
    const PEEK_PX = 32;
    const tabLeft = el.offsetLeft;
    const tabRight = tabLeft + el.offsetWidth;
    const viewLeft = scroller.scrollLeft;
    const viewRight = viewLeft + scroller.clientWidth;
    const maxScroll = scroller.scrollWidth - scroller.clientWidth;
    if (tabLeft < viewLeft) {
      const peek = tabLeft > 0 ? PEEK_PX : 0;
      scroller.scrollLeft = Math.max(0, tabLeft - peek);
    } else if (tabRight > viewRight) {
      const peek = tabRight < scroller.scrollWidth ? PEEK_PX : 0;
      scroller.scrollLeft = Math.min(maxScroll, tabRight - scroller.clientWidth + peek);
    }
  }, [activePath]);

  if (tabs.length === 0 && !onToggleChatRail && !pinnedTab) {
    return null;
  }

  function handleTabClick(relPath: string): void {
    if (relPath !== activePath) onActivate(relPath);
  }

  async function closeMany(pathsToClose: readonly string[]): Promise<void> {
    if (pathsToClose.length === 0) return;
    const closeSet = new Set(pathsToClose);
    const activeIsClosing = activePath !== null && closeSet.has(activePath);
    if (activeIsClosing && onBeforeClose && activePath) {
      const ok = await onBeforeClose(activePath);
      if (!ok) return;
    }
    const liveTabs = storeGetTabs(workdir);
    if (activeIsClosing && activePath) {
      const oldIdx = liveTabs.indexOf(activePath);
      let next: string | null = null;
      for (let i = oldIdx + 1; i < liveTabs.length; i++) {
        if (!closeSet.has(liveTabs[i])) {
          next = liveTabs[i];
          break;
        }
      }
      if (!next) {
        for (let i = oldIdx - 1; i >= 0; i--) {
          if (!closeSet.has(liveTabs[i])) {
            next = liveTabs[i];
            break;
          }
        }
      }
      if (next) (onActivateAfterClose ?? onActivate)(next);
      else onClear();
    }
    for (const p of pathsToClose) clearFileScroll(workdir, p);
    closeTabs(pathsToClose);
  }

  async function handleClose(e: React.MouseEvent, relPath: string): Promise<void> {
    e.stopPropagation();
    await closeMany([relPath]);
  }

  async function handleCopyPath(relPath: string): Promise<void> {
    const abs = toOsAbsolutePath(workdir, relPath);
    try {
      await navigator.clipboard.writeText(abs);
      toast.success(t('ccAgent.workdirBrowse.pathCopied'));
    } catch (err) {
      log.warn('clipboard write failed', err);
      toast.warning(t('ccAgent.workdirBrowse.copyFailed'));
    }
  }

  function handleTabMouseDown(e: React.MouseEvent<HTMLDivElement>, idx: number): void {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement | null)?.closest('button') !== null) return;
    e.preventDefault();
    dragCleanupRef.current?.();

    const startX = e.clientX;
    const startY = e.clientY;
    const srcIdx = idx;
    const srcRelPath = tabs[idx];
    let active = false;
    let pendingInsertAt: number | null = null;

    const cleanup = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('blur', onBlur);
    };

    const onMove = (ev: MouseEvent) => {
      if (!active) {
        const dx = Math.abs(ev.clientX - startX);
        const dy = Math.abs(ev.clientY - startY);
        if (dx < 5 && dy < 5) return;
        active = true;
        setDragSrcIdx(srcIdx);
      }
      setDragGhost({ x: ev.clientX, y: ev.clientY, relPath: srcRelPath });
      let insertAt = tabs.length;
      for (let i = 0; i < tabs.length; i++) {
        const el = tabRefs.current.get(tabs[i]);
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        if (ev.clientX < rect.left + rect.width / 2) {
          insertAt = i;
          break;
        }
      }
      if (pendingInsertAt !== insertAt) {
        pendingInsertAt = insertAt;
        setDropIndicator({ insertAt });
      }
    };

    const onUp = () => {
      cleanup();
      dragCleanupRef.current = null;
      if (!active) {
        return;
      }
      const suppressClick = (clickEv: MouseEvent) => {
        clickEv.preventDefault();
        clickEv.stopPropagation();
        window.removeEventListener('click', suppressClick, true);
      };
      window.addEventListener('click', suppressClick, true);
      window.setTimeout(() => window.removeEventListener('click', suppressClick, true), 100);

      if (pendingInsertAt !== null) {
        let target = pendingInsertAt;
        if (srcIdx < target) target -= 1;
        if (target !== srcIdx) reorderTabs(srcIdx, target);
      }
      setDragSrcIdx(null);
      setDropIndicator(null);
      setDragGhost(null);
    };

    const onBlur = () => {
      cleanup();
      dragCleanupRef.current = null;
      if (active) {
        setDragSrcIdx(null);
        setDropIndicator(null);
        setDragGhost(null);
      }
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('blur', onBlur);
    dragCleanupRef.current = cleanup;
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

  return (
    <div
      className={cn(
        'flex h-9 w-full shrink-0 items-stretch',
        'border-b border-[var(--cmd-palette-border)]',
        'bg-background',
      )}
      style={WINDOW_DRAG_STYLE}
    >
      {pinnedTab && (
        <Tip text={pinnedTab.tooltip} mono side="bottom" delay={400}>
          <div
            style={WINDOW_NO_DRAG_STYLE}
            className={cn(
              'relative flex h-9 shrink-0 items-center gap-1.5 pl-3 pr-1.5',
              'border-r border-[var(--cmd-palette-border)]',
              'cursor-default text-12 font-medium select-none',
              'bg-[var(--chat-input-chip-bg)] text-foreground',
            )}
          >
            <FileDiff
              size={14}
              strokeWidth={1.75}
              className={cn('shrink-0', PINNED_TAB_STATUS_CLASS[pinnedTab.statusTone ?? 'neutral'])}
            />
            <span className="max-w-[180px] truncate">{pinnedTab.label}</span>
            {pinnedTab.statusLetter !== null && (
              <span
                className={cn(
                  'font-mono text-11',
                  PINNED_TAB_STATUS_CLASS[pinnedTab.statusTone ?? 'neutral'],
                )}
              >
                {pinnedTab.statusLabel !== null && <span className="sr-only">{pinnedTab.statusLabel}</span>}
                <span aria-hidden={pinnedTab.statusLabel !== null ? true : undefined}>{pinnedTab.statusLetter}</span>
              </span>
            )}
            {onClosePinnedTab && (
              <button
                type="button"
                onClick={onClosePinnedTab}
                aria-label={t('ccAgent.workdirBrowse.changes.closeTab')}
                className={cn(
                  'ml-1 inline-flex size-4 shrink-0 items-center justify-center rounded-full',
                  'text-[var(--cmd-palette-item-meta)]',
                  'hover:bg-[var(--cmd-palette-border)] hover:text-foreground',
                  'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]',
                )}
              >
                <X size={12} strokeWidth={2} />
              </button>
            )}
          </div>
        </Tip>
      )}
      <div
        ref={scrollRef}
        className={cn(
          'min-w-0 flex-1 flex items-center overflow-x-auto overflow-y-hidden',
          'workdir-tabs-scroll',
        )}
        onWheel={handleWheel}
      >
        {tabs.map((relPath, idx) => {
        const name = relPath.split('/').pop() ?? relPath;
        const Icon = pickFileIcon(name);
        const isActive = relPath === activePath;
        const isDragging = dragSrcIdx === idx;
        const showInsertBefore = dropIndicator?.insertAt === idx && dragSrcIdx !== idx;
        const showInsertAfter =
          dropIndicator?.insertAt === idx + 1 && dragSrcIdx !== idx && dragSrcIdx !== idx + 1;
        return (
          <Tip key={relPath} text={relPath} mono side="bottom" delay={400}>
            <div
              ref={(node) => {
                if (node) tabRefs.current.set(relPath, node);
                else tabRefs.current.delete(relPath);
              }}
              style={WINDOW_NO_DRAG_STYLE}
              onMouseDown={(e) => handleTabMouseDown(e, idx)}
              onClick={() => handleTabClick(relPath)}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setContextMenu({ pos: clampMenuPosition(e.clientX, e.clientY), relPath });
              }}
              className={cn(
                'group/tab relative flex h-9 shrink-0 items-center gap-1.5 px-3',
                'border-r border-[var(--cmd-palette-border)]',
                'cursor-pointer text-12 transition-colors select-none',
                isActive
                  ?
                    'bg-[var(--chat-input-chip-bg)] text-foreground font-medium'
                  : 'text-[var(--cmd-palette-item-meta)] hover:bg-[var(--chat-input-chip-bg)] hover:text-foreground',
                isDragging && 'opacity-50',
              )}
            >
              {showInsertBefore && (
                <span
                  aria-hidden
                  className="absolute left-0 top-0 h-full w-[2px] bg-sidebar-action-icon"
                />
              )}
              {showInsertAfter && (
                <span
                  aria-hidden
                  className="absolute right-0 top-0 h-full w-[2px] bg-sidebar-action-icon"
                />
              )}
              <Icon
                size={14}
                strokeWidth={1.75}
                className={cn(
                  'shrink-0',
                  isActive ? 'text-foreground' : 'text-[var(--cmd-palette-item-meta)]',
                )}
              />
              <span className="max-w-[180px] truncate">{name}</span>
              <button
                type="button"
                onClick={(e) => handleClose(e, relPath)}
                aria-label={t('ccAgent.workdirBrowse.tabClose', { name })}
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
            </div>
          </Tip>
        );
      })}
      </div>

      {pinnedTrailing && (
        <div
          className="flex shrink-0 items-center gap-0.5 border-l border-[var(--cmd-palette-border)] px-1.5"
          style={WINDOW_NO_DRAG_STYLE}
        >
          {pinnedTrailing}
        </div>
      )}

      {onToggleChatRail && (
        <div className="flex shrink-0 items-center border-l border-[var(--cmd-palette-border)] px-1.5" style={WINDOW_NO_DRAG_STYLE}>
          <Tip
            text={isChatRailCollapsed ? t('ccAgent.workdirBrowse.chatRail.expand') : t('ccAgent.workdirBrowse.chatRail.collapse')}
            side="bottom"
            delay={300}
          >
            <button
              type="button"
              aria-label={isChatRailCollapsed ? t('ccAgent.workdirBrowse.chatRail.expand') : t('ccAgent.workdirBrowse.chatRail.collapse')}
              aria-pressed={!isChatRailCollapsed}
              onClick={onToggleChatRail}
              className={cn(
                'flex size-6 items-center justify-center rounded-lg',
                'text-[var(--settings-section-desc)]',
                'hover:bg-[var(--chat-input-chip-bg)] hover:text-foreground',
                'transition-colors outline-none',
              )}
            >
              {isChatRailCollapsed ? (
                <ChevronsLeft size={14} strokeWidth={2} />
              ) : (
                <ChevronsRight size={14} strokeWidth={2} />
              )}
            </button>
          </Tip>
        </div>
      )}

      {contextMenu &&
        createPortal(
          (() => {
            const m = contextMenu;
            const currentIdx = tabs.indexOf(m.relPath);
            if (currentIdx === -1) return null;
            const hasLeft = currentIdx > 0;
            const hasRight = currentIdx < tabs.length - 1;
            const hasOthers = tabs.length > 1;
            const itemCls =
              'flex h-7 w-full items-center rounded-lg px-2.5 text-left text-13 leading-none text-[var(--msg-assistant-text)] hover:bg-[var(--cmd-palette-item-hover)] focus:bg-[var(--cmd-palette-item-hover)] focus:outline-none disabled:pointer-events-none disabled:opacity-45';
            const handleSelect = (action: () => void) => {
              setContextMenu(null);
              action();
            };
            return (
              <div
                role="menu"
                aria-orientation="vertical"
                onPointerDown={(e) => e.stopPropagation()}
                onContextMenu={(e) => e.preventDefault()}
                className={cn(
                  'fixed z-fullscreen min-w-[176px] rounded-xl p-0.5 overflow-hidden',
                  'bg-[var(--cmd-palette-bg)]',
                  'border border-[var(--cmd-palette-border)]',
                  'shadow-[shadow:var(--shadow-menu)]',
                )}
                style={{ left: m.pos.x, top: m.pos.y }}
              >
                <button
                  type="button"
                  role="menuitem"
                  className={itemCls}
                  onClick={() => handleSelect(() => void handleCopyPath(m.relPath))}
                >
                  <Clipboard className="mr-2 h-3.5 w-3.5 shrink-0" />
                  <span className="relative top-px">{t('ccAgent.workdirBrowse.tabMenu.copyPath')}</span>
                </button>
                <div className="my-1 h-px bg-[var(--cmd-palette-border)]" />
                <button
                  type="button"
                  role="menuitem"
                  className={itemCls}
                  onClick={() => handleSelect(() => void closeMany([m.relPath]))}
                >
                  <span className="relative top-px">{t('ccAgent.workdirBrowse.tabMenu.close')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={!hasOthers}
                  className={itemCls}
                  onClick={() =>
                    handleSelect(() => void closeMany(tabs.filter((p) => p !== m.relPath)))
                  }
                >
                  <span className="relative top-px">{t('ccAgent.workdirBrowse.tabMenu.closeOthers')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={!hasRight}
                  className={itemCls}
                  onClick={() => handleSelect(() => void closeMany(tabs.slice(currentIdx + 1)))}
                >
                  <span className="relative top-px">{t('ccAgent.workdirBrowse.tabMenu.closeRight')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={!hasLeft}
                  className={itemCls}
                  onClick={() => handleSelect(() => void closeMany(tabs.slice(0, currentIdx)))}
                >
                  <span className="relative top-px">{t('ccAgent.workdirBrowse.tabMenu.closeLeft')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className={itemCls}
                  onClick={() => handleSelect(() => void closeMany(tabs.slice()))}
                >
                  <span className="relative top-px">{t('ccAgent.workdirBrowse.tabMenu.closeAll')}</span>
                </button>
              </div>
            );
          })(),
          document.body,
        )}

      {dragGhost &&
        createPortal(
          (() => {
            const name = dragGhost.relPath.split('/').pop() ?? dragGhost.relPath;
            const Icon = pickFileIcon(name);
            return (
              <div
                aria-hidden
                className={cn(
                  'fixed z-modal pointer-events-none',
                  'flex h-7 items-center gap-1.5 px-3 rounded-lg',
                  'bg-[var(--chat-input-chip-bg)] text-foreground font-medium',
                  'border border-[var(--cmd-palette-border)]',
                  'shadow-[shadow:var(--shadow-menu)]',
                  'text-12 opacity-90',
                )}
                style={{ left: dragGhost.x + 12, top: dragGhost.y + 12 }}
              >
                <Icon
                  size={14}
                  strokeWidth={1.75}
                  className="shrink-0 text-foreground"
                />
                <span className="max-w-[180px] truncate">{name}</span>
              </div>
            );
          })(),
          document.body,
        )}
    </div>
  );
}
