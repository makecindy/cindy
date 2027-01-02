import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { defaultRangeExtractor, useVirtualizer, type Range } from '@tanstack/react-virtual';
import {
  ChevronDown,
  ChevronRight,
  Clipboard,
  File,
  Globe,
  FilePlus,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderTree,
  Eye,
  PanelRight,
  Pencil,
  Trash2,
  type LucideIcon,
} from 'lucide-react';

import { cn } from '@/lib/utils';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  COMPOSER_MENTION_MIME,
  encodeComposerMentionPayload,
} from '@/lib/composerMentionDrag';
import { isBrowserOpenablePath } from '../../../../shared/browserOpenableExts';
import { pickFileIcon, pickFolderIcon } from './lib/fileIcon';
import { isLightboxImagePath } from './lib/imageExt';
import { TreeLoadErrorPlaceholder } from './TreeLoadErrorPlaceholder';
import type { DirEntry, UseFileTreeReturn } from './hooks/useFileTree';
import { useDelayedFlag } from './hooks/useDelayedFlag';
import { useTreeScrollRestore } from './hooks/useTreeScrollRestore';
import { makeTreeScrollScope } from './lib/treeScrollStore';
import {
  TREE_LIST_PADDING,
  TREE_ROW_PITCH,
  flattenTree,
  treeRowKey,
  type PendingCreate,
} from './lib/treeRows';

export type { PendingCreate } from './lib/treeRows';

const OVERSCAN = 12;

export interface FileTreeViewHandle {
  scrollToPath: (relPath: string) => void;
}

export interface FileTreeViewProps {
  tree: UseFileTreeReturn;
  scrollScope: string;
  active?: boolean;
  selectedPath: string | null;
  onSelectFile: (relPath: string) => void;
  onRetry: () => void;
  onSelectFolder?: (relPath: string) => void;
  onPreviewImage?: (entry: DirEntry) => void;
  onNewFile?: (parentRel: string) => void;
  onNewFolder?: (parentRel: string) => void;
  onDeleteFile?: (entry: DirEntry) => void;
  onCopyFilePath?: (entry: DirEntry) => void;
  onRevealInFolder?: (entry: DirEntry) => void;
  onOpenInFileBrowser?: (entry: DirEntry) => void;
  onOpenInSidebarBrowser?: (entry: DirEntry) => void;
  onOpenInBrowser?: (entry: DirEntry) => void;
  onRename?: (entry: DirEntry) => void;
  pendingCreate?: PendingCreate | null;
  onPendingSubmit?: (name: string) => void;
  onPendingCancel?: () => void;
  renamingPath?: string | null;
  onRenameSubmit?: (newName: string) => void;
  onRenameCancel?: () => void;
}

interface MenuState {
  pos: { x: number; y: number };
  entry: DirEntry;
}

interface TreeMenuAction {
  key: string;
  icon: LucideIcon;
  label: string;
  danger?: boolean;
  onSelect: () => void;
}

function isHtmlPath(filePath: string): boolean {
  return /\.(html?|xhtml)$/i.test(filePath);
}

function alignRowHorizontally(container: HTMLElement | null, relPath: string): boolean {
  if (!container) return false;
  const el = Array.from(container.querySelectorAll<HTMLElement>('[data-relpath]')).find(
    (node) => node.dataset.relpath === relPath,
  );
  if (!el) return false;
  const row = el.getBoundingClientRect();
  const box = container.getBoundingClientRect();
  const delta =
    row.right > box.right ? row.right - box.right : row.left < box.left ? row.left - box.left : 0;
  if (delta !== 0) container.scrollLeft += delta;
  return true;
}

const HORIZONTAL_ALIGN_MAX_FRAMES = 120;

function startRowHorizontalAlign(container: HTMLElement | null, relPath: string): () => void {
  if (!container) return () => {};
  let frames = 0;
  let cancelled = false;
  let rafId: number | null = null;
  const attempt = (): void => {
    rafId = null;
    if (cancelled) return;
    if (alignRowHorizontally(container, relPath)) return;
    if (frames >= HORIZONTAL_ALIGN_MAX_FRAMES || !container.isConnected) return;
    frames += 1;
    rafId = requestAnimationFrame(attempt);
  };
  attempt();
  return () => {
    cancelled = true;
    if (rafId !== null) cancelAnimationFrame(rafId);
    rafId = null;
  };
}

