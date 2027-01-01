import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  ChevronDown,
  Folder,
  Globe,
  MessageSquare,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { isSharedTaskPeer } from '@cindy/device-link';
import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
import { isSearchableSession, isTaskListSession } from '@cindy/maker-shared/session-identity';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import type { ConversationSearchPluginSource } from '@cindy/maker-shared/conversation-search';

import {
  IMPORT_SOURCE_NAMES,
  ImportSourceMark,
  importSourceDisplayName,
} from '@/components/icons/ImportSourceMark';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { requestFollowLatest } from '@/components/chat/autoFollowIntent';
import { useRemoteProjectKeyScope } from '@/features/device-link/remoteProjectAliases';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { TeammateSearchResults, useTeammateSearchMatches } from '@/features/bots/TeammateSearchResults';
import { TaskTagDots } from '@/features/task-tags/TaskTags';
import type { Session } from '@/lib/ccAgent.types';
import { conversationSearchResultKey } from '@/lib/conversationSearchFanout';
import { standardSessionRoute } from '@/lib/orcaSessionIdentity';
import { resetSessionScrollToLatest, sessionScrollKey } from '@/lib/sessionScrollStore';
import { sessionsStore } from '@/lib/sessionsStore';
import {
  isSidebarNewWindowActivation,
  openTargetInNewWindow,
  preventMiddleClickAutoscroll,
} from '@/lib/sidebarNewWindowActivation';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { prefetchDirtyWorktreeForRemoval } from '@/lib/worktreeRemovalWarning';
import type {
  ConversationSearchAgentFilter,
  ConversationSearchLastActivityFilter,
  ConversationSearchResultItem,
  ConversationSearchSessionSummary,
  ConversationSearchSortBy,
  ConversationSearchStatusFilter,
} from '../../../../shared/conversationSearch';
import { conversationSearchTitle } from '../../../../shared/conversationSearch';
import type { ProjectKeyComparisonScope } from '../../../../shared/projectKeys';
import { SessionRenameInput } from '../SessionRenameInput';
import { formatSidebarTime, formatSidebarTimeAbsolute } from '../lib/formatSidebarTime';
import { highlightSegments } from '../lib/highlightSegments';
import {
  projectIdentityKeyForSession,
  projectKeyComparisonKey,
  type ProjectNode as ProjectNodeData,
} from '../lib/projectGrouping';
import {
  getRemoteProjectMachineIdentity,
  projectDisplayLabelWithMachine,
} from '../lib/remoteProjectIdentity';
import { isRemoteSessionWriteBlocked } from '../lib/remoteSessionWriteGuard';
import { getSessionDisplayTitle, toStoredSessionTitle } from '../lib/sessionDisplayTitle';
import { buildProjectKeyComparisonSet } from '../lib/sidebarProjectVisibility';
import {
  finishSessionDrag,
  isSplitGroupDragSource,
  startSessionDrag,
} from '../splitGroupDnd';
import {
  MAX_VISIBLE_HITS_PER_RESULT,
  nextProjectSelection,
  OTHER_DIALOG_SELECTOR,
  PinnedSearchChip,
  renderKeywordHighlights,
  SEARCH_INLINE_MARK_CLASS,
  SEARCH_MARK_CLASS,
  SearchFilterMenu,
  searchSourceLabel,
  type SearchResultTaskMenuActions,
  type useConversationSearch,
} from './ConversationSearchBox';
import type { ProjectSelection } from './conversationSearchDraft';
import { keywordRanges } from './keywordRanges';
import { MENU_ITEM_CLASS, MENU_ROW_CLASS } from './menuStyles';
import { PluginSessionIcon } from './PluginSessionIcon';
import {
  canOpenSearchResultTaskMenu,
  useHydratedSearchSession,
  type SearchResultSelectOptions,
} from './searchResultTaskMenuModel';
import { parseSnippetMarkup } from './snippetMarkup';

const MAX_BROWSE_SESSIONS = 80;
const RELATIVE_TIME_REFRESH_MS = 60_000;
const MAX_PATH_MARKS = 8;
const HOVER_PREVIEW_OPEN_DELAY_MS = 160;
const HOVER_PREVIEW_SWITCH_DELAY_MS = 180;
const HOVER_PREVIEW_CLOSE_DELAY_MS = 220;
const HOVER_PREVIEW_PREFERRED_WIDTH = 360;
const HOVER_PREVIEW_MIN_SIDE_WIDTH = 300;
const HOVER_PREVIEW_SIDE_GAP = 10;
const HOVER_PREVIEW_VERTICAL_GAP = 4;
const HOVER_PREVIEW_VIEWPORT_PADDING = 12;
const DIALOG_OUTSIDE_KEEPALIVE_SELECTOR =
  '[data-conversation-search-surface],[data-radix-popper-content-wrapper],[role="dialog"]:not([data-conversation-search-dialog]),[role="alertdialog"],.modal-scrim:not([data-conversation-search-scrim])';
export const SEARCH_HOVER_PREVIEW_MAX_CHARS = 60;

export interface HoverPreviewPlacement {
  side: 'right' | 'left' | 'bottom' | 'top';
  align: 'start' | 'end';
  sideOffset: number;
  maxWidthPx: number;
}

export function resolveHoverPreviewPlacement(
  anchorRect: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>,
  viewportWidth: number,
  viewportHeight: number,
): HoverPreviewPlacement {
  const rightAvailable = Math.floor(
    viewportWidth - anchorRect.right - HOVER_PREVIEW_SIDE_GAP - HOVER_PREVIEW_VIEWPORT_PADDING,
  );
  if (rightAvailable >= HOVER_PREVIEW_MIN_SIDE_WIDTH) {
    return {
      side: 'right',
      align: 'start',
      sideOffset: 0,
      maxWidthPx: Math.min(HOVER_PREVIEW_PREFERRED_WIDTH, rightAvailable),
    };
  }
  const leftAvailable = Math.floor(
    anchorRect.left - HOVER_PREVIEW_SIDE_GAP - HOVER_PREVIEW_VIEWPORT_PADDING,
  );
  if (leftAvailable >= HOVER_PREVIEW_MIN_SIDE_WIDTH) {
    return {
      side: 'left',
      align: 'start',
      sideOffset: 0,
      maxWidthPx: Math.min(HOVER_PREVIEW_PREFERRED_WIDTH, leftAvailable),
    };
  }
  const belowAvailable = Math.floor(
    viewportHeight - anchorRect.bottom - HOVER_PREVIEW_VERTICAL_GAP - HOVER_PREVIEW_VIEWPORT_PADDING,
  );
  const aboveAvailable = Math.floor(
    anchorRect.top - HOVER_PREVIEW_VERTICAL_GAP - HOVER_PREVIEW_VIEWPORT_PADDING,
  );
  const side = belowAvailable >= aboveAvailable || belowAvailable >= 220 ? 'bottom' : 'top';
  const maxWidthPx = Math.max(
    220,
    Math.min(
      HOVER_PREVIEW_PREFERRED_WIDTH,
      Math.floor(viewportWidth - HOVER_PREVIEW_VIEWPORT_PADDING * 2),
    ),
  );
  return {
    side,
    align: 'end',
    sideOffset: 0,
    maxWidthPx,
  };
}

const LEGACY_IMPORT_SESSION_ID_RE = /^imp-([a-z0-9]+)-/;

export interface TruncatedSnippetSegment {
  text: string;
  marked: boolean;
}

export interface TruncatedSearchSnippet {
  segments: TruncatedSnippetSegment[];
  prefixEllipsis: boolean;
  suffixEllipsis: boolean;
}

export function resolveSessionImportSource(
  session: Pick<Session, 'id' | 'importSource' | 'deviceLinkDeviceId'>,
): string | null {
  const direct = session.importSource?.trim();
  if (direct && direct !== 'shared') return direct;
  if (!session.deviceLinkDeviceId) return null;
  const matched = LEGACY_IMPORT_SESSION_ID_RE.exec(session.id)?.[1];
  if (matched && Object.prototype.hasOwnProperty.call(IMPORT_SOURCE_NAMES, matched)) {
    return matched;
  }
  return null;
}

function splitTextByKeywordHighlights(text: string, query: string): TruncatedSnippetSegment[] {
  if (!text) return [];
  const ranges = keywordRanges(text, query);
  if (ranges.length === 0) return [{ text, marked: false }];
  const out: TruncatedSnippetSegment[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start > cursor) out.push({ text: text.slice(cursor, range.start), marked: false });
    out.push({ text: text.slice(range.start, range.end), marked: true });
    cursor = range.end;
  }
  if (cursor < text.length) out.push({ text: text.slice(cursor), marked: false });
  return out;
}

function trimEdgeSpaces(chars: Array<{ char: string; marked: boolean }>): Array<{ char: string; marked: boolean }> {
  let start = 0;
  let end = chars.length;
  while (start < end && chars[start]!.char === ' ') start += 1;
  while (end > start && chars[end - 1]!.char === ' ') end -= 1;
  return start === 0 && end === chars.length ? chars : chars.slice(start, end);
}

