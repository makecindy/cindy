import { ProjectIcon } from '@/features/cc-agent/sidebar/ProjectIcon';
import { useProjectInfo } from '@/features/cc-agent/hooks/useProjectInfo';
import { resolveProjectIcon } from '@cindy/maker-shared/project-alias-sync';
import { ErrorNotice } from '@/components/ui/error-notice';
import { SearchInput } from '@/components/ui/search-input';
import { Button } from '@/components/ui/button';
import {
  Folder,
  FolderPlus,
  Globe,
  Loader2,
  MessageCircle,
  RefreshCw,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';

import { cn } from '@/lib/utils';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { recentWorkdirsStore } from '@/lib/recentWorkdirsStore';

const RECENT_FOLDERS_KEY = 'cc-agent-recent-folders';
const MAX_RECENT = 5;

export interface RecentFolder {
  path: string;
  name: string;
}

export interface FolderPickerOption {
  /** Stable key across machines. Falls back to path for local-only callers. */
  key?: string;
  path: string;
  name: string;
  description?: string;
  /** true = 目录已不在磁盘上(迁移/删除),行置灰并提示,仍可选(磁盘可能重新挂载)。 */
  missing?: boolean;
  /** Present only when this path belongs to a paired device. */
  remoteDevice?: {
    deviceId: string;
    deviceName: string;
  };
}

function PickerProjectIcon({ project }: { project: FolderPickerOption }) {
  const deviceId = project.remoteDevice?.deviceId ?? null;
  const info = useProjectInfo(deviceId);
  // The path belongs to the selected computer; UI option keys can also contain device IDs.
  const projectKey = `local:${project.path}`;
  return <ProjectIcon value={resolveProjectIcon(info, projectKey)} projectKey={projectKey}
    projectName={project.name} deviceId={deviceId}
    automaticEnabled={(info?.settingsVersion ?? 0) >= 4} size={24} />;
}

/**
 * 项目区当前所属的设备(#807 方案 B)。设备由创建页的设备 pill 选定,这里只负责在**该设备的
 * 语境内**渲染「对话 + 项目」:所以不需要跨设备分组,列表长度不随设备数膨胀,「对话」也只出现
 * 一次(它归属当前设备,而不是悬在所有设备之上)。
 */
export interface FolderPickerDeviceScope {
  deviceId: string;
  deviceName: string;
  /** 远程项目读取状态；只有 ready + 空数组才允许渲染权威空态。 */
  status: 'loading' | 'ready' | 'error';
  error?: string | null;
  retry?: () => void;
}

export type FolderPickerSelectSource = 'project' | 'recent' | 'browse' | 'dialogue';

const WHEEL_LINE_HEIGHT = 16;

/** 带路径的项目行高 56px,可视区约放 4 行;超过这个数才有必要搜索。 */
const PROJECT_SEARCH_MIN_COUNT = 5;

/**
 * 项目列表的可视高度刻意不取行高(56px)整数倍:4.5 行让第 5 行露出半截,
 * 用户一眼看出下面还有内容。224px(恰好 4 行)时第 5 行正卡在边界外,看不出能滚动。
 */
const PROJECT_LIST_MAX_HEIGHT_CLASS = 'max-h-[252px]';

/**
 * 窗口矮到放不下整份菜单时,列表先让出高度,但至少留约 1 行半(半行提示还能滚动);
 * 只有一行内容(空态、读取中)时不设下限,免得给短内容撑出空白。
 */
const LIST_SHRINK_MIN_HEIGHT_CLASS = 'min-h-[66px]';

/** 菜单离窗口边缘的最小距离;调用方传了 collisionPadding 时以调用方为准。 */
const DEFAULT_COLLISION_PADDING = 8;

export function filterFolderPickerOptions(
  options: readonly FolderPickerOption[],
  query: string,
): readonly FolderPickerOption[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return options;
  return options.filter((option) =>
    [option.name, option.description, option.path].some((field) =>
      field?.toLowerCase().includes(needle),
    ),
  );
}

/**
 * Read recent folders from localStorage.
 */
export function getRecentFolders(): RecentFolder[] {
  try {
    const raw = localStorage.getItem(RECENT_FOLDERS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as RecentFolder[];
    return Array.isArray(parsed) ? parsed.slice(0, MAX_RECENT) : [];
  } catch {
    return [];
  }
}

/**
 * Add a folder to the recent list. If it already exists, move it to the front.
 */
export function addRecentFolder(folderPath: string): void {
  const name = folderPath.split(/[\\/]/).pop() ?? folderPath;
  const current = getRecentFolders();
  const filtered = current.filter((f) => f.path !== folderPath);
  const updated = [{ path: folderPath, name }, ...filtered].slice(0, MAX_RECENT);
  try {
    localStorage.setItem(RECENT_FOLDERS_KEY, JSON.stringify(updated));
  } catch {
    // Storage full or unavailable — silently ignore
  }
}

function normalizeWheelDeltaY(e: WheelEvent): number {
  if (e.deltaMode === WheelEvent.DOM_DELTA_LINE) return e.deltaY * WHEEL_LINE_HEIGHT;
  if (e.deltaMode === WheelEvent.DOM_DELTA_PAGE) return e.deltaY * window.innerHeight;
  return e.deltaY;
}

function canScrollBy(el: HTMLElement | null, deltaY: number): el is HTMLElement {
  if (!el || el.scrollHeight <= el.clientHeight) return false;
  if (deltaY > 0) return el.scrollTop + el.clientHeight < el.scrollHeight - 1;
  if (deltaY < 0) return el.scrollTop > 0;
  return false;
}

function handleFolderPickerWheel(e: WheelEvent) {
  e.stopPropagation();

  const current = e.currentTarget;
  if (!(current instanceof HTMLElement)) return;
  const target = e.target instanceof Element ? e.target : null;
  const deltaY = normalizeWheelDeltaY(e);
  const list = current.querySelector<HTMLElement>('[data-folder-picker-scroll="true"]');
  // In a window too short for the whole menu, the section above the pinned
  // actions scrolls as well. Once the list cannot move further, the same wheel
  // moves that section so the rows it hides can still be reached.
  const section = current.querySelector<HTMLElement>('[data-folder-picker-section="true"]');
  const rowList = target?.closest<HTMLElement>('[data-folder-picker-scroll="true"]') ?? null;
  // Over the list (including SVG icons), keep native wheel/trackpad scrolling
  // while it can still move this way. Its overscroll-contain stops the browser
  // from passing the rest outward, so at its end hand the wheel to the section.
  if (rowList && (canScrollBy(rowList, deltaY) || !canScrollBy(section, deltaY))) return;

  // Heading, search and footer forward to the list. Cancel first so the browser
  // cannot also scroll an ancestor; a non-cancelable event must not be forwarded.
  if (!e.cancelable || e.defaultPrevented) return;
  e.preventDefault();
  const scrollRoot = rowList
    ? section
    : canScrollBy(list, deltaY)
      ? list
      : canScrollBy(section, deltaY)
        ? section
        : null;
  if (!scrollRoot) return;

  scrollRoot.scrollTop += deltaY;
}

interface FolderPickerPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (
    folderPath: string,
    source: FolderPickerSelectSource,
    option?: FolderPickerOption,
  ) => void | Promise<void>;
  projectOptions?: readonly FolderPickerOption[];
  allowDialogue?: boolean;
  allowRemove?: boolean;
  /** Use a folder icon without fetching per-project icon data. */
  staticProjectIcons?: boolean;
  browseLabel?: string;
  /**
   * 非空 = 项目区列的是这台对端设备的项目(本机时不传)。只用于空态文案与「浏览文件夹」
   * 的目标设备,行本身的归属仍看每个 option 的 remoteDevice。
   */
  deviceScope?: FolderPickerDeviceScope;
  onRemoveRemoteProject?: (option: FolderPickerOption) => void | Promise<void>;
  /**
   * 仅 isProjectPicker 模式下生效, 且只在传入时显示。回调激发 = 用户想从远端
   * 添加一个新的项目目录;调用方应关闭 popover 并打开 AddRemoteProjectDialog。
   * 上层按当前可用的 SSH / device-link 目标决定是否传入,这里不做判断。
   */
  onAddRemoteProject?: (deviceId?: string) => void;
  onCreateProject?: () => void;
  side?: 'top' | 'right' | 'bottom' | 'left';
  align?: 'start' | 'center' | 'end';
  sideOffset?: number;
  collisionPadding?: number;
  children: React.ReactNode;
}

export function FolderPickerPopover({
  open,
  onOpenChange,
  onSelect,
  projectOptions,
  allowDialogue = true,
  allowRemove = true,
  staticProjectIcons = false,
  browseLabel,
  deviceScope,
  onRemoveRemoteProject,
  onAddRemoteProject,
  onCreateProject,
  side,
  align = 'end',
  sideOffset = 4,
  collisionPadding,
  children,
}: FolderPickerPopoverProps) {
  const { t } = useTranslation();
  const isProjectPicker = projectOptions !== undefined;
  // A teammate's project is reached from the teammate, not offered as a place for new work.
  const effectiveProjectOptions = useMemo(
    () => (projectOptions ?? []).filter((option) => !isTeammateProjectPath(option.path)),
    [projectOptions],
  );
  const recentFolders = (open && !isProjectPicker ? getRecentFolders() : [])
    .filter((folder) => !isTeammateProjectPath(folder.path));
  const selectionPendingRef = useRef(false);
  const [selectionPending, setSelectionPending] = useState(false);
  const [projectQuery, setProjectQuery] = useState('');
  const [browseFailed, setBrowseFailed] = useState(false);
  const projectSearchRef = useRef<HTMLInputElement>(null);
  const [popoverEl, setPopoverEl] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!popoverEl) return;
    // React onWheel is passive. Track the actual portal node so late mounting
    // and closing/reopening both attach and remove the cancelable listener.
    popoverEl.addEventListener('wheel', handleFolderPickerWheel, { passive: false });
    return () => popoverEl.removeEventListener('wheel', handleFolderPickerWheel);
  }, [popoverEl]);
  // 用 state 持有列表元素:内容经 Radix Portal 渲染,首个 commit 时还没挂进 DOM,
  // 普通 ref 配依赖数组的 effect 会在元素出现前测量一次,之后列表不变就再也不测。
  const [projectScrollEl, setProjectScrollEl] = useState<HTMLDivElement | null>(null);
  const [scrollFade, setScrollFade] = useState({ top: false, bottom: false });
  const showProjectSearch =
    isProjectPicker && effectiveProjectOptions.length >= PROJECT_SEARCH_MIN_COUNT;
  const activeProjectQuery = showProjectSearch ? projectQuery.trim() : '';
  const visibleProjectOptions = useMemo(
    () => filterFolderPickerOptions(effectiveProjectOptions, activeProjectQuery),
    [effectiveProjectOptions, activeProjectQuery],
  );
  // 当前高亮的项目行:回车选它,方向键与鼠标移动都改它。null = 默认:有词指向首个结果,
  // 无词不高亮。每次改词(输入、Esc 清空、关闭)都显式回到默认,回到曾输入过的词也不复活
  // 旧高亮;另记下所在的搜索词,搜索框因项目数变化出现/消失时同样回到默认。
  // 列表异步变短时夹到末项;空列表时为 -1。
  const [highlight, setHighlight] = useState<{ query: string; index: number | null }>({
    query: '',
    index: null,
  });
  const resetHighlight = () => setHighlight({ query: '', index: null });
  const highlightIndex = Math.min(
    highlight.index !== null && highlight.query === activeProjectQuery
      ? highlight.index
      : activeProjectQuery
        ? 0
        : -1,
    visibleProjectOptions.length - 1,
  );
  const setHighlightIndex = (index: number) => {
    if (index === highlightIndex) return;
    setHighlight({ query: activeProjectQuery, index });
  };

  // 每次打开都从完整列表开始,不残留上次的搜索词与高亮。
  useEffect(() => {
    if (!open) {
      setProjectQuery('');
      setHighlight({ query: '', index: null });
      setBrowseFailed(false);
    }
  }, [open]);

  // 项目异步到达(远程设备首读、本机首次加载)时搜索框晚于弹层出现,onOpenAutoFocus 已错过。
  // 本次打开内搜索框首次出现时补一次聚焦;只接管仍停在弹层内的焦点,不抢用户已移走的焦点。
  const searchAutoFocusedRef = useRef(false);
  useEffect(() => {
    if (!open) {
      searchAutoFocusedRef.current = false;
      return;
    }
    const input = projectSearchRef.current;
    if (!showProjectSearch || !input || searchAutoFocusedRef.current) return;
    searchAutoFocusedRef.current = true;
    const active = document.activeElement;
    if (active === input) return;
    const content = input.closest('[role="dialog"]');
    if (!active || active === document.body || content?.contains(active)) input.focus();
  }, [open, showProjectSearch]);

  const updateScrollFade = useCallback(() => {
    const el = projectScrollEl;
    const next = el
      ? {
          top: el.scrollTop > 1,
          bottom: el.scrollTop + el.clientHeight < el.scrollHeight - 1,
        }
      : { top: false, bottom: false };
    setScrollFade((prev) => (prev.top === next.top && prev.bottom === next.bottom ? prev : next));
  }, [projectScrollEl]);

  useLayoutEffect(() => {
    updateScrollFade();
  }, [visibleProjectOptions, deviceScope?.status, updateScrollFade]);

  const handleSelectPath = async (
    folderPath: string,
    source: FolderPickerSelectSource,
    option?: FolderPickerOption,
  ): Promise<void> => {
    // The popover stays open while onSelect persists its target. Guard before
    // the first await so a rapid second click cannot be silently rejected by
    // the parent and then close the popover as though that newer choice won.
    if (selectionPendingRef.current) return;
    selectionPendingRef.current = true;
    setSelectionPending(true);
    try {
      await onSelect(folderPath, source, option);
    } finally {
      selectionPendingRef.current = false;
      setSelectionPending(false);
      // Selection callbacks may persist the directory before handing a pending
      // send back to the parent. Close only after that hand-off completes so a
      // controlled popover cannot clear the pending payload first.
      onOpenChange(false);
    }
  };

  const handleRemoveProject = (project: FolderPickerOption) => {
    if (project.remoteDevice) {
      void onRemoveRemoteProject?.(project);
      return;
    }
    void recentWorkdirsStore.remove(project.path);
  };

  const renderProject = (project: FolderPickerOption, index: number) => {
    const canRemove = allowRemove && (!project.remoteDevice || onRemoveRemoteProject !== undefined);
    // 高亮行就是回车会选中的行;键盘与鼠标共用这一个指示,不再各亮一行。
    const isHighlighted = index === highlightIndex;
    return (
      /* 行容器**不可交互**(Codex review P1):选择与删除是**兄弟**控件。
         之前为了避开 <button> 里嵌 <button> 的非法 HTML,把外层改成 div[role="button"] ——
         那只换掉了 HTML 层面的问题:ARIA 同样不允许 role="button" 里再有交互后代,读屏可能把删除
         按钮压平进项目按钮、或当成激活它的一部分,于是「删除」要么读不到、要么按下就选中了项目。
         现在容器只负责布局与 hover 视觉(group),里面两个真正的 <button> 并列 —— 合法 HTML、
         语义清晰,也不再需要 stopPropagation 去拦冒泡。 */
      <div
        key={project.key ?? project.path}
        data-folder-picker-index={index}
        data-highlighted={isHighlighted || undefined}
        onMouseMove={(e) => {
          // 方向键滚动(或弹层刚出现)时,行会滑到静止的指针下,浏览器为此补发的 mousemove
          // 没有位移;只有指针真的动了才算用户在用鼠标,高亮不会被拽到指针所在行。
          if (e.movementX === 0 && e.movementY === 0) return;
          setHighlightIndex(index);
        }}
        className={cn(
          // scroll-my-6 与列表边缘 24px 渐隐等宽:方向键滚入的行不会停在半透明的边上。
          'group flex w-full scroll-my-6 items-center gap-3 rounded-lg px-3 py-2.5',
          'transition-colors',
          isHighlighted && 'bg-[var(--folder-item-hover)]',
        )}
      >
        <button
          type="button"
          disabled={selectionPending}
          onClick={() => handleSelectPath(project.path, 'project', project)}
          className={cn(
            'flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left',
            'outline-none',
          )}
        >
          <span aria-hidden="true" className={cn('shrink-0', project.missing && 'opacity-50')}>
            {staticProjectIcons ? <Folder size={24} className="text-[var(--folder-item-icon)]" /> : <PickerProjectIcon project={project} />}
          </span>
          <div className="flex min-w-0 flex-1 flex-col items-start">
            <span
              className={cn(
                'w-full truncate text-sm font-medium text-[var(--folder-item-name)]',
                project.missing && 'opacity-50',
              )}
            >
              {project.name}
            </span>
            {(project.description || project.missing) && (
              <span
                className={cn(
                  'w-full truncate text-xs text-[var(--folder-item-path)]',
                  project.missing && 'opacity-50',
                )}
              >
                {project.missing && (
                  <span className="text-[var(--error-fg)]">
                    {t('newChat.folderPicker.missingDir')}
                    {project.description ? ' · ' : ''}
                  </span>
                )}
                {project.description}
              </span>
            )}
          </div>
        </button>
        {canRemove && (
          <button
            type="button"
            disabled={selectionPending}
            aria-label={t('newChat.folderPicker.removeFromList')}
            onClick={() => handleRemoveProject(project)}
            className={cn(
              // 圆角走 pill:DESIGN.md §5 只允许 8px(内控件)/ 12px(容器)/ 9999px(pill)三档,
              // 6px 是被明文禁止的中间值。这里选 pill 而非 8px —— §5 把 8px 限定为「小到无法戴
              // pill 的交互件」(多行输入、行高亮、块内小格),24×24 的图标按钮戴上 pill 就是个
              // 正圆,完全成立;而外层行本身已是 8px,内层再用 8px 也不满足「内圆角要比容器小」。
              // 同款 hover 才显形的小图标按钮在 ChatInput / PendingQueuePanel 里都是 rounded-full。
              'flex h-6 w-6 shrink-0 items-center justify-center rounded-full',
              'text-[var(--folder-item-path)] opacity-0 transition-opacity',
              'group-hover:opacity-100 focus-visible:opacity-100',
              'hover:bg-[var(--surface-hover)] hover:text-[var(--folder-item-name)]',
              'outline-none',
            )}
          >
            <X size={14} />
          </button>
        )}
      </div>
    );
  };

  const handleChooseDifferent = async () => {
    if (onCreateProject) {
      onOpenChange(false);
      onCreateProject();
      return;
    }
    // 远程设备语境下绝不能开本机原生目录对话框:选出来的是**控制端**路径,而草稿里的
    // deviceId 仍指向对端 —— 发送时要么被被控端 path guard 拒掉,要么(路径恰好在对端也存在)
    // 在一个毫不相关的远程目录里把会话建起来。改为打开设备域的远程浏览器,并带上当前设备。
    // 判据只看 deviceScope,**不再 && onAddRemoteProject**:后者由上层按 hasAnyRemoteTarget 下发,
    // 而选中的对端一旦离线、且它是唯一远程目标时那个 gate 会变 false —— 于是条件不成立、直接
    // 落到下面的本机对话框,选出控制端路径配上远程 deviceId,又回到「被 path guard 拒 / 在对端
    // 同名无关目录里建会话」。远程语境下宁可什么都不做,也绝不能开本机 picker。
    if (deviceScope) {
      onAddRemoteProject?.(deviceScope.deviceId);
      onOpenChange(false);
      return;
    }
    setBrowseFailed(false);
    const result = await window.electronAPI.showOpenDirectoryDialog().catch(() => {
      setBrowseFailed(true);
      return undefined;
    });
    if (!result) return;
    if (!result.canceled && result.path) {
      await handleSelectPath(result.path, 'browse');
    }
    // If canceled, popover stays open per spec
  };

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent
        ref={setPopoverEl}
        side={side}
        align={align}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding ?? DEFAULT_COLLISION_PADDING}
        className={cn(
          // 整份菜单不超过触发器这一侧的可用高度:否则矮窗口里底部的「新建项目」
          // 「添加远程项目」会被推到窗口外,用户够不着。放不下时只压缩中间区域,底部操作固定。
          'flex max-h-[var(--radix-popover-content-available-height)] w-[320px] flex-col rounded-xl p-2',
          'bg-[var(--folder-picker-bg)]',
          'border border-[var(--folder-picker-border)]',
        )}
        onOpenAutoFocus={(e) => {
          // 项目多到需要搜索时,打开后的下一个动作多半是输入:直接聚焦搜索框。
          const input = projectSearchRef.current;
          if (!input) return;
          e.preventDefault();
          input.focus();
        }}
        onEscapeKeyDown={(e) => {
          // 输入法组合中的 Esc 属于取消候选词,不关闭也不清空。
          if (e.isComposing) {
            e.preventDefault();
            return;
          }
          // 有搜索词时 Esc 先清空搜索,再按一次才关闭。
          if (!projectQuery) return;
          e.preventDefault();
          setProjectQuery('');
          resetHighlight();
        }}
        aria-busy={selectionPending}
      >
        {/* 列表与它上方的内容。高度不够时先由列表让出高度;仍不够才让这一段整体滚动
            (搜索框吸顶),底部操作始终留在可见范围内。 */}
        <div
          data-folder-picker-section="true"
          // -mr-2 pr-2:列表自带的 -mr-2 把滚动条放进菜单右侧留白,这一段也让出同样的位置,
          // 免得列表比这一段宽而出现横向滚动。
          className="-mr-2 flex min-h-0 shrink flex-col overflow-y-auto overflow-x-hidden overscroll-contain pr-2"
        >
          {isProjectPicker && (
            <>
              {allowDialogue && (
                <>
                  <div className="px-3 py-2">
                    <span className="text-xs font-normal text-[var(--folder-label)]">
                      {t('newChat.folderPicker.dialogueOrSelectProject')}
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={selectionPending}
                    onClick={() => handleSelectPath('', 'dialogue')}
                    className={cn(
                      'flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left',
                      'transition-colors outline-none',
                      'hover:bg-[var(--folder-item-hover)]',
                    )}
                  >
                    <MessageCircle size={20} className="shrink-0 text-[var(--folder-item-icon)]" />
                    <span className="relative top-px text-sm font-medium text-[var(--folder-item-name)]">
                      {t('newChat.folderPicker.dialogue')}
                    </span>
                  </button>
                </>
              )}
              <div className="px-3 pb-1 pt-3">
                <span className="text-xs font-normal text-[var(--folder-label)]">
                  {t('newChat.folderPicker.projects')}
                </span>
              </div>
              {showProjectSearch && (
                <div className="sticky top-0 z-10 bg-[var(--folder-picker-bg)] px-1 pb-1">
                  <SearchInput
                    surface="panel"
                    inputRef={projectSearchRef}
                    value={projectQuery}
                    onChange={(value) => {
                      setProjectQuery(value);
                      resetHighlight();
                      if (projectScrollEl) projectScrollEl.scrollTop = 0;
                    }}
                    onKeyDown={(e) => {
                      // 弹层经 portal 渲染,React 事件仍会冒泡到所在的输入区;搜索框的按键只归它自己。
                      e.stopPropagation();
                      // 输入法组字时的回车与方向键属于候选词,不动列表。
                      if (e.nativeEvent.isComposing) return;
                      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                        const last = visibleProjectOptions.length - 1;
                        if (last < 0) return;
                        e.preventDefault();
                        // 首尾停住不循环;尚无高亮时 ↓ 进首项、↑ 进末项。
                        const next =
                          e.key === 'ArrowDown'
                            ? Math.min(highlightIndex + 1, last)
                            : highlightIndex < 0
                              ? last
                              : Math.max(highlightIndex - 1, 0);
                        setHighlightIndex(next);
                        // 焦点留在搜索框,只把高亮行滚进可视区(行已在 DOM,无需等重渲染)。
                        projectScrollEl
                          ?.querySelector<HTMLElement>(`[data-folder-picker-index="${next}"]`)
                          ?.scrollIntoView?.({ block: 'nearest' });
                        return;
                      }
                      if (e.key !== 'Enter') return;
                      const target = visibleProjectOptions[highlightIndex];
                      if (!target) return;
                      e.preventDefault();
                      void handleSelectPath(target.path, 'project', target);
                    }}
                    placeholder={t('newChat.folderPicker.searchProjects')}
                    aria-label={t('newChat.folderPicker.searchProjects')}
                  />
                </div>
              )}
              <div
                ref={setProjectScrollEl}
                data-folder-picker-scroll="true"
                onScroll={updateScrollFade}
                // 无搜索词时高亮只是悬停反馈,指针离开就熄灭;有搜索词时它是回车目标,保留。
                onMouseLeave={() => {
                  if (!activeProjectQuery) setHighlightIndex(-1);
                }}
                className={cn(
                  'pending-queue-scroll -mr-2 overflow-x-hidden overflow-y-auto overscroll-contain pr-2',
                  scrollFade.top && 'folder-picker-fade-top',
                  scrollFade.bottom && 'folder-picker-fade-bottom',
                  PROJECT_LIST_MAX_HEIGHT_CLASS,
                  visibleProjectOptions.length > 1 && LIST_SHRINK_MIN_HEIGHT_CLASS,
                )}
              >
                {deviceScope?.status === 'loading' ? (
                  <div className="flex items-center gap-2 px-3 py-2.5 text-sm text-[var(--folder-item-path)]">
                    <span className="inline-flex shrink-0 animate-spinner motion-reduce:animate-none">
                      <Loader2 size={14} />
                    </span>
                    <span>{t('newChat.addRemoteProject.existingLoading')}</span>
                  </div>
                ) : deviceScope?.status === 'error' ? (
                  <>
                    <ErrorNotice
                      role="alert"
                      className="mx-1"
                      message={t('newChat.folderPicker.remoteProjectsLoadFailed', {
                        device: deviceScope.deviceName,
                      })}
                      actions={
                        deviceScope.retry && (
                          <Button
                            size="sm"
                            compact
                            disabled={selectionPending}
                            onClick={deviceScope.retry}
                          >
                            <RefreshCw size={12} />
                            {t('newChat.folderPicker.retryRemoteProjects')}
                          </Button>
                        )
                      }
                    />
                    {visibleProjectOptions.map(renderProject)}
                  </>
                ) : visibleProjectOptions.length > 0 ? (
                  visibleProjectOptions.map(renderProject)
                ) : activeProjectQuery ? (
                  <div
                    role="status"
                    className="px-3 py-2.5 text-sm text-[var(--folder-item-path)]"
                  >
                    {t('newChat.folderPicker.noMatchingProjects')}
                  </div>
                ) : deviceScope && onAddRemoteProject ? (
                  /* 对端设备上一个项目都没有:空态里直接给「浏览文件夹」,并带着设备身份进弹窗 ——
                     否则用户得自己退出去找入口,而这台机器恰恰是最可能需要新建目录的。 */
                  <div className="flex items-center justify-between gap-3 px-3 py-2.5">
                    <span className="min-w-0 text-xs text-[var(--folder-item-path)]">
                      {t('newChat.addRemoteProject.existingEmpty')}
                    </span>
                    <button
                      type="button"
                      disabled={selectionPending}
                      onClick={() => {
                        onAddRemoteProject(deviceScope.deviceId);
                        onOpenChange(false);
                      }}
                      className="shrink-0 text-xs font-medium text-[var(--folder-item-name)] hover:underline"
                    >
                      {t('newChat.addRemoteProject.tabBrowse')}
                    </button>
                  </div>
                ) : (
                  <div className="px-3 py-2.5 text-sm text-[var(--folder-item-path)]">
                    {t('newChat.folderPicker.noProjects')}
                  </div>
                )}
              </div>
            </>
          )}

          {/* Recent folders — list scrolls past 4.5 rows, label and
              "Choose a different folder" button stay outside the scroll area. */}
          {!isProjectPicker && recentFolders.length > 0 && (
            <>
              <div className="px-3 py-2">
                <span className="text-xs font-normal text-[var(--folder-label)]">
                  {t('newChat.folderPicker.recent')}
                </span>
              </div>
              <div
                data-folder-picker-scroll="true"
                className={cn(
                  'pending-queue-scroll -mr-2 overflow-x-hidden overflow-y-auto overscroll-contain pr-2',
                  PROJECT_LIST_MAX_HEIGHT_CLASS,
                  recentFolders.length > 1 && LIST_SHRINK_MIN_HEIGHT_CLASS,
                )}
              >
                {recentFolders.map((folder) => (
                  <button
                    key={folder.path}
                    type="button"
                    disabled={selectionPending}
                    onClick={() => handleSelectPath(folder.path, 'recent')}
                    className={cn(
                      'flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left',
                      'transition-colors outline-none',
                      'hover:bg-[var(--folder-item-hover)]',
                    )}
                  >
                    <Folder size={20} className="shrink-0 text-[var(--folder-item-icon)]" />
                    <div className="flex min-w-0 flex-1 flex-col items-start">
                      <span className="w-full truncate text-sm font-medium text-[var(--folder-item-name)]">
                        {folder.name}
                      </span>
                      <span className="w-full truncate text-xs text-[var(--folder-item-path)]">
                        {folder.path}
                      </span>
                    </div>
                  </button>
                ))}
              </div>
            </>
          )}
        </div>

        {/* 底部操作:不参与滚动,窗口再矮也留在菜单里可见、可点。 */}
        <div className="shrink-0">
          {(isProjectPicker || recentFolders.length > 0) && (
            <div className="mx-2 my-1 h-px bg-[var(--folder-picker-border)]" />
          )}
          {browseFailed && (
            <ErrorNotice
              role="alert"
              className="mx-1"
              message={t('newChat.folderPicker.browseFailed')}
            />
          )}
          {/* Choose a different folder */}
          <button
            type="button"
            disabled={selectionPending}
            onClick={handleChooseDifferent}
            className={cn(
              'flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left',
              'transition-colors outline-none',
              'hover:bg-[var(--folder-item-hover)]',
            )}
          >
            <FolderPlus size={20} className="shrink-0 text-[var(--folder-item-icon)]" />
            {/* CJK label 视觉重心比 icon 偏高,nudge 1px 居中。与 chip 上 "对话" 同样处理。 */}
            <span className="relative top-px text-sm font-medium text-[var(--folder-item-name)]">
              {browseLabel ?? (onCreateProject
                ? t('projectSettings.createTitle')
                : isProjectPicker
                  ? t('newChat.folderPicker.browseProjectFolder')
                  : t('newChat.folderPicker.browseFolder'))}
            </span>
          </button>

          {/* Phase D: 添加远程项目入口。仅 isProjectPicker 且上层传了
              onAddRemoteProject (即至少一台 host 勾了 autoConnect) 时显示,
              位置紧贴「选择其他项目文件夹」下方 — 跟用户要求一致。

              **已选定远程设备时不出现**(2026-07-30 用户裁决)。三条理由:
                · 职责已被上面那项承担 —— deviceScope 存在时「选择其他项目文件夹」点下去就是浏览
                  这台设备的文件夹(见 handleBrowse),两个入口并列只是让人以为它们是两件事;
                · 它**不带 deviceId**,弹窗会让用户从头重选目标 —— 于是可以从设备 A 的语境里点一个
                  叫「添加远程项目」的入口、选到设备 B,等于绕过设备 pill 改掉了设备这一级维度。
                  #807 方案 B 的前提就是「设备是一级维度、由设备 pill 独占」,这条路径与之冲突;
                · SSH 与 device-link 本就互斥(remoteHostId / deviceLinkDeviceId 二者只能有一个),
                  所以「在对端设备的语境里添加 SSH 项目」本身是语境错位;要用 SSH 先把设备切回本机,
                  与设备 pill 的语义一致。
              对端一个项目都没有时的空态入口不受影响 —— 那条走 tabBrowse 且**带**设备身份。 */}
          {isProjectPicker && onAddRemoteProject && !deviceScope && (
            <button
              type="button"
              disabled={selectionPending}
              onClick={() => {
                onAddRemoteProject();
                onOpenChange(false);
              }}
              className={cn(
                'flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left',
                'transition-colors outline-none',
                'hover:bg-[var(--folder-item-hover)]',
              )}
            >
              <Globe size={20} className="shrink-0 text-[var(--folder-item-icon)]" />
              <span className="relative top-px text-sm font-medium text-[var(--folder-item-name)]">
                {t('newChat.projectPicker.addRemoteProject')}
              </span>
            </button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