export const FileTreeView = forwardRef<FileTreeViewHandle, FileTreeViewProps>(function FileTreeView(
  {
    tree,
    scrollScope,
    active = true,
    selectedPath,
    onSelectFile,
    onRetry,
    onSelectFolder,
    onPreviewImage,
    onNewFile,
    onNewFolder,
    onDeleteFile,
    onCopyFilePath,
    onRevealInFolder,
    onOpenInFileBrowser,
    onOpenInSidebarBrowser,
    onOpenInBrowser,
    onRename,
    pendingCreate,
    onPendingSubmit,
    onPendingCancel,
    renamingPath,
    onRenameSubmit,
    onRenameCancel,
  },
  ref,
) {
  const { t } = useTranslation();
  const rows = useMemo(
    () => flattenTree(tree.entries, tree.expanded, pendingCreate ?? null),
    [tree.entries, tree.expanded, pendingCreate],
  );

  const [menu, setMenu] = useState<MenuState | null>(null);

  const canOpenEntryInSidebarBrowser = (entry: DirEntry): boolean =>
    entry.type === 'file' && Boolean(onOpenInSidebarBrowser) && isHtmlPath(entry.relPath);
  const canOpenEntryInBrowser = (entry: DirEntry): boolean =>
    entry.type === 'file' && Boolean(onOpenInBrowser) && isBrowserOpenablePath(entry.relPath);
  const hasContextActions = (entry: DirEntry): boolean => {
    if (entry.type === 'directory') {
      return Boolean(
        onNewFile || onNewFolder || onCopyFilePath || onRename || onRevealInFolder,
      );
    }
    return Boolean(
      onOpenInFileBrowser ||
        canOpenEntryInSidebarBrowser(entry) ||
        onCopyFilePath ||
        onRename ||
        onRevealInFolder ||
        canOpenEntryInBrowser(entry) ||
        onDeleteFile,
    );
  };

  const contextMenuRef = useRef<(entry: DirEntry, e: React.MouseEvent<HTMLDivElement>) => void>(
    () => {},
  );
  contextMenuRef.current = (entry, e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!hasContextActions(entry)) return;
    setMenu({ pos: { x: e.clientX, y: e.clientY }, entry });
  };
  const handleRowContextMenu = useCallback(
    (entry: DirEntry, e: React.MouseEvent<HTMLDivElement>) =>
      contextMenuRef.current(entry, e),
    [],
  );

  const containerRef = useRef<HTMLDivElement>(null);
  const horizontalAlignCancelRef = useRef<(() => void) | null>(null);

  const pinnedEditRowIndex = useMemo(() => {
    if (renamingPath) {
      const index = rows.findIndex(
        (row) => row.kind === 'entry' && row.entry.relPath === renamingPath,
      );
      if (index >= 0) return index;
    }
    if (pendingCreate) {
      const index = rows.findIndex(
        (row) =>
          row.kind === 'pending' &&
          row.pending.parentRel === pendingCreate.parentRel &&
          row.pending.kind === pendingCreate.kind,
      );
      if (index >= 0) return index;
    }
    return -1;
  }, [pendingCreate, renamingPath, rows]);

  const rangeExtractor = useCallback(
    (range: Range) => {
      const indexes = defaultRangeExtractor(range);
      if (pinnedEditRowIndex >= 0 && !indexes.includes(pinnedEditRowIndex)) {
        indexes.push(pinnedEditRowIndex);
        indexes.sort((a, b) => a - b);
      }
      return indexes;
    },
    [pinnedEditRowIndex],
  );

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => (active ? containerRef.current : null),
    estimateSize: () => TREE_ROW_PITCH,
    overscan: OVERSCAN,
    paddingStart: TREE_LIST_PADDING,
    paddingEnd: TREE_LIST_PADDING,
    rangeExtractor,
    getItemKey: (index) => {
      const row = rows[index];
      return row ? treeRowKey(row) : index;
    },
  });
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const virtualizerRef = useRef(virtualizer);
  virtualizerRef.current = virtualizer;

  const [extent, setExtent] = useState<{ storeKey: string; width: number }>({
    storeKey: tree.storeKey,
    width: 0,
  });
  const contentLayerRef = useRef<HTMLDivElement | null>(null);
  const virtualItems = virtualizer.getVirtualItems();
  useLayoutEffect(() => {
    if (extent.storeKey !== tree.storeKey) {
      setExtent({ storeKey: tree.storeKey, width: 0 });
      return;
    }
    const inner = contentLayerRef.current;
    if (!inner) return;
    const measured = inner.scrollWidth;
    if (measured > inner.clientWidth && measured > extent.width) {
      setExtent({ storeKey: tree.storeKey, width: measured });
    }
  }, [rows, tree.storeKey, extent, virtualItems]);

  const handleScroll = useTreeScrollRestore(
    makeTreeScrollScope(scrollScope, tree.storeKey),
    tree.treeIdentityKey,
    rows,
    containerRef,
    active,
  );

  const rootMissing = !tree.entries.has('');
  const rootUnread = rootMissing
    && (tree.loadError !== null || (!tree.initialLoading && !tree.loadingPaths.has('')));
  const treeLoading = tree.initialLoading || (rootMissing && !rootUnread);
  const showInitialSpinner = useDelayedFlag(treeLoading);

  useImperativeHandle(
    ref,
    () => ({
      scrollToPath: (relPath: string) => {
        horizontalAlignCancelRef.current?.();
        horizontalAlignCancelRef.current = null;
        const index = rowsRef.current.findIndex(
          (row) => row.kind === 'entry' && row.entry.relPath === relPath,
        );
        if (index < 0) return;
        virtualizerRef.current?.scrollToIndex(index, { align: 'center', behavior: 'smooth' });
        horizontalAlignCancelRef.current = startRowHorizontalAlign(containerRef.current, relPath);
      },
    }),
    [],
  );

  useEffect(
    () => () => {
      horizontalAlignCancelRef.current?.();
    },
    [],
  );
  const menuActions = useMemo<TreeMenuAction[]>(() => {
    if (!menu) return [];
    const entry = menu.entry;
    const close = () => setMenu(null);
    const actions: TreeMenuAction[] = [];
    if (entry.type === 'directory') {
      if (onNewFile) {
        actions.push({
          key: 'new-file',
          icon: FilePlus,
          label: t('ccAgent.workdirBrowse.treeMenu.newFile'),
          onSelect: () => {
            close();
            onNewFile(entry.relPath);
          },
        });
      }
      if (onNewFolder) {
        actions.push({
          key: 'new-folder',
          icon: FolderPlus,
          label: t('ccAgent.workdirBrowse.treeMenu.newFolder'),
          onSelect: () => {
            close();
            onNewFolder(entry.relPath);
          },
        });
      }
      if (onCopyFilePath) {
        actions.push({
          key: 'copy-folder-path',
          icon: Clipboard,
          label: t('ccAgent.workdirBrowse.treeMenu.copyFolderPath'),
          onSelect: () => {
            close();
            onCopyFilePath(entry);
          },
        });
      }
    } else {
      if (onOpenInFileBrowser) {
        actions.push({
          key: 'open-in-file-browser',
          icon: FolderTree,
          label: t(isHtmlPath(entry.relPath) ? 'chat.markdownRenderer.viewSourceFile' : 'ccAgent.workdirBrowse.treeMenu.openInFileBrowser'),
          onSelect: () => {
            close();
            onOpenInFileBrowser(entry);
          },
        });
      }
      if (canOpenEntryInSidebarBrowser(entry)) {
        actions.push({
          key: 'open-in-sidebar-browser',
          icon: PanelRight,
          label: t('chat.markdownRenderer.openInSidebarBrowser'),
          onSelect: () => {
            close();
            onOpenInSidebarBrowser?.(entry);
          },
        });
      }
      if (onCopyFilePath) {
        actions.push({
          key: 'copy-path',
          icon: Clipboard,
          label: t('ccAgent.workdirBrowse.treeMenu.copyFilePath'),
          onSelect: () => {
            close();
            onCopyFilePath(entry);
          },
        });
      }
    }
    if (onRename) {
      actions.push({
        key: 'rename',
        icon: Pencil,
        label: t('ccAgent.workdirBrowse.treeMenu.rename'),
        onSelect: () => {
          close();
          onRename(entry);
        },
      });
    }
    if (onRevealInFolder) {
      actions.push({
        key: 'reveal-in-folder',
        icon: FolderOpen,
        label: t('ccAgent.workdirBrowse.treeMenu.showInFolder'),
        onSelect: () => {
          close();
          onRevealInFolder(entry);
        },
      });
    }
    if (entry.type === 'file') {
      if (canOpenEntryInBrowser(entry)) {
        actions.push({
          key: 'open-in-browser',
          icon: Globe,
          label: t('chat.markdownRenderer.openInBrowser'),
          onSelect: () => {
            close();
            onOpenInBrowser?.(entry);
          },
        });
      }
      if (onDeleteFile) {
        actions.push({
          key: 'delete',
          icon: Trash2,
          label: t('ccAgent.workdirBrowse.treeMenu.deleteFile'),
          danger: true,
          onSelect: () => {
            close();
            onDeleteFile(entry);
          },
        });
      }
    }
    return actions;
  }, [
    menu,
    onCopyFilePath,
    onDeleteFile,
    onNewFile,
    onNewFolder,
    onOpenInBrowser,
    onOpenInFileBrowser,
    onOpenInSidebarBrowser,
    onRevealInFolder,
    onRename,
    t,
  ]);

  const emptyState = rootUnread ? (
    <div className="flex h-full w-full">
      <TreeLoadErrorPlaceholder kind={tree.loadError ?? 'load-failed'} onRetry={onRetry} />
    </div>
  ) : treeLoading ? (
    <div className="flex h-full w-full flex-col items-center justify-center gap-2">
      {showInitialSpinner && (
        <>
          <Spinner size={16} className="text-[var(--cmd-palette-item-meta)]" />
          <span className="text-12 text-[var(--cmd-palette-item-meta)]">
            {t('ccAgent.workdirBrowse.treeLoading')}
          </span>
        </>
      )}
    </div>
  ) : (
    <div className="flex h-full w-full items-center justify-center px-4 text-12 text-[var(--cmd-palette-item-meta)]">
      {t('ccAgent.workdirBrowse.treeEmpty')}
    </div>
  );

  return (
    <div
      ref={containerRef}
      className="tree-hscroll h-full w-full overflow-auto"
      onScroll={handleScroll}
    >
      {rows.length === 0 ? (
        emptyState
      ) : (
        <div ref={contentLayerRef} className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
          {extent.storeKey === tree.storeKey && extent.width > 0 && (
            <div
              aria-hidden
              data-testid="tree-horizontal-extent"
              className="pointer-events-none absolute left-0 top-0 h-px"
              style={{ width: extent.width }}
            />
          )}
          {virtualItems.map((vi) => {
            const row = rows[vi.index];
            if (!row) return null;
            let content: ReactNode;
            if (row.kind === 'pending') {
              content = (
                <InlineTreeRow
                  icon={row.pending.kind === 'folder' ? Folder : File}
                  depth={row.depth}
                  placeholder={row.pending.kind === 'folder' ? 'new-folder' : 'untitled'}
                  onSubmit={onPendingSubmit}
                  onCancel={onPendingCancel}
                />
              );
            } else if (renamingPath === row.entry.relPath) {
              content = (
                <InlineTreeRow
                  icon={row.entry.type === 'directory' ? Folder : File}
                  depth={row.depth}
                  initialValue={row.entry.name}
                  cancelWhenUnchanged
                  selection={row.entry.type === 'file' ? 'basename' : 'all'}
                  onSubmit={onRenameSubmit}
                  onCancel={onRenameCancel}
                />
              );
            } else {
              const { entry, depth } = row;
              content = (
                <FileTreeRow
                  entry={entry}
                  depth={depth}
                  selected={entry.relPath === selectedPath}
                  expanded={tree.expanded.has(entry.relPath)}
                  loading={tree.loadingPaths.has(entry.relPath)}
                  onToggleFolder={tree.toggleFolder}
                  onSelectFile={onSelectFile}
                  onSelectFolder={onSelectFolder}
                  onPreviewImage={onPreviewImage}
                  onContextMenu={handleRowContextMenu}
                />
              );
            }
            return (
              <div
                key={vi.key}
                data-index={vi.index}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  height: TREE_ROW_PITCH,
                  transform: `translateY(${vi.start}px)`,
                }}
              >
                {content}
              </div>
            );
          })}
        </div>
      )}

      <DropdownMenu
        open={menu !== null}
        onOpenChange={(open) => {
          if (!open) setMenu(null);
        }}
      >
        <DropdownMenuTrigger asChild>
          <span
            aria-hidden
            style={{
              position: 'fixed',
              left: menu?.pos.x ?? 0,
              top: menu?.pos.y ?? 0,
              width: 0,
              height: 0,
              pointerEvents: 'none',
            }}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          sideOffset={2}
        >
          {menuActions.map((action) => (
            <DropdownMenuItem
              key={action.key}
              onClick={action.onSelect}
              variant={action.danger ? 'danger' : undefined}
            >
              <action.icon className="mr-2 h-3.5 w-3.5 shrink-0" />
              {action.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
});

interface FileTreeRowProps {
  entry: DirEntry;
  depth: number;
  selected: boolean;
  expanded: boolean;
  loading?: boolean;
  onToggleFolder: (relPath: string) => void;
  onSelectFile: (relPath: string) => void;
  onSelectFolder?: (relPath: string) => void;
  onPreviewImage?: (entry: DirEntry) => void;
  onContextMenu: (entry: DirEntry, e: React.MouseEvent<HTMLDivElement>) => void;
}

const FileTreeRow = memo(function FileTreeRow({
  entry,
  depth,
  selected,
  expanded,
  loading = false,
  onToggleFolder,
  onSelectFolder,
  onSelectFile,
  onPreviewImage,
  onContextMenu,
}: FileTreeRowProps) {
  const { t } = useTranslation();
  const isFolder = entry.type === 'directory';
  const canPreviewImage =
    !isFolder && Boolean(onPreviewImage) && isLightboxImagePath(entry.relPath);
  const showLoadingChevron = useDelayedFlag(loading && isFolder);
  const Chev = expanded ? ChevronDown : ChevronRight;
  const Icon = isFolder ? pickFolderIcon(expanded) : pickFileIcon(entry.name);

  const disclosure = showLoadingChevron
    ? <Spinner size={12} strokeWidth={2} className="text-[var(--cmd-palette-item-meta)]" />
    : <Chev size={12} strokeWidth={2} className="shrink-0 text-[var(--cmd-palette-item-meta)]" />;

  const paddingLeft = depth * 16 + 8;
  const rowStyle = {
    WebkitUserDrag: 'element',
  } as CSSProperties & {
    WebkitUserDrag: 'element';
  };

  const handleClick = () => {
    if (isFolder) (onSelectFolder ?? onToggleFolder)(entry.relPath);
    else onSelectFile(entry.relPath);
  };

  const handleContextMenu = (e: React.MouseEvent<HTMLDivElement>) => onContextMenu(entry, e);

  const handleDragStart = (e: React.DragEvent<HTMLDivElement>) => {
    e.dataTransfer.effectAllowed = 'copy';
    e.dataTransfer.setData(
      COMPOSER_MENTION_MIME,
      encodeComposerMentionPayload({
        type: isFolder ? 'directory' : 'file',
        relPath: entry.relPath,
        name: entry.name,
      }),
    );
    e.dataTransfer.setData('text/plain', entry.relPath);
  };

  return (
    <div
      draggable
      onClick={handleClick}
      onContextMenu={handleContextMenu}
      onDragStart={handleDragStart}
      style={rowStyle}
      data-relpath={entry.relPath}
      className={cn(
        'group/file-row flex h-7 w-full min-w-max shrink-0 items-center rounded-lg pr-2',
        'cursor-pointer text-13 transition-colors',
        selected
          ? 'bg-sidebar-item-active font-medium text-sidebar-item-active-foreground'
          : 'text-foreground hover:bg-sidebar-item-hover',
      )}
    >
      {isFolder && onSelectFolder && (
        <button type="button" aria-label={entry.name} aria-expanded={expanded}
          style={{ marginLeft: paddingLeft }} className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full hover:bg-sidebar-item-hover focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
          onClick={(event) => {
            event.stopPropagation();
            onToggleFolder(entry.relPath);
          }}>
          {disclosure}
        </button>
      )}
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          handleClick();
        }}
        style={{ paddingLeft: isFolder && onSelectFolder ? 0 : paddingLeft }}
        className="flex h-full min-w-0 flex-1 items-center gap-1.5 bg-transparent p-0 text-left text-inherit focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
      >
        {isFolder ? (
          !onSelectFolder && disclosure
        ) : (
          <span aria-hidden className="inline-block w-3 shrink-0" />
        )}
        <Icon
          size={14}
          strokeWidth={1.75}
          className={cn(
            'shrink-0',
            selected
              ? 'text-sidebar-item-active-foreground'
              : 'text-[var(--cmd-palette-item-meta)]',
          )}
        />
        <span className="min-w-0 flex-1 truncate">{entry.name}</span>
      </button>
      {canPreviewImage ? (
        <Tip text={t('ccAgent.workdirBrowse.imagePreview.viewLarge')} side="left">
          <button
            type="button"
            aria-label={t('ccAgent.workdirBrowse.imagePreview.viewLarge')}
            onClick={(event) => {
              event.stopPropagation();
              onPreviewImage?.(entry);
            }}
            className={cn(
              'pointer-events-none flex size-5 shrink-0 select-none items-center justify-center rounded-full opacity-0',
              'transition-[color,background-color,opacity] duration-[var(--motion-fast)] active:scale-[0.98]',
              'group-hover/file-row:pointer-events-auto group-hover/file-row:opacity-100',
              'group-focus-within/file-row:pointer-events-auto group-focus-within/file-row:opacity-100',
              'focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]',
              selected
                ? 'text-sidebar-item-active-foreground'
                : 'text-sidebar-action-icon hover:bg-sidebar-item-hover hover:text-foreground',
            )}
          >
            <Eye size={14} strokeWidth={1.75} />
          </button>
        </Tip>
      ) : null}
    </div>
  );
});