export function truncateHighlightedSearchSnippet(
  snippet: string | null | undefined,
  preview: string | null | undefined,
  query: string,
  maxChars = SEARCH_HOVER_PREVIEW_MAX_CHARS,
): TruncatedSearchSnippet {
  const parsed = parseSnippetMarkup(snippet);
  const rawSegments: TruncatedSnippetSegment[] = parsed
    ? parsed.flatMap((part) =>
        part.marked
          ? [{ text: part.text, marked: true }]
          : splitTextByKeywordHighlights(part.text, query),
      )
    : splitTextByKeywordHighlights(preview ?? '', query);

  const normalizedChars: Array<{ char: string; marked: boolean }> = [];
  for (const seg of rawSegments) {
    for (const ch of seg.text) {
      const nextChar = /\s/u.test(ch) ? ' ' : ch;
      if (nextChar === ' ') {
        if (normalizedChars.length === 0 || normalizedChars[normalizedChars.length - 1]!.char === ' ') {
          continue;
        }
      }
      normalizedChars.push({ char: nextChar, marked: seg.marked });
    }
  }
  let chars = trimEdgeSpaces(normalizedChars);

  let hadLeadingEllipsis = false;
  let hadTrailingEllipsis = false;
  if (chars.length >= 3 && chars[0]!.char === '.' && chars[1]!.char === '.' && chars[2]!.char === '.') {
    hadLeadingEllipsis = true;
    chars = trimEdgeSpaces(chars.slice(3));
  } else if (chars.length >= 1 && chars[0]!.char === '…') {
    hadLeadingEllipsis = true;
    chars = trimEdgeSpaces(chars.slice(1));
  }
  if (
    chars.length >= 3 &&
    chars[chars.length - 1]!.char === '.' &&
    chars[chars.length - 2]!.char === '.' &&
    chars[chars.length - 3]!.char === '.'
  ) {
    hadTrailingEllipsis = true;
    chars = trimEdgeSpaces(chars.slice(0, chars.length - 3));
  } else if (chars.length >= 1 && chars[chars.length - 1]!.char === '…') {
    hadTrailingEllipsis = true;
    chars = trimEdgeSpaces(chars.slice(0, chars.length - 1));
  }

  let sliced = chars;
  let prefixEllipsis = hadLeadingEllipsis;
  let suffixEllipsis = hadTrailingEllipsis;

  if (chars.length > maxChars) {
    const firstMarked = chars.findIndex((entry) => entry.marked);
    let firstMarkedEnd = firstMarked;
    if (firstMarked >= 0) {
      while (firstMarkedEnd < chars.length && chars[firstMarkedEnd]!.marked) {
        firstMarkedEnd += 1;
      }
    }
    let start = 0;
    let end = maxChars;
    if (firstMarked >= 0 && firstMarkedEnd > maxChars) {
      const matchLen = Math.min(maxChars, firstMarkedEnd - firstMarked);
      const lead = Math.min(firstMarked, Math.max(0, Math.floor((maxChars - matchLen) / 3)));
      start = Math.max(0, firstMarked - lead);
      end = Math.min(chars.length, start + maxChars);
      start = Math.max(0, end - maxChars);
    }
    sliced = trimEdgeSpaces(chars.slice(start, end));
    prefixEllipsis = hadLeadingEllipsis || start > 0;
    suffixEllipsis = hadTrailingEllipsis || end < chars.length;
  }

  const segments: TruncatedSnippetSegment[] = [];
  for (const entry of sliced) {
    const prev = segments[segments.length - 1];
    if (prev && prev.marked === entry.marked) {
      prev.text += entry.char;
    } else {
      segments.push({ text: entry.char, marked: entry.marked });
    }
  }
  return { segments, prefixEllipsis, suffixEllipsis };
}

function renderTruncatedHitContent(
  hit: NonNullable<ConversationSearchResultItem['contentHit']>,
  query: string,
): React.ReactNode {
  const { segments, prefixEllipsis, suffixEllipsis } = truncateHighlightedSearchSnippet(
    hit.snippet,
    hit.preview,
    query,
  );
  return (
    <>
      {prefixEllipsis ? '...' : null}
      {segments.map((segment, index) =>
        segment.marked ? (
          <mark key={`${index}-${segment.text}`} className={SEARCH_MARK_CLASS}>
            {segment.text}
          </mark>
        ) : (
          <Fragment key={`${index}-${segment.text}`}>{segment.text}</Fragment>
        ),
      )}
      {suffixEllipsis ? '...' : null}
    </>
  );
}

const LAST_ACTIVITY_DAYS: Record<Exclude<ConversationSearchLastActivityFilter, 'all'>, number> = {
  '1d': 1,
  '3d': 3,
  '7d': 7,
  '30d': 30,
};

export interface ResolvedProjectDirectory {
  label: string;
  fullPath: string;
}

type ProjectDirectorySource = Pick<
  ConversationSearchSessionSummary,
  'workingDir' | 'projectDir' | 'taskProjectDir' | 'workspaceKind' | 'deviceLinkDeviceId' | 'deviceLinkDeviceName'
> & {
  remoteHostId?: string | null;
  companion?: { taskProjectDir?: string | null } | null;
};

export function buildProjectLabelLookup(
  allKnownProjects: readonly ProjectNodeData[],
  projectKeyScope: ProjectKeyComparisonScope,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const project of allKnownProjects) {
    const key = projectKeyComparisonKey(project.projectKey, projectKeyScope);
    if (key && !map.has(key)) map.set(key, project.displayName);
  }
  return map;
}

function directoryLeafName(dirPath: string): string {
  const normalized = dirPath.replace(/[\\/]+$/, '');
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? normalized;
}

export function resolveSessionProjectDisplay(
  session: ProjectDirectorySource,
  projectLabelByKey: ReadonlyMap<string, string>,
  projectKeyScope: ProjectKeyComparisonScope,
): ResolvedProjectDirectory | null {
  const rawDir = session.workspaceKind === 'dialogue'
    ? (session.taskProjectDir ?? session.companion?.taskProjectDir ?? null)
    : (session.projectDir ?? session.taskProjectDir ?? session.companion?.taskProjectDir ?? session.workingDir ?? null);
  const trimmed = rawDir?.trim();
  if (!trimmed) return null;

  const identityKey = projectIdentityKeyForSession({
    workingDir: session.workingDir ?? trimmed,
    projectDir: session.projectDir ?? session.taskProjectDir ?? null,
    companion: session.companion?.taskProjectDir
      ? { taskProjectDir: session.companion.taskProjectDir } as Session['companion']
      : undefined,
    remoteHostId: session.remoteHostId ?? null,
    deviceLinkDeviceId: session.deviceLinkDeviceId ?? undefined,
  });
  const comparisonKey = projectKeyComparisonKey(identityKey, projectKeyScope);
  const label = (comparisonKey ? projectLabelByKey.get(comparisonKey) : undefined)
    ?? directoryLeafName(trimmed);
  if (!label) return null;
  return { label, fullPath: trimmed };
}

function sessionIdentityKey(session: Pick<Session, 'id' | 'deviceLinkDeviceId'>): string {
  return `${session.deviceLinkDeviceId ?? ''}:${session.id}`;
}

function sessionActivityIso(session: Session): string {
  return getSessionListActivityAt(session) ?? session.updatedAt ?? session.createdAt;
}

function matchesPluginSourceFilter(
  session: Session,
  pluginSource: ConversationSearchPluginSource | undefined,
): boolean {
  if (!pluginSource) return true;
  const instanceId = session.pluginSession?.instanceId;
  if (pluginSource === 'ordinary') return !instanceId;
  if (pluginSource === 'plugins') return Boolean(instanceId);
  return Boolean(instanceId && pluginSource.includes(instanceId));
}

export interface BrowseSessionFilterParams {
  sessions: readonly Session[];
  pinnedSessions: readonly Session[];
  statusFilter: ConversationSearchStatusFilter;
  agentFilter: ConversationSearchAgentFilter;
  lastActivityFilter: ConversationSearchLastActivityFilter;
  projectSelection: ProjectSelection;
  lockedProjectKey: string | null;
  lockedProjectSessionIds: readonly string[];
  lockedSessionGroupName: string | null;
  lockedSessionGroupSessionIds: readonly string[];
  pluginSource?: ConversationSearchPluginSource;
  sortBy: ConversationSearchSortBy;
  projectKeyScope: ProjectKeyComparisonScope;
  nowMs?: number;
  limit?: number;
}

export function filterAndSortBrowseSessions({
  sessions,
  pinnedSessions,
  statusFilter,
  agentFilter,
  lastActivityFilter,
  projectSelection,
  lockedProjectKey,
  lockedProjectSessionIds,
  lockedSessionGroupName,
  lockedSessionGroupSessionIds,
  pluginSource,
  sortBy,
  projectKeyScope,
  nowMs = Date.now(),
  limit = MAX_BROWSE_SESSIONS,
}: BrowseSessionFilterParams): Session[] {
  const pinnedKeys = projectSelection === 'pinned'
    ? new Set(pinnedSessions.map((session) => sessionIdentityKey(session)))
    : null;
  const selectedProjectKeys = Array.isArray(projectSelection)
    ? buildProjectKeyComparisonSet(projectSelection, projectKeyScope)
    : null;
  const lockedProjectIds = lockedProjectKey && lockedProjectSessionIds.length > 0
    ? new Set(lockedProjectSessionIds)
    : null;
  const lockedGroupIds = lockedSessionGroupName !== null
    ? new Set(lockedSessionGroupSessionIds)
    : null;
  const cutoffMs = lastActivityFilter === 'all'
    ? null
    : nowMs - LAST_ACTIVITY_DAYS[lastActivityFilter] * 86_400_000;

  const deduped: Session[] = [];
  const seen = new Set<string>();
  for (const session of sessions) {
    const key = sessionIdentityKey(session);
    if (seen.has(key)) continue;
    seen.add(key);

    if (!isSearchableSession(session, statusFilter)) continue;
    if (session.status === 'deleted') continue;
    if (statusFilter !== 'all' && session.status !== statusFilter) continue;
    if (agentFilter !== 'all' && session.agentKind !== agentFilter) continue;
    if (!matchesPluginSourceFilter(session, pluginSource)) continue;

    if (lockedGroupIds !== null) {
      if (!lockedGroupIds.has(session.id)) continue;
    } else if (pinnedKeys !== null) {
      if (!pinnedKeys.has(key) && !session.pinnedAt) continue;
    } else if (selectedProjectKeys !== null) {
      const comparisonKey = projectKeyComparisonKey(
        projectIdentityKeyForSession(session),
        projectKeyScope,
      );
      const matchesProject = comparisonKey != null && selectedProjectKeys.has(comparisonKey);
      const matchesLockedId = lockedProjectIds?.has(session.id) ?? false;
      if (!matchesProject && !matchesLockedId) continue;
    }

    if (cutoffMs !== null) {
      const activityMs = Date.parse(sessionActivityIso(session) ?? '') || 0;
      if (activityMs < cutoffMs) continue;
    }

    deduped.push(session);
  }

  deduped.sort((a, b) => {
    const aMs = Date.parse(sessionActivityIso(a) ?? '') || 0;
    const bMs = Date.parse(sessionActivityIso(b) ?? '') || 0;
    if (aMs !== bMs) return sortBy === 'activityAsc' ? aMs - bMs : bMs - aMs;
    return a.id.localeCompare(b.id);
  });

  return deduped.slice(0, limit);
}

export interface ConversationSearchDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  search: ReturnType<typeof useConversationSearch>;
  allKnownProjects: ProjectNodeData[];
  recentSessions: readonly Session[];
  pinnedSessions: readonly Session[];
  activeSessionId?: string | null;
  taskMenu?: SearchResultTaskMenuActions | null;
}

export function ConversationSearchDialog({
  open,
  ...props
}: ConversationSearchDialogProps) {
  if (!open) return null;
  return <ConversationSearchDialogContent {...props} />;
}

function ConversationSearchDialogContent({
  onOpenChange,
  search,
  allKnownProjects,
  recentSessions,
  pinnedSessions,
  activeSessionId = null,
  taskMenu,
}: Omit<ConversationSearchDialogProps, 'open'>) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const projectKeyScope = useRemoteProjectKeyScope(window.electronAPI.platform);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [dialogContentEl, setDialogContentEl] = useState<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const restoreFocusRef = useRef(true);
  const [activeIndex, setActiveIndex] = useState(0);
  const [draggingResult, setDraggingResult] = useState(false);
  const [hoveredPreviewKey, setHoveredPreviewKey] = useState<string | null>(null);
  const hoveredPreviewKeyRef = useRef<string | null>(null);
  hoveredPreviewKeyRef.current = hoveredPreviewKey;
  const hoverOpenTimerRef = useRef<number | null>(null);
  const hoverCloseTimerRef = useRef<number | null>(null);
  const dragFrameRef = useRef<number | null>(null);
  const [now, setNow] = useState(() => new Date());

  const clearHoverTimers = useCallback(() => {
    if (hoverOpenTimerRef.current !== null) {
      window.clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  const dismissHoverPreview = useCallback(() => {
    clearHoverTimers();
    setHoveredPreviewKey(null);
  }, [clearHoverTimers]);

  const handleRowPreviewEnter = useCallback((key: string) => {
    if (hoverOpenTimerRef.current !== null) {
      window.clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
    if (hoveredPreviewKeyRef.current === key) {
      if (hoverCloseTimerRef.current !== null) {
        window.clearTimeout(hoverCloseTimerRef.current);
        hoverCloseTimerRef.current = null;
      }
      return;
    }
    const delay =
      hoveredPreviewKeyRef.current !== null
        ? HOVER_PREVIEW_SWITCH_DELAY_MS
        : HOVER_PREVIEW_OPEN_DELAY_MS;
    hoverOpenTimerRef.current = window.setTimeout(() => {
      hoverOpenTimerRef.current = null;
      if (hoverCloseTimerRef.current !== null) {
        window.clearTimeout(hoverCloseTimerRef.current);
        hoverCloseTimerRef.current = null;
      }
      setHoveredPreviewKey(key);
    }, delay);
  }, []);

  const handleRowPreviewLeave = useCallback((key: string) => {
    if (hoverOpenTimerRef.current !== null) {
      window.clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
    if (hoveredPreviewKeyRef.current !== key) return;
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
    }
    hoverCloseTimerRef.current = window.setTimeout(() => {
      hoverCloseTimerRef.current = null;
      setHoveredPreviewKey((prev) => (prev === key ? null : prev));
    }, HOVER_PREVIEW_CLOSE_DELAY_MS);
  }, []);

  const handlePreviewCardEnter = useCallback((key: string) => {
    if (hoverOpenTimerRef.current !== null) {
      window.clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
    setHoveredPreviewKey(key);
  }, []);

  const handlePreviewCardLeave = useCallback((key: string) => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
    }
    hoverCloseTimerRef.current = window.setTimeout(() => {
      hoverCloseTimerRef.current = null;
      setHoveredPreviewKey((prev) => (prev === key ? null : prev));
    }, HOVER_PREVIEW_CLOSE_DELAY_MS);
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), RELATIVE_TIME_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(
    () => () => {
      clearHoverTimers();
      if (dragFrameRef.current !== null) cancelAnimationFrame(dragFrameRef.current);
    },
    [clearHoverTimers],
  );

  const projectLabelByKey = useMemo(
    () => buildProjectLabelLookup(allKnownProjects, projectKeyScope),
    [allKnownProjects, projectKeyScope],
  );

  const teammateMatches = useTeammateSearchMatches(
    search.pinnedOnly ? '' : search.trimmed,
    search.lockedSessionGroupName,
  );

  const [mutationState, setMutationState] = useState<{
    localPatches: ReadonlyMap<string, Partial<Session>>;
    remotePatches: ReadonlyMap<string, Partial<Session>>;
    localDeletedIds: ReadonlySet<string>;
    remoteDeletedKeys: ReadonlySet<string>;
  }>(() => ({
    localPatches: new Map(),
    remotePatches: new Map(),
    localDeletedIds: new Set(),
    remoteDeletedKeys: new Set(),
  }));

  useEffect(() => {
    const localIds = new Set(
      search.results.filter((item) => !item.session.deviceLinkDeviceId).map((item) => item.session.id),
    );
    const remoteKeys = new Set(
      search.results
        .filter((item) => Boolean(item.session.deviceLinkDeviceId))
        .map((item) => `${item.session.deviceLinkDeviceId}:${item.session.id}`),
    );
    setMutationState((prev) =>
      prev.localPatches.size === 0 && prev.remotePatches.size === 0
        ? prev
        : { ...prev, localPatches: new Map(), remotePatches: new Map() },
    );
    const unsubLocal = sessionsStore.subscribePatches?.((sessionId, patch) => {
      setMutationState((prev) => {
        const inResults = localIds.has(sessionId);
        if (!inResults) {
          if (!prev.localDeletedIds.has(sessionId)) return prev;
          if (patch.status === undefined || patch.status === 'deleted') return prev;
          const nextDeleted = new Set(prev.localDeletedIds);
          nextDeleted.delete(sessionId);
          return { ...prev, localDeletedIds: nextDeleted };
        }
        const nextPatches = new Map(prev.localPatches);
        const existing = nextPatches.get(sessionId);
        nextPatches.set(sessionId, existing ? { ...existing, ...patch } : patch);
        const nextDeleted = new Set(prev.localDeletedIds);
        if (patch.status === 'deleted') nextDeleted.add(sessionId);
        else if (patch.status !== undefined) nextDeleted.delete(sessionId);
        return {
          ...prev,
          localPatches: nextPatches,
          localDeletedIds: nextDeleted,
        };
      });
    });
    const unsubRemotePatch = remoteProjectsStore.subscribePatches?.((deviceId, sessionId, patch) => {
      const key = `${deviceId}:${sessionId}`;
      setMutationState((prev) => {
        const inResults = remoteKeys.has(key);
        if (!inResults) {
          if (!prev.remoteDeletedKeys.has(key)) return prev;
          if (patch.status === undefined || patch.status === 'deleted') return prev;
          const nextDeletedKeys = new Set(prev.remoteDeletedKeys);
          nextDeletedKeys.delete(key);
          return { ...prev, remoteDeletedKeys: nextDeletedKeys };
        }
        const nextPatches = new Map(prev.remotePatches);
        const existing = nextPatches.get(key);
        nextPatches.set(key, existing ? { ...existing, ...patch } : patch);
        const nextDeletedKeys = new Set(prev.remoteDeletedKeys);
        if (patch.status === 'deleted') nextDeletedKeys.add(key);
        else if (patch.status !== undefined) nextDeletedKeys.delete(key);
        return {
          ...prev,
          remotePatches: nextPatches,
          remoteDeletedKeys: nextDeletedKeys,
        };
      });
    });
    return () => {
      unsubLocal?.();
      unsubRemotePatch?.();
    };
  }, [search.results]);

  const patchForItem = (item: ConversationSearchResultItem): Partial<Session> | undefined =>
    item.session.deviceLinkDeviceId
      ? mutationState.remotePatches.get(`${item.session.deviceLinkDeviceId}:${item.session.id}`)
      : mutationState.localPatches.get(item.session.id);

  const visibleResults = useMemo(() => {
    if (search.results.length === 0) return search.results;
    return search.results.filter((item) => {
      const isRemote = Boolean(item.session.deviceLinkDeviceId);
      if (
        isRemote
          ? mutationState.remoteDeletedKeys.has(`${item.session.deviceLinkDeviceId}:${item.session.id}`)
          : mutationState.localDeletedIds.has(item.session.id)
      ) {
        return false;
      }
      const live = taskMenu?.resolveSession(item.session) ?? null;
      const patch = isRemote
        ? mutationState.remotePatches.get(`${item.session.deviceLinkDeviceId}:${item.session.id}`)
        : mutationState.localPatches.get(item.session.id);
      const identity = { ...(live ?? item.session), ...patch };
      const effectiveStatus = isRemote && !isTaskListSession(identity)
        ? patch?.status ?? item.session.status
        : live?.status ?? patch?.status ?? item.session.status;
      if (!isSearchableSession({ ...identity, status: effectiveStatus }, search.statusFilter)) return false;
      if (effectiveStatus === 'deleted') return false;
      if (search.statusFilter !== 'all' && effectiveStatus !== search.statusFilter) return false;
      return true;
    });
  }, [
    mutationState.localDeletedIds,
    mutationState.localPatches,
    mutationState.remoteDeletedKeys,
    mutationState.remotePatches,
    search.results,
    search.statusFilter,
    taskMenu,
  ]);

  const browseSessions = useMemo(
    () =>
      search.trimmed
        ? []
        : filterAndSortBrowseSessions({
            sessions: recentSessions,
            pinnedSessions,
            statusFilter: search.statusFilter,
            agentFilter: search.agentFilter,
            lastActivityFilter: search.lastActivityFilter,
            projectSelection: search.projectSelection,
            lockedProjectKey: search.lockedProjectKey,
            lockedProjectSessionIds: search.lockedProjectSessionIds,
            lockedSessionGroupName: search.lockedSessionGroupName,
            lockedSessionGroupSessionIds: search.lockedSessionGroupSessionIds,
            pluginSource: search.pluginSource,
            sortBy: search.sortBy,
            projectKeyScope,
            nowMs: now.getTime(),
          }),
    [
      now,
      pinnedSessions,
      projectKeyScope,
      recentSessions,
      search.agentFilter,
      search.lastActivityFilter,
      search.lockedProjectKey,
      search.lockedProjectSessionIds,
      search.lockedSessionGroupName,
      search.lockedSessionGroupSessionIds,
      search.pluginSource,
      search.projectSelection,
      search.sortBy,
      search.statusFilter,
      search.trimmed,
    ],
  );

  const isSearchingMode = Boolean(search.trimmed);
  const selectableCount = isSearchingMode
    ? visibleResults.length
    : browseSessions.length;

  useEffect(() => {
    setActiveIndex(0);
    dismissHoverPreview();
  }, [
    dismissHoverPreview,
    search.trimmed,
    search.statusFilter,
    search.agentFilter,
    search.lastActivityFilter,
    search.sortBy,
    search.projectSelection,
    search.lockedProjectKey,
    search.lockedSessionGroupName,
  ]);

  useEffect(() => {
    if (activeIndex >= selectableCount && selectableCount > 0) {
      setActiveIndex(selectableCount - 1);
    }
  }, [activeIndex, selectableCount]);

  useEffect(() => {
    const container = listRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>(`[data-search-dialog-index="${activeIndex}"]`);
    activeEl?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex]);

  const closeDialog = useCallback(
    (restoreFocus = true) => {
      dismissHoverPreview();
      restoreFocusRef.current = restoreFocus;
      onOpenChange(false);
    },
    [dismissHoverPreview, onOpenChange],
  );

  const handleSelectBrowseSession = useCallback(
    async (session: Session, options?: SearchResultSelectOptions) => {
      const remoteDeviceId = session.deviceLinkDeviceId;
      if (remoteDeviceId) {
        remoteProjectsStore.pinSessionOrigin(remoteDeviceId, session.id);
      }
      closeDialog(false);
      if (options?.openInNewWindow) {
        try {
          await openTargetInNewWindow(session.id, remoteDeviceId, null);
        } catch {
        }
        return;
      }
      const baseRoute = standardSessionRoute(session.id, remoteDeviceId);
      resetSessionScrollToLatest(sessionScrollKey(session.id, remoteDeviceId));
      requestFollowLatest(session.id);
      navigate(baseRoute);
    },
    [closeDialog, navigate],
  );

  const handleSelectSearchResult = useCallback(
    async (
      item: ConversationSearchResultItem,
      hitOverride?: ConversationSearchResultItem['contentHit'],
      options?: SearchResultSelectOptions,
    ) => {
      restoreFocusRef.current = false;
      await search.handleSelect(item, hitOverride, options);
    },
    [search],
  );

  const handleDragSessionStart = useCallback(() => {
    dismissHoverPreview();
    if (dragFrameRef.current !== null) cancelAnimationFrame(dragFrameRef.current);
    dragFrameRef.current = requestAnimationFrame(() => {
      dragFrameRef.current = null;
      setDraggingResult(true);
    });
  }, [dismissHoverPreview]);

  const handleDragSessionEnd = useCallback(
    (droppedInWindow: boolean) => {
      if (dragFrameRef.current !== null) {
        cancelAnimationFrame(dragFrameRef.current);
        dragFrameRef.current = null;
      }
      setDraggingResult(false);
      if (droppedInWindow) {
        closeDialog(false);
      }
    },
    [closeDialog],
  );

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (selectableCount > 0) {
        setActiveIndex((prev) => (prev + 1) % selectableCount);
      }
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (selectableCount > 0) {
        setActiveIndex((prev) => (prev - 1 + selectableCount) % selectableCount);
      }
      return;
    }
    if (event.key === 'Enter') {
      if (selectableCount === 0) return;
      event.preventDefault();
      const openInNewWindow = event.metaKey || event.ctrlKey;
      if (isSearchingMode) {
        const item = visibleResults[activeIndex];
        if (item) void handleSelectSearchResult(item, undefined, { openInNewWindow });
      } else {
        const session = browseSessions[activeIndex];
        if (session) void handleSelectBrowseSession(session, { openInNewWindow });
      }
    }
  };

  const lockedProject = search.lockedProjectKey
    ? allKnownProjects.find((project) => project.projectKey === search.lockedProjectKey) ?? null
    : null;
  const lockedProjectLabel = lockedProject
    ? projectDisplayLabelWithMachine(lockedProject)
    : search.lockedSessionGroupName ?? search.lockedProjectName;
  const hasScopeLock = Boolean(search.lockedProjectKey || search.lockedSessionGroupName);

  return (
    <Dialog.Root
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) closeDialog(true);
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay
          data-conversation-search-scrim=""
          onClick={() => {
            if (!draggingResult && !document.querySelector(OTHER_DIALOG_SELECTOR)) {
              closeDialog(true);
            }
          }}
          className="modal-scrim fixed inset-0 z-modal"
        />
        <Dialog.Content
          ref={setDialogContentEl}
          aria-describedby={undefined}
          data-conversation-search-surface=""
          data-conversation-search-dialog=""
          data-testid="conversation-search-dialog"
          style={WINDOW_NO_DRAG_STYLE}
          onContextMenu={(event) => event.stopPropagation()}
          onPointerDownOutside={(event) => {
            if (draggingResult) {
              event.preventDefault();
              return;
            }
            const target = event.target as Element | null;
            if (
              target?.closest(DIALOG_OUTSIDE_KEEPALIVE_SELECTOR) ||
              document.querySelector(OTHER_DIALOG_SELECTOR)
            ) {
              event.preventDefault();
            }
          }}
          onFocusOutside={(event) => {
            if (draggingResult) {
              event.preventDefault();
              return;
            }
            const target = event.target as Element | null;
            if (
              target?.closest(DIALOG_OUTSIDE_KEEPALIVE_SELECTOR) ||
              document.querySelector(OTHER_DIALOG_SELECTOR)
            ) {
              event.preventDefault();
            }
          }}
          onEscapeKeyDown={(event) => {
            if (event.isComposing || draggingResult) {
              event.preventDefault();
              return;
            }
            const target = event.target as Element | null;
            if (
              target?.closest('[data-search-result-rename="true"]') ||
              document.querySelector(OTHER_DIALOG_SELECTOR)
            ) {
              event.preventDefault();
              return;
            }
            event.stopPropagation();
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.stopPropagation();
          }}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            previousFocusRef.current =
              document.activeElement instanceof HTMLElement ? document.activeElement : null;
            const input = inputRef.current;
            input?.focus();
            if (input) {
              if (input.value.length > 0) input.select();
              else input.setSelectionRange(0, 0);
            }
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (restoreFocusRef.current && document.activeElement === document.body) {
              previousFocusRef.current?.focus();
            }
          }}
          className={cn(
            'modal-panel fixed inset-x-4 top-[10vh] z-modal mx-auto flex max-h-[78vh] w-[min(680px,calc(100vw-32px))] flex-col overflow-hidden text-[var(--cmd-palette-item-text)] outline-none',
            draggingResult && 'pointer-events-none opacity-0',
          )}
        >
          <Dialog.Title className="sr-only">{t('ccAgent.search.open')}</Dialog.Title>
          <div className="flex items-center gap-2 border-b border-[var(--cmd-palette-border)] px-3 py-2.5">
            {hasScopeLock ? (
              <span className="inline-flex h-7 min-w-0 max-w-[40%] shrink-0 items-center gap-1.5 rounded-lg bg-[var(--surface-chip)] py-0.5 pl-2.5 pr-1 text-12 font-medium text-[var(--text-primary)]">
                <Folder size={12} aria-hidden="true" className="shrink-0 text-[var(--text-tertiary)]" />
                <span className="min-w-0 truncate">{lockedProjectLabel}</span>
                <Tip text={t('ccAgent.search.filter.reset')} side="bottom">
                  <button
                    type="button"
                    onClick={() => {
                      search.clearLock();
                      inputRef.current?.focus({ preventScroll: true });
                    }}
                    aria-label={t('ccAgent.search.filter.reset')}
                    className="flex size-4 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-[var(--cmd-palette-item-hover)] hover:text-[var(--text-primary)]"
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                </Tip>
              </span>
            ) : search.pinnedOnly ? (
              <PinnedSearchChip
                onRemove={() => {
                  search.setProjectSelection('all');
                  inputRef.current?.focus({ preventScroll: true });
                }}
              />
            ) : (
              <SearchScopeDropdown
                projects={search.projectSelection}
                allKnownProjects={allKnownProjects}
                projectKeyScope={projectKeyScope}
                portalContainer={dialogContentEl}
                onProjectsChange={(next) => {
                  search.setProjectSelection(next);
                  inputRef.current?.focus({ preventScroll: true });
                }}
              />
            )}

            <input
              ref={inputRef}
              onFocus={search.resume}
              onKeyDown={handleInputKeyDown}
              value={search.query}
              onChange={(event) => search.setQuery(event.target.value)}
              placeholder={t('ccAgent.search.placeholder')}
              aria-label={t('ccAgent.search.placeholder')}
              className="min-w-0 flex-1 bg-transparent text-13 leading-none text-[var(--text-primary)] outline-none placeholder:text-[var(--text-placeholder)]"
            />

            {search.query && (
              <Tip text={t('ccAgent.search.clear')} side="bottom">
                <button
                  type="button"
                  onClick={() => {
                    search.setQuery('');
                    inputRef.current?.focus({ preventScroll: true });
                  }}
                  aria-label={t('ccAgent.search.clear')}
                  className="flex size-6 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-[var(--cmd-palette-item-hover)] hover:text-[var(--text-primary)]"
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </Tip>
            )}

            <SearchFilterMenu
              matchAll={search.matchAll}
              onMatchAllChange={search.setMatchAll}
              status={search.statusFilter}
              agentKind={search.agentFilter}
              lastActivity={search.lastActivityFilter}
              projects={search.projectSelection}
              sortBy={search.sortBy}
              allKnownProjects={allKnownProjects}
              activeCount={search.activeFilterCount}
              lockedProjectKey={search.lockedProjectKey}
              lockedProjectName={search.lockedProjectName}
              lockedSessionGroupName={search.lockedSessionGroupName}
              onStatusChange={search.setStatusFilter}
              onAgentKindChange={search.setAgentFilter}
              onLastActivityChange={search.setLastActivityFilter}
              onProjectsChange={search.setProjectSelection}
              onSortChange={search.setSortBy}
              onReset={search.resetFilters}
              compact
              align="end"
            />
          </div>

          <div
            ref={listRef}
            role="listbox"
            aria-label={t('ccAgent.search.open')}
            onScroll={dismissHoverPreview}
            className="morph-panel-list-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5"
          >
            {isSearchingMode ? (
              <>
                {search.poolCapped && (
                  <p className="px-2.5 py-1.5 text-12 text-[var(--text-secondary)]">
                    {t('ccAgent.search.match.partial')}
                  </p>
                )}
                {teammateMatches.length > 0 && (
                  <div className="mb-1 border-b border-[var(--cmd-palette-border)] pb-1">
                    <TeammateSearchResults
                      matches={teammateMatches}
                      onSelected={() => closeDialog(false)}
                    />
                  </div>
                )}
                {search.status === 'searching' ? (
                  <div className="flex items-center justify-center gap-2 px-3 py-8 text-12 text-[var(--cmd-palette-item-meta)]">
                    <Spinner size={14} />
                    {t('ccAgent.search.searching')}
                  </div>
                ) : search.status === 'error' ? (
                  <ErrorNotice className="m-2.5" message={t('ccAgent.search.failed')} />
                ) : visibleResults.length === 0 && teammateMatches.length === 0 ? (
                  <div className="px-3 py-8 text-center text-12 text-[var(--cmd-palette-empty)]">
                    {t(search.poolCapped ? 'ccAgent.search.match.partial' : 'ccAgent.search.noResults')}
                  </div>
                ) : (
                  visibleResults.map((item, index) => {
                    const resultKey = conversationSearchResultKey(item);
                    return (
                      <DialogSearchResultRow
                        key={resultKey}
                        index={index}
                        selected={index === activeIndex}
                        isActiveSession={activeSessionId === item.session.id}
                        item={item}
                        query={search.requestQuery}
                        now={now}
                        projectLabelByKey={projectLabelByKey}
                        projectKeyScope={projectKeyScope}
                        isPreviewHovered={hoveredPreviewKey === resultKey && !draggingResult}
                        onHover={() => setActiveIndex(index)}
                        onPreviewEnter={() => handleRowPreviewEnter(resultKey)}
                        onPreviewLeave={() => handleRowPreviewLeave(resultKey)}
                        onPreviewCardEnter={() => {
                          setActiveIndex(index);
                          handlePreviewCardEnter(resultKey);
                        }}
                        onPreviewCardLeave={() => handlePreviewCardLeave(resultKey)}
                        onDismissPreview={dismissHoverPreview}
                        onCloseDialog={() => closeDialog(true)}
                        portalContainer={dialogContentEl}
                        onSelect={handleSelectSearchResult}
                        taskMenu={taskMenu ?? undefined}
                        sessionPatch={patchForItem(item)}
                        onDragSessionStart={handleDragSessionStart}
                        onDragSessionEnd={handleDragSessionEnd}
                      />
                    );
                  })
                )}
              </>
            ) : browseSessions.length === 0 ? (
              <div className="px-3 py-8 text-center text-12 text-[var(--cmd-palette-empty)]">
                {t('ccAgent.search.noResults')}
              </div>
            ) : (
              browseSessions.map((session, index) => (
                <DialogBrowseSessionRow
                  key={sessionIdentityKey(session)}
                  index={index}
                  selected={index === activeIndex}
                  isActiveSession={activeSessionId === session.id}
                  session={session}
                  now={now}
                  projectLabelByKey={projectLabelByKey}
                  projectKeyScope={projectKeyScope}
                  onHover={() => setActiveIndex(index)}
                  onSelect={handleSelectBrowseSession}
                  taskMenu={taskMenu ?? undefined}
                  onDragSessionStart={handleDragSessionStart}
                  onDragSessionEnd={handleDragSessionEnd}
                />
              ))
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function SearchScopeDropdown({
  projects,
  allKnownProjects,
  projectKeyScope,
  portalContainer,
  onProjectsChange,
}: {
  projects: ProjectSelection;
  allKnownProjects: readonly ProjectNodeData[];
  projectKeyScope: ProjectKeyComparisonScope;
  portalContainer?: HTMLElement | null;
  onProjectsChange: (next: ProjectSelection) => void;
}) {
  const { t } = useTranslation();
  const choosableProjects = allKnownProjects.filter(
    (project) =>
      !isTeammateProjectPath(project.workingDir) ||
      project.sessions.some((session) => Boolean(session.companion?.taskProjectDir)),
  );
  const selectedProjects = Array.isArray(projects)
    ? buildProjectKeyComparisonSet(projects, projectKeyScope)
    : null;
  const allProjects = projects === 'all';
  const scopeLabel = allProjects
    ? t('ccAgent.sidebar.dialogues')
    : Array.isArray(projects) && projects.length === 1
      ? (choosableProjects.find(
          (project) =>
            projectKeyComparisonKey(project.projectKey, projectKeyScope) ===
            projectKeyComparisonKey(projects[0], projectKeyScope),
        )?.displayName ?? t('ccAgent.sidebar.filterSelectedProjects', { count: 1 }))
      : t('ccAgent.sidebar.filterSelectedProjects', {
          count: Array.isArray(projects) ? projects.length : 0,
        });

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={t('ccAgent.sidebar.filterProjectsHeading')}
          className={cn(
            'inline-flex h-7 max-w-[38%] shrink-0 items-center gap-1.5 rounded-lg border border-[var(--border-default)] px-2.5 text-12 font-medium transition-colors',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            allProjects
              ? 'bg-[var(--surface-elevated)] text-[var(--text-secondary)] hover:bg-[var(--cmd-palette-item-hover)] hover:text-[var(--text-primary)]'
              : 'bg-[var(--surface-chip)] text-[var(--text-primary)]',
          )}
        >
          <span className="min-w-0 truncate">{scopeLabel}</span>
          <ChevronDown size={12} aria-hidden="true" className="shrink-0 text-[var(--cmd-palette-item-meta)]" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        portalContainer={portalContainer}
        side="bottom"
        align="start"
        sideOffset={6}
        className="w-[248px]"
      >
        <DropdownMenuCheckboxItem
          checked={allProjects}
          onCheckedChange={() => onProjectsChange('all')}
          className={MENU_ROW_CLASS}
        >
          <span className="truncate">{t('ccAgent.search.filter.allProjects')}</span>
        </DropdownMenuCheckboxItem>
        <DropdownMenuCheckboxItem
          checked={projects === 'pinned'}
          onCheckedChange={(checked) => onProjectsChange(checked ? 'pinned' : 'all')}
          className={MENU_ROW_CLASS}
        >
          <span className="truncate">{t('ccAgent.search.filter.pinnedOnly')}</span>
        </DropdownMenuCheckboxItem>
        {choosableProjects.length > 0 && <DropdownMenuSeparator />}
        <div className="morph-panel-list-scroll max-h-[280px] overflow-y-auto overscroll-contain">
          {choosableProjects.map((project) => {
            const comparisonKey = projectKeyComparisonKey(project.projectKey, projectKeyScope);
            const checked = comparisonKey != null && (selectedProjects?.has(comparisonKey) ?? false);
            const remoteIdentity = getRemoteProjectMachineIdentity(project);
            return (
              <DropdownMenuCheckboxItem
                key={project.projectKey}
                checked={checked}
                onSelect={(event) => event.preventDefault()}
                onCheckedChange={() =>
                  onProjectsChange(nextProjectSelection(projects, project.projectKey, projectKeyScope))
                }
                className={MENU_ITEM_CLASS}
              >
                {project.scope === 'remote' ? (
                  <Globe size={13} strokeWidth={1.8} className="shrink-0 text-[var(--folder-item-icon)]" />
                ) : (
                  <Folder size={13} strokeWidth={1.8} className="shrink-0 text-[var(--cmd-palette-item-meta)]" />
                )}
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{project.displayName}</span>
                  {remoteIdentity ? (
                    <span className="block truncate text-11 text-[var(--cmd-palette-item-meta)]">
                      {remoteIdentity.displayLabel}
                    </span>
                  ) : null}
                </span>
                <span className="shrink-0 text-11 tabular-nums text-[var(--cmd-palette-item-meta)]">
                  {project.sessions.length}
                </span>
              </DropdownMenuCheckboxItem>
            );
          })}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function DialogBrowseSessionRow({
  index,
  selected,
  isActiveSession,
  session,
  now,
  projectLabelByKey,
  projectKeyScope,
  onHover,
  onSelect,
  taskMenu,
  onDragSessionStart,
  onDragSessionEnd,
}: {
  index: number;
  selected: boolean;
  isActiveSession: boolean;
  session: Session;
  now: Date;
  projectLabelByKey: ReadonlyMap<string, string>;
  projectKeyScope: ProjectKeyComparisonScope;
  onHover: () => void;
  onSelect: (session: Session, options?: SearchResultSelectOptions) => void;
  taskMenu?: SearchResultTaskMenuActions;
  onDragSessionStart?: () => void;
  onDragSessionEnd?: (droppedInWindow: boolean) => void;
}) {
  const { t } = useTranslation();
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [isEditing, setIsEditing] = useState(false);
  const [editValue, setEditValue] = useState('');
  const committedRef = useRef(false);
  const rowContainerRef = useRef<HTMLDivElement>(null);
  const rowButtonRef = useRef<HTMLButtonElement>(null);
  const [previewPlacement, setPreviewPlacement] = useState<HoverPreviewPlacement>({
    side: 'right',
    align: 'start',
    sideOffset: 0,
    maxWidthPx: HOVER_PREVIEW_PREFERRED_WIDTH,
  });
  const dragStartTargetRef = useRef<Element | null>(null);
  const draggingActiveRef = useRef(false);
  const onDragSessionEndRef = useRef(onDragSessionEnd);
  onDragSessionEndRef.current = onDragSessionEnd;

  useEffect(
    () => () => {
      if (draggingActiveRef.current) {
        draggingActiveRef.current = false;
        onDragSessionEndRef.current?.(false);
      }
    },
    [],
  );

  const unnamedLabel = t('ccAgent.common.unnamedSession');
  const page = session.source === 'plugin-page';
  const importSource = page ? null : resolveSessionImportSource(session);
  const importSourceLabel = importSource ? importSourceDisplayName(importSource) : null;
  const displayTitle = page ? session.title : getSessionDisplayTitle(session, unnamedLabel, t);
  const projectInfo = resolveSessionProjectDisplay(session, projectLabelByKey, projectKeyScope);
  const activityIso = sessionActivityIso(session);
  const relativeTime = formatSidebarTime(activityIso, t, now);
  const absoluteTime = formatSidebarTimeAbsolute(activityIso);
  const canOpenMenu = Boolean(taskMenu) && isTaskListSession(session);
  const isSharedGuest = isSharedTaskPeer(session.deviceLinkDeviceId ?? '');
  const remoteDisconnected = isRemoteSessionWriteBlocked(session);
  const splitDragEnabled =
    isTaskListSession(session) &&
    !isSharedGuest &&
    menuPos === null &&
    isSplitGroupDragSource({
      editing: isEditing,
      orcaRole: session.orcaRole,
      inSortableContainer: false,
    });

  const handleStartRename = useCallback(() => {
    setEditValue(displayTitle);
    committedRef.current = false;
    setIsEditing(true);
  }, [displayTitle]);

  const commitTitle = useCallback(
    (raw: string) => {
      if (committedRef.current) return;
      committedRef.current = true;
      const trimmedTitle = raw.trim();
      setIsEditing(false);
      if (!trimmedTitle || trimmedTitle === displayTitle || trimmedTitle === session.title || !taskMenu) {
        return;
      }
      void taskMenu.onRename(session.id, trimmedTitle, session);
    },
    [displayTitle, session, taskMenu],
  );

  const handleContextMenu = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (isEditing) {
        event.stopPropagation();
        return;
      }
      if (!canOpenMenu) return;
      event.preventDefault();
      event.stopPropagation();
      if (!isSharedGuest) {
        prefetchDirtyWorktreeForRemoval(session.id, session.deviceLinkDeviceId);
      }
      setMenuPos({ x: event.clientX, y: event.clientY });
    },
    [canOpenMenu, isEditing, isSharedGuest, session.deviceLinkDeviceId, session.id],
  );

  const handleOpenInNewWindow = useCallback(() => {
    if (remoteDisconnected) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    onSelect(session, { openInNewWindow: true });
  }, [onSelect, remoteDisconnected, session, t]);

  const handleDragPointerDownCapture = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    dragStartTargetRef.current = event.target instanceof Element ? event.target : null;
  }, []);

  const clearDragStartTarget = useCallback(() => {
    dragStartTargetRef.current = null;
  }, []);

  const handleDragStart = useCallback(
    (event: ReactDragEvent<HTMLElement>) => {
      const started = startSessionDrag(event, {
        sessionId: session.id,
        deviceId: session.deviceLinkDeviceId,
        label: displayTitle,
        enabled: splitDragEnabled,
        needsDedicatedHandle: false,
        dragStartTarget: dragStartTargetRef.current,
      });
      dragStartTargetRef.current = null;
      if (started) {
        if (session.deviceLinkDeviceId) {
          remoteProjectsStore.pinSessionOrigin(session.deviceLinkDeviceId, session.id);
        }
        draggingActiveRef.current = true;
        onDragSessionStart?.();
      }
    },
    [displayTitle, onDragSessionStart, session.deviceLinkDeviceId, session.id, splitDragEnabled],
  );

  const handleDragEnd = useCallback(
    (event: ReactDragEvent<HTMLElement>) => {
      dragStartTargetRef.current = null;
      finishSessionDrag(event, session.id, session.deviceLinkDeviceId);
      if (draggingActiveRef.current) {
        draggingActiveRef.current = false;
        const droppedInWindow = Boolean(
          event.dataTransfer?.dropEffect && event.dataTransfer.dropEffect !== 'none',
        );
        onDragSessionEnd?.(droppedInWindow);
      }
    },
    [onDragSessionEnd, session.deviceLinkDeviceId, session.id],
  );

  const rowContent = (
    <>
      <span className="flex size-4 shrink-0 items-center justify-center text-[var(--cmd-palette-item-meta)]">
        {page ? (
          <PluginSessionIcon
            source={session.pluginSession}
            deviceId={session.deviceLinkDeviceId}
            size={14}
          />
        ) : importSource && importSourceLabel ? (
          <Tip text={importSourceLabel} side="top" delay={200}>
            <span
              data-import-source-mark={importSource}
              aria-label={importSourceLabel}
              className="inline-flex items-center justify-center text-[var(--text-secondary)]"
            >
              <ImportSourceMark source={importSource} size={14} />
            </span>
          </Tip>
        ) : (
          <MessageSquare size={14} strokeWidth={1.75} aria-hidden="true" />
        )}
      </span>
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {isEditing ? (
          <div data-search-result-rename="true" className="min-w-0 flex-1">
            <SessionRenameInput
              sessionId={session.id}
              value={editValue}
              onValueChange={setEditValue}
              onCommit={commitTitle}
              onCancel={() => {
                committedRef.current = true;
                setIsEditing(false);
                requestAnimationFrame(() => rowButtonRef.current?.focus());
              }}
              containerClassName="min-w-0 flex-1"
              inputClassName="h-6 text-13 font-medium text-[var(--text-primary)]"
            />
          </div>
        ) : (
          <>
            <span className="min-w-0 shrink truncate text-13 font-medium text-[var(--text-primary)]">
              {displayTitle}
            </span>
            {projectInfo && (
              <span
                title={projectInfo.fullPath}
                className="inline-flex min-w-0 max-w-[40%] shrink-0 items-center gap-1 text-12 text-[var(--text-tertiary)]"
              >
                <Folder size={12} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
                <span className="truncate">{projectInfo.label}</span>
              </span>
            )}
            {session.tags && session.tags.length > 0 && (
              <span className="shrink-0">
                <TaskTagDots tags={session.tags} />
              </span>
            )}
          </>
        )}
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-2 pl-2">
        {isActiveSession && <AttentionDot tone="info" size={6} />}
        {relativeTime && (
          <time
            dateTime={activityIso}
            title={absoluteTime}
            className="shrink-0 text-12 tabular-nums text-[var(--text-tertiary)]"
          >
            {relativeTime}
          </time>
        )}
      </div>
    </>
  );

  return (
    <div
      data-sidebar-session-row="true"
      data-session-id={session.id}
      onContextMenu={handleContextMenu}
      onMouseEnter={onHover}
      className={cn(
        'rounded-lg transition-colors',
        (selected || menuPos !== null)
          ? 'bg-[var(--cmd-palette-item-hover)]'
          : 'hover:bg-[var(--cmd-palette-item-hover)]',
      )}
    >
      {isEditing ? (
        <div className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left">
          {rowContent}
        </div>
      ) : (
        <button
          ref={rowButtonRef}
          type="button"
          role="option"
          aria-selected={selected}
          data-search-dialog-index={index}
          data-split-group-drag-source={splitDragEnabled ? 'true' : undefined}
          draggable={splitDragEnabled}
          onPointerDownCapture={handleDragPointerDownCapture}
          onPointerUpCapture={clearDragStartTarget}
          onPointerCancelCapture={clearDragStartTarget}
          onDragStart={handleDragStart}
          onDragEnd={handleDragEnd}
          onMouseDown={preventMiddleClickAutoscroll}
          onClick={(event) => {
            if (isSidebarNewWindowActivation(event)) {
              event.preventDefault();
              handleOpenInNewWindow();
              return;
            }
            onSelect(session);
          }}
          onAuxClick={(event) => {
            if (event.button !== 1) return;
            event.preventDefault();
            event.stopPropagation();
            handleOpenInNewWindow();
          }}
          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          {rowContent}
        </button>
      )}
      {canOpenMenu && taskMenu && (
        <taskMenu.MenuComponent
          session={session}
          isLiveInStore
          hydrationStatus="ready"
          menuPos={menuPos}
          isEditing={isEditing}
          actions={taskMenu}
          onCloseMenu={() => setMenuPos(null)}
          onStartRename={handleStartRename}
          onOutOfWindowPatch={() => undefined}
          returnFocus={() => rowButtonRef.current?.focus()}
        />
      )}
    </div>
  );
}