interface InlineTreeRowProps {
  icon: LucideIcon;
  depth: number;
  initialValue?: string;
  cancelWhenUnchanged?: boolean;
  placeholder?: string;
  selection?: 'none' | 'all' | 'basename';
  onSubmit?: (value: string) => void;
  onCancel?: () => void;
}

function InlineTreeRow({
  icon: Icon,
  depth,
  initialValue = '',
  cancelWhenUnchanged = false,
  placeholder,
  selection = 'none',
  onSubmit,
  onCancel,
}: InlineTreeRowProps) {
  const [value, setValue] = useState(initialValue);
  const inputRef = useRef<HTMLInputElement>(null);
  const committedRef = useRef(false);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    if (selection === 'basename') {
      const dot = el.value.lastIndexOf('.');
      if (dot > 0) {
        el.setSelectionRange(0, dot);
        return;
      }
    }
    if (selection !== 'none') el.select();
  }, [selection]);

  const commit = () => {
    if (committedRef.current) return;
    committedRef.current = true;
    const trimmed = value.trim();
    if (!trimmed || (cancelWhenUnchanged && trimmed === initialValue)) {
      onCancel?.();
    } else {
      onSubmit?.(trimmed);
    }
  };

  const cancel = () => {
    if (committedRef.current) return;
    committedRef.current = true;
    onCancel?.();
  };

  const handleKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      commit();
    } else if (e.key === 'Escape' && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
      e.preventDefault();
      cancel();
    }
  };

  return (
    <div
      style={{ paddingLeft: depth * 16 + 8 }}
      className={cn(
        'flex h-7 w-full min-w-max shrink-0 items-center gap-1.5 rounded-lg pr-2',
        'bg-sidebar-item-active text-sidebar-item-active-foreground',
      )}
    >
      <span aria-hidden className="inline-block w-3 shrink-0" />
      <Icon
        size={14}
        strokeWidth={1.75}
        className="shrink-0 text-[var(--cmd-palette-item-meta)]"
      />
      <input
        ref={inputRef}
        type="text"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={handleKey}
        onBlur={commit}
        placeholder={placeholder}
        className={cn(
          'min-w-0 flex-1 bg-transparent text-13 leading-none outline-none',
          'border border-[var(--cmd-palette-item-meta)] rounded-full px-1 py-0.5',
          'text-sidebar-item-active-foreground placeholder:text-[var(--text-placeholder)]',
        )}
      />
    </div>
  );
}