function DialogSearchResultRow({
  index,
  selected,
  isActiveSession,
  item,
  query,
  now,
  projectLabelByKey,
  projectKeyScope,
  isPreviewHovered,
  onHover,
  onPreviewEnter,
  onPreviewLeave,
  onPreviewCardEnter,
  onPreviewCardLeave,
  onDismissPreview,
  onCloseDialog,
  portalContainer,
  onSelect,
  taskMenu,
  sessionPatch,
  onDragSessionStart,
  onDragSessionEnd,
}: {
  index: number;
  selected: boolean;
  isActiveSession: boolean;
  item: ConversationSearchResultItem;
  query: string;
  now: Date;
  projectLabelByKey: ReadonlyMap<string, string>;
  projectKeyScope: ProjectKeyComparisonScope;
  isPreviewHovered: boolean;
  onHover: () => void;
  onPreviewEnter: () => void;
  onPreviewLeave: () => void;
  onPreviewCardEnter: () => void;
  onPreviewCardLeave: () => void;
  onDismissPreview: () => void;
  onCloseDialog: () => void;
  portalContainer?: HTMLElement | null;
  onSelect: (
    item: ConversationSearchResultItem,
    hit?: ConversationSearchResultItem['contentHit'],
    options?: SearchResultSelectOptions,
  ) => void;
  taskMenu?: SearchResultTaskMenuActions;
  sessionPatch?: Partial<Session>;
  onDragSessionStart?: () => void;
  onDragSessionEnd?: (droppedInWindow: boolean) => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [isEditing, setIsEditing] = useState(false);
  const [editValue, setEditValue] = useState('');
  const committedRef = useRef(false);
  const rowContainerRef = useRef<HTMLDivElement>(null);
  const rowButtonRef = useRef<HTMLButtonElement>(null);
  const [previewPlacement, setPreviewPlacement] = useState<HoverPreviewPlacement>({
    side: 'right',
    align: 'start',
    sideOffset: 0,
    maxWidthPx: HOVER_PREVIEW_PREFERRED_WIDTH,
  });
  const dragStartTargetRef = useRef<Element | null>(null);
  const draggingActiveRef = useRef(false);
  const onDragSessionEndRef = useRef(onDragSessionEnd);
  onDragSessionEndRef.current = onDragSessionEnd;

  useEffect(
    () => () => {
      if (draggingActiveRef.current) {
        draggingActiveRef.current = false;
        onDragSessionEndRef.current?.(false);
      }
    },
    [],
  );

  const liveSession = taskMenu?.resolveSession(item.session) ?? null;
  const remoteConnectionStatus =
    item.session.deviceLinkDeviceId && liveSession === null
      ? (taskMenu?.getRemoteConnectionStatus?.(item.session.deviceLinkDeviceId) ?? null)
      : null;
  const {
    session: resolvedSession,
    hydrationStatus,
    retryHydration,
    applyOutOfWindowPatch,
  } = useHydratedSearchSession({
    summary: item.session,
    liveSession,
    sessionPatch,
    menuOpen: menuPos !== null,
    remoteConnectionStatus,
  });

  const canOpenMenu = Boolean(taskMenu) && canOpenSearchResultTaskMenu(item.session, resolvedSession);
  const isSharedGuest = isSharedTaskPeer(resolvedSession.deviceLinkDeviceId ?? '');
  const remoteDisconnected = isRemoteSessionWriteBlocked(resolvedSession);
  const splitDragEnabled =
    isTaskListSession(resolvedSession) &&
    !isSharedGuest &&
    menuPos === null &&
    isSplitGroupDragSource({
      editing: isEditing,
      orcaRole: resolvedSession.orcaRole,
      inSortableContainer: false,
    });

  const unnamedLabel = t('ccAgent.common.unnamedSession');
  const page = item.session.source === 'plugin-page';
  const importSource = page
    ? null
    : resolveSessionImportSource({
        id: resolvedSession.id,
        importSource: resolvedSession.importSource ?? item.session.importSource,
        deviceLinkDeviceId: resolvedSession.deviceLinkDeviceId,
      });
  const importSourceLabel = importSource ? importSourceDisplayName(importSource) : null;
  const displayTitle = page ? resolvedSession.title : conversationSearchTitle(resolvedSession.title, unnamedLabel);
  const titleMatchIndices = resolvedSession.title === item.session.title ? item.titleMatchIndices : [];
  const highlightedTitle = highlightSegments(displayTitle, titleMatchIndices, {
    highlightClassName: SEARCH_INLINE_MARK_CLASS,
  });
  const renamePrefillTitle = getSessionDisplayTitle(resolvedSession, unnamedLabel, t);
  const effectiveTags = resolvedSession.tags ?? item.session.tags;
  const projectInfo = resolveSessionProjectDisplay(
    {
      workingDir: resolvedSession.workingDir,
      projectDir: resolvedSession.projectDir,
      taskProjectDir: item.session.taskProjectDir,
      workspaceKind: resolvedSession.workspaceKind,
      deviceLinkDeviceId: resolvedSession.deviceLinkDeviceId,
      deviceLinkDeviceName: resolvedSession.deviceLinkDeviceName,
      remoteHostId: resolvedSession.remoteHostId,
      companion: resolvedSession.companion,
    },
    projectLabelByKey,
    projectKeyScope,
  );
  const highlightedProjectLabel = projectInfo
    ? renderKeywordHighlights(projectInfo.label, query, SEARCH_INLINE_MARK_CLASS, MAX_PATH_MARKS)
    : null;

  const primaryHit = item.contentHit;
  const allHits = item.contentHits?.length ? item.contentHits : (primaryHit ? [primaryHit] : []);
  const visibleHits = expanded ? allHits : allHits.slice(0, MAX_VISIBLE_HITS_PER_RESULT);
  const hiddenHitCount = Math.max(0, allHits.length - visibleHits.length);
  const activityIso = item.session.updatedAt;
  const relativeTime = formatSidebarTime(activityIso, t, now);
  const absoluteTime = formatSidebarTimeAbsolute(activityIso);
  const sourceText = primaryHit ? searchSourceLabel(primaryHit, t) : t('ccAgent.search.source.titleOnly');

  const hoverPreviewOpen = isPreviewHovered && menuPos === null && !isEditing;

  useEffect(() => {
    if (!hoverPreviewOpen) setExpanded(false);
  }, [hoverPreviewOpen]);

  useLayoutEffect(() => {
    if (!hoverPreviewOpen) return undefined;
    const updatePlacement = () => {
      const rect = rowContainerRef.current?.getBoundingClientRect();
      if (!rect) return;
      setPreviewPlacement(
        resolveHoverPreviewPlacement(rect, window.innerWidth, window.innerHeight),
      );
    };
    updatePlacement();
    window.addEventListener('resize', updatePlacement);
    return () => window.removeEventListener('resize', updatePlacement);
  }, [hoverPreviewOpen]);

  const handleStartRename = useCallback(() => {
    onDismissPreview();
    setEditValue(renamePrefillTitle);
    committedRef.current = false;
    setIsEditing(true);
  }, [onDismissPreview, renamePrefillTitle]);

  const commitTitle = useCallback(
    (raw: string) => {
      if (committedRef.current) return;
      committedRef.current = true;
      const trimmedTitle = raw.trim();
      setIsEditing(false);
      const unchanged =
        !trimmedTitle ||
        trimmedTitle === renamePrefillTitle ||
        trimmedTitle === displayTitle ||
        trimmedTitle === resolvedSession.title;
      if (unchanged || !taskMenu) return;
      const prevTitle = resolvedSession.title;
      if (!liveSession && resolvedSession.deviceLinkDeviceId) {
        applyOutOfWindowPatch({ title: toStoredSessionTitle(resolvedSession, trimmedTitle) });
      }
      void Promise.resolve(taskMenu.onRename(resolvedSession.id, trimmedTitle, resolvedSession)).then(
        (ok) => {
          if (ok === false && !liveSession && resolvedSession.deviceLinkDeviceId) {
            applyOutOfWindowPatch({ title: prevTitle });
          }
        },
      );
    },
    [applyOutOfWindowPatch, displayTitle, liveSession, renamePrefillTitle, resolvedSession, taskMenu],
  );

  const handleContextMenu = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (isEditing) {
        event.stopPropagation();
        return;
      }
      if (!canOpenMenu) return;
      event.preventDefault();
      event.stopPropagation();
      onDismissPreview();
      if (!isSharedGuest) {
        prefetchDirtyWorktreeForRemoval(resolvedSession.id, resolvedSession.deviceLinkDeviceId);
      }
      setMenuPos({ x: event.clientX, y: event.clientY });
    },
    [canOpenMenu, isEditing, isSharedGuest, onDismissPreview, resolvedSession.deviceLinkDeviceId, resolvedSession.id],
  );

  const handleOpenInNewWindowClick = useCallback(
    (hitOverride?: ConversationSearchResultItem['contentHit']) => {
      if (remoteDisconnected) {
        toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
        return;
      }
      onSelect(item, hitOverride, { openInNewWindow: true });
    },
    [item, onSelect, remoteDisconnected, t],
  );

  const handleDragPointerDownCapture = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    dragStartTargetRef.current = event.target instanceof Element ? event.target : null;
  }, []);

  const clearDragStartTarget = useCallback(() => {
    dragStartTargetRef.current = null;
  }, []);

  const handleDragStart = useCallback(
    (event: ReactDragEvent<HTMLElement>) => {
      const started = startSessionDrag(event, {
        sessionId: resolvedSession.id,
        deviceId: resolvedSession.deviceLinkDeviceId,
        label: displayTitle,
        enabled: splitDragEnabled,
        needsDedicatedHandle: false,
        dragStartTarget: dragStartTargetRef.current,
      });
      dragStartTargetRef.current = null;
      if (started) {
        if (resolvedSession.deviceLinkDeviceId) {
          remoteProjectsStore.pinSessionOrigin(resolvedSession.deviceLinkDeviceId, resolvedSession.id);
        }
        draggingActiveRef.current = true;
        onDragSessionStart?.();
      }
    },
    [
      displayTitle,
      onDragSessionStart,
      resolvedSession.deviceLinkDeviceId,
      resolvedSession.id,
      splitDragEnabled,
    ],
  );

  const handleDragEnd = useCallback(
    (event: ReactDragEvent<HTMLElement>) => {
      dragStartTargetRef.current = null;
      finishSessionDrag(event, resolvedSession.id, resolvedSession.deviceLinkDeviceId);
      if (draggingActiveRef.current) {
        draggingActiveRef.current = false;
        const droppedInWindow = Boolean(
          event.dataTransfer?.dropEffect && event.dataTransfer.dropEffect !== 'none',
        );
        onDragSessionEnd?.(droppedInWindow);
      }
    },
    [onDragSessionEnd, resolvedSession.deviceLinkDeviceId, resolvedSession.id],
  );

  const dragProps = {
    'data-split-group-drag-source': splitDragEnabled ? 'true' : undefined,
    draggable: splitDragEnabled,
    onPointerDownCapture: handleDragPointerDownCapture,
    onPointerUpCapture: clearDragStartTarget,
    onPointerCancelCapture: clearDragStartTarget,
    onDragStart: handleDragStart,
    onDragEnd: handleDragEnd,
  } as const;

  const rowHeaderContent = (
    <>
      <span className="flex size-4 shrink-0 items-center justify-center text-[var(--cmd-palette-item-meta)]">
        {page ? (
          <PluginSessionIcon
            source={resolvedSession.pluginSession ?? item.session.pluginSession}
            deviceId={resolvedSession.deviceLinkDeviceId}
            size={14}
          />
        ) : importSource && importSourceLabel ? (
          <span
            data-import-source-mark={importSource}
            title={importSourceLabel}
            aria-label={importSourceLabel}
            className="inline-flex items-center justify-center text-[var(--text-secondary)]"
          >
            <ImportSourceMark source={importSource} size={14} />
          </span>
        ) : (
          <MessageSquare size={14} strokeWidth={1.75} aria-hidden="true" />
        )}
      </span>
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {isEditing ? (
          <div data-search-result-rename="true" className="min-w-0 flex-1">
            <SessionRenameInput
              sessionId={resolvedSession.id}
              value={editValue}
              onValueChange={setEditValue}
              onCommit={commitTitle}
              onCancel={() => {
                committedRef.current = true;
                setIsEditing(false);
                requestAnimationFrame(() => rowButtonRef.current?.focus());
              }}
              containerClassName="min-w-0 flex-1"
              inputClassName="h-6 text-13 font-medium text-[var(--text-primary)]"
            />
          </div>
        ) : (
          <>
            <span className="min-w-0 shrink truncate text-13 font-medium text-[var(--text-primary)]">
              {highlightedTitle}
            </span>
            {projectInfo && (
              <span
                title={projectInfo.fullPath}
                className="inline-flex min-w-0 max-w-[40%] shrink-0 items-center gap-1 text-12 text-[var(--text-tertiary)]"
              >
                <Folder size={12} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
                <span className="truncate">{highlightedProjectLabel}</span>
              </span>
            )}
            {effectiveTags && effectiveTags.length > 0 && (
              <span className="shrink-0">
                <TaskTagDots tags={effectiveTags} />
              </span>
            )}
          </>
        )}
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-2 pl-2">
        {isActiveSession && <AttentionDot tone="info" size={6} />}
        {relativeTime && (
          <time
            dateTime={activityIso}
            title={`${absoluteTime} · ${sourceText}`}
            className="shrink-0 text-12 tabular-nums text-[var(--text-tertiary)]"
          >
            {relativeTime}
          </time>
        )}
      </div>
    </>
  );

  const previewMetaItems = [
    t(`ccAgent.search.kind.${item.matchKind}`),
    relativeTime || null,
    projectInfo?.label ?? null,
  ].filter((part): part is string => Boolean(part));

  const previewBridgePaddingClass =
    previewPlacement.side === 'right'
      ? 'pl-2.5'
      : previewPlacement.side === 'left'
        ? 'pr-2.5'
        : previewPlacement.side === 'top'
          ? 'pb-1'
          : 'pt-1';
  const previewCardMaxSizeClass =
    previewPlacement.side === 'right' || previewPlacement.side === 'left'
      ? 'max-h-[min(420px,var(--radix-popper-available-height),calc(100vh-24px))] max-w-[min(360px,calc(var(--radix-popper-available-width)-10px),calc(100vw-24px))]'
      : 'max-h-[min(420px,calc(var(--radix-popper-available-height)-4px),calc(100vh-24px))] max-w-[min(360px,var(--radix-popper-available-width),calc(100vw-24px))]';

  return (
    <Popover open={hoverPreviewOpen} modal={false}>
      <PopoverAnchor asChild>
        <div
          ref={rowContainerRef}
          data-sidebar-session-row="true"
          data-session-id={item.session.id}
          onContextMenu={handleContextMenu}
          onMouseEnter={() => {
            onHover();
            onPreviewEnter();
          }}
          onMouseLeave={onPreviewLeave}
          className={cn(
            'rounded-lg transition-colors',
            (selected || menuPos !== null)
              ? 'bg-[var(--cmd-palette-item-hover)]'
              : 'hover:bg-[var(--cmd-palette-item-hover)]',
          )}
        >
          {isEditing ? (
            <div className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left">
              {rowHeaderContent}
            </div>
          ) : (
            <button
              ref={rowButtonRef}
              type="button"
              role="option"
              aria-selected={selected}
              data-search-dialog-index={index}
              {...dragProps}
              onMouseDown={preventMiddleClickAutoscroll}
              onClick={(event) => {
                if (isSidebarNewWindowActivation(event)) {
                  event.preventDefault();
                  handleOpenInNewWindowClick();
                  return;
                }
                onSelect(item);
              }}
              onAuxClick={(event) => {
                if (event.button !== 1) return;
                event.preventDefault();
                event.stopPropagation();
                handleOpenInNewWindowClick();
              }}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
            >
              {rowHeaderContent}
            </button>
          )}
          {canOpenMenu && taskMenu && (
            <taskMenu.MenuComponent
              session={resolvedSession}
              isLiveInStore={liveSession !== null}
              hydrationStatus={hydrationStatus}
              onRetryHydration={retryHydration}
              menuPos={menuPos}
              isEditing={isEditing}
              actions={taskMenu}
              onCloseMenu={() => setMenuPos(null)}
              onStartRename={handleStartRename}
              onOutOfWindowPatch={applyOutOfWindowPatch}
              returnFocus={() => rowButtonRef.current?.focus()}
            />
          )}
        </div>
      </PopoverAnchor>
      <PopoverContent
        portalContainer={portalContainer}
        side={previewPlacement.side}
        align={previewPlacement.align}
        sideOffset={previewPlacement.sideOffset}
        collisionPadding={HOVER_PREVIEW_VIEWPORT_PADDING}
        avoidCollisions
        sticky="always"
        data-conversation-search-surface=""
        data-search-hover-preview=""
        data-search-hover-preview-session={item.session.id}
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => {
          event.preventDefault();
          onCloseDialog();
        }}
        onContextMenu={(event) => event.stopPropagation()}
        onMouseEnter={onPreviewCardEnter}
        onMouseLeave={onPreviewCardLeave}
        className={cn(
          'z-tooltip w-auto rounded-none border-0 bg-transparent p-0 text-inherit shadow-none outline-none',
          previewBridgePaddingClass,
        )}
      >
        <div
          style={{ width: previewPlacement.maxWidthPx }}
          className={cn(
            'flex flex-col overflow-hidden rounded-xl border border-[color-mix(in_srgb,var(--tooltip-text)_14%,transparent)] bg-[var(--tooltip-bg)] text-[var(--tooltip-text)] shadow-[shadow:var(--shadow-menu)]',
            previewCardMaxSizeClass,
          )}
        >
          <div className="shrink-0 px-3 py-2.5">
            <div className="break-words text-13 font-medium leading-snug text-[var(--tooltip-text)]">
              {highlightedTitle}
            </div>
            {(importSourceLabel || previewMetaItems.length > 0) && (
              <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-11 leading-snug text-[color-mix(in_srgb,var(--tooltip-text)_68%,transparent)]">
                {importSource && importSourceLabel && (
                  <span className="inline-flex items-center gap-1">
                    <ImportSourceMark source={importSource} size={11} className="shrink-0" />
                    <span>{importSourceLabel}</span>
                  </span>
                )}
                {importSourceLabel && previewMetaItems.length > 0 && <span aria-hidden="true">·</span>}
                {previewMetaItems.length > 0 && (
                  <span className="truncate">{previewMetaItems.join(' · ')}</span>
                )}
              </div>
            )}
          </div>
          {visibleHits.length > 0 && (
            <div
              data-search-hover-hits-scroll=""
              className="search-hover-preview-scroll min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain border-t border-[color-mix(in_srgb,var(--tooltip-text)_14%,transparent)] p-1.5"
            >
              {visibleHits.map((hit, hitIndex) => {
                const hitTime = formatSidebarTime(hit.createdAt, t, now);
                const hitSourceText = searchSourceLabel(hit, t);
                return (
                  <div
                    key={hit.messageId}
                    className={
                      hitIndex > 0
                        ? 'border-t border-[color-mix(in_srgb,var(--tooltip-text)_10%,transparent)] pt-1'
                        : undefined
                    }
                  >
                    <button
                      type="button"
                      data-search-hover-hit={hit.messageId}
                      onMouseDown={(event) => {
                        event.stopPropagation();
                        preventMiddleClickAutoscroll(event);
                      }}
                      onClick={(event) => {
                        event.stopPropagation();
                        if (isSidebarNewWindowActivation(event)) {
                          event.preventDefault();
                          handleOpenInNewWindowClick(hit);
                          return;
                        }
                        onSelect(item, hit);
                      }}
                      onAuxClick={(event) => {
                        if (event.button !== 1) return;
                        event.preventDefault();
                        event.stopPropagation();
                        handleOpenInNewWindowClick(hit);
                      }}
                      className={cn(
                        'flex w-full flex-col gap-1 rounded-lg px-2 py-1.5 text-left transition-colors',
                        'hover:bg-[color-mix(in_srgb,var(--tooltip-text)_10%,transparent)]',
                        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                      )}
                    >
                      <span className="block break-words text-12 leading-snug text-[var(--tooltip-text)]">
                        {renderTruncatedHitContent(hit, query)}
                      </span>
                      <span className="block truncate text-11 leading-none text-[color-mix(in_srgb,var(--tooltip-text)_62%,transparent)]">
                        {hitTime ? `${hitTime} · ${hitSourceText}` : hitSourceText}
                      </span>
                    </button>
                  </div>
                );
              })}
              {hiddenHitCount > 0 && (
                <button
                  type="button"
                  data-search-hover-more=""
                  onClick={(event) => {
                    event.stopPropagation();
                    setExpanded(true);
                  }}
                  className={cn(
                    'flex w-full items-center rounded-lg px-2 py-1.5 text-left text-11 leading-none transition-colors',
                    'text-[color-mix(in_srgb,var(--tooltip-text)_72%,transparent)]',
                    'hover:bg-[color-mix(in_srgb,var(--tooltip-text)_10%,transparent)] hover:text-[var(--tooltip-text)]',
                  )}
                >
                  {t('ccAgent.search.moreHits', { count: hiddenHitCount })}
                </button>
              )}
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
