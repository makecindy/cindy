import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  Archive,
  BellOff,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Columns2,
  Copy,
  FileCode2,
  FileBox,
  FileText,
  Folder,
  FolderOpen,
  Gauge,
  GitFork,
  Globe,
  Inbox,
  Keyboard,
  Link2,
  ListChecks,
  MessageSquare,
  Monitor,
  PanelLeft,
  PanelRight,
  Pencil,
  Pin,
  Plus,
  Search,
  Settings,
  Sparkles,
  Tag,
  Terminal,
  Trash2,
  ExternalLink,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import * as Dialog from '@radix-ui/react-dialog';
import { useLocation, useNavigate } from 'react-router-dom';

import {
  formatAppShortcutCombo,
  isAppShortcutAvailableOnPlatform,
  type AppShortcutId,
} from '../../../shared/appShortcuts';
import {
  getAppShortcutCombos,
  getAppShortcutLinuxX11,
  getAppShortcutPlatform,
  subscribeAppShortcuts,
} from '@/lib/appShortcutStore';
import { dispatchDesktopShortcutCommand } from '@/lib/desktopShortcutCommands';
import { dispatchInputDeviceAction } from '@/lib/inputDeviceActions';
import { useCCSessions } from '@/hooks/useCCSessions';
import {
  useRemoteProjectSessions,
  requestRemoteSessionStatus,
} from '@/features/device-link/remoteProjectsStore';
import { shouldShowMachineSwitcher, useSwitcherDevices } from '@/features/device-link/useMachineSwitcher';
import { MACHINE_ALL, MACHINE_LOCAL } from '@/features/device-link/selectedMachineStore';
import { searchDevicesFromSwitcher } from '@/lib/conversationSearchFanout';
import { isHandledCompletedTask } from '@cindy/maker-shared/live-task-priority';
import { isTaskListSession, resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { getSessionDisplayTitle } from '@/features/cc-agent/lib/sessionDisplayTitle';
import { makeGenericNewMakerRouteState } from '@/features/cc-agent/lib/genericNewMakerRouteState';
import { formatSidebarTime } from '@/features/cc-agent/lib/formatSidebarTime';
import { highlightSegments } from '@/features/cc-agent/lib/highlightSegments';
import { useProjectAliases } from '@/features/cc-agent/hooks/useProjectAliases';
import { useProjectGroups } from '@/features/cc-agent/hooks/useProjectGroups';
import { buildPersistentLocalProjects } from '@/features/cc-agent/lib/projectGrouping';
import { MENU_ITEM_CLASS } from '@/features/cc-agent/sidebar/menuStyles';
import { useRecentWorkdirs } from '@/hooks/useRecentWorkdirs';
import { useTaskListMode } from '@/hooks/useTaskListMode';
import { requestProjectFocus } from '@/state/pendingProjectFocus';
import type { Session } from '@/lib/ccAgent.types';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/kbd';
import { SearchInput } from '@/components/ui/search-input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

export type CommandPaletteMode = 'all' | 'commands';

export interface CommandPaletteDialogProps {
  open: boolean;
  mode: CommandPaletteMode;
  activeSessionId: string | null;
  onClose: () => void;
}

interface PaletteEntry {
  id: string;
  section: 'projects' | 'tasks' | 'commands';
  label: string;
  subtitle?: string;
  activityAt?: string;
  relativeTimeBase?: Date;
  keywords?: string;
  icon: LucideIcon;
  shortcutId?: AppShortcutId;
  projectKey?: string;
  deviceId?: string;
  deviceName?: string;
  archived?: boolean;
  run: () => void;
}

interface PaletteProjectScope {
  projectKey: string;
  label: string;
}

const MAX_LISTED_ENTRIES = 50;

type PaletteStatusTab = 'active' | 'archived' | 'all';

const PALETTE_STATUS_TABS: readonly PaletteStatusTab[] = ['active', 'archived', 'all'];

const PALETTE_STATUS_LABEL_KEYS: Record<PaletteStatusTab, string> = {
  active: 'ccAgent.sidebar.filterStatus.active',
  archived: 'ccAgent.sidebar.filterStatus.archived',
  all: 'ccAgent.sidebar.filterStatus.all',
};

function isPaletteArchived(session: Session, inboxMode: boolean): boolean {
  return session.status === 'archived' || (inboxMode && isHandledCompletedTask(session));
}

function directoryLeaf(workingDir?: string | null): string {
  if (!workingDir) return '';
  const trimmed = workingDir.replace(/[\\/]+$/, '');
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] ?? '';
}

function matchesQuery(entry: PaletteEntry, terms: string[], shortcutText: string): boolean {
  if (terms.length === 0) return true;
  const haystack = `${entry.label} ${entry.subtitle ?? ''} ${entry.keywords ?? ''} ${shortcutText}`.toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

function projectMatchRank(entry: PaletteEntry, terms: string[]): number {
  const name = entry.label.toLowerCase();
  if (!terms.every((term) => name.includes(term))) return 2;
  return name.startsWith(terms[0] ?? '') ? 0 : 1;
}

function sessionActivityTime(session: Session): number {
  return Date.parse(session.updatedAt ?? '') || 0;
}

const MATCH_MARK_CLASS = 'rounded-[2px] bg-search-match-bg text-search-match-fg font-semibold';

function termMatchIndices(text: string, terms: readonly string[]): number[] {
  if (terms.length === 0) return [];
  const lower = text.toLowerCase();
  if (lower.length !== text.length) return [];
  const marked = new Set<number>();
  for (const term of terms) {
    for (let at = lower.indexOf(term); at !== -1; at = lower.indexOf(term, at + term.length)) {
      for (let k = at; k < at + term.length; k += 1) marked.add(k);
    }
  }
  return [...marked].sort((a, b) => a - b);
}

export function CommandPaletteDialog({ open, ...props }: CommandPaletteDialogProps) {
  return open ? <CommandPaletteContent {...props} /> : null;
}

function CommandPaletteContent({
  mode,
  activeSessionId,
  onClose,
}: Omit<CommandPaletteDialogProps, 'open'>) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const { mode: taskListMode } = useTaskListMode();
  const { sessions: localSessions } = useCCSessions();
  const { sessions: localArchivedSessions } = useCCSessions({ includeArchived: 'archived' });
  const remoteSessions = useRemoteProjectSessions();
  const switcherDevices = useSwitcherDevices();

  const platform = getAppShortcutPlatform();
  const linuxX11 = getAppShortcutLinuxX11();
  const shortcutVersion = useSyncExternalStore(
    subscribeAppShortcuts,
    () =>
      JSON.stringify(
        (['command-palette', 'command-palette-commands', 'archive-or-complete-task'] as const).map(
          (id) => getAppShortcutCombos(id),
        ),
      ),
    () => '',
  );

  const [query, setQuery] = useState(mode === 'commands' ? '>' : '');
  const [activeIndex, setActiveIndex] = useState(0);
  const [projectScope, setProjectScope] = useState<PaletteProjectScope | null>(null);
  const [statusTab, setStatusTab] = useState<PaletteStatusTab>('active');
  const [selectedDeviceId, setSelectedDeviceId] = useState(MACHINE_ALL);
  const [highlightedDeviceId, setHighlightedDeviceId] = useState<string | null>(null);
  const deviceListId = useId();
  const deviceFilterRef = useRef<HTMLDivElement>(null);
  const scopeOriginRef = useRef<{ query: string; projectKey: string } | null>(null);
  const restoreProjectKeyRef = useRef<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const restoreFocusRef = useRef(true);

  const previousModeRef = useRef(mode);
  useEffect(() => {
    if (previousModeRef.current === mode) return;
    previousModeRef.current = mode;
    setProjectScope(null);
    setStatusTab('active');
    setHighlightedDeviceId(null);
    scopeOriginRef.current = null;
    setQuery(mode === 'commands' ? '>' : '');
    inputRef.current?.focus();
  }, [mode]);

  const formatShortcut = useCallback(
    (id?: AppShortcutId): string => {
      if (!id || !isAppShortcutAvailableOnPlatform(id, platform, linuxX11)) return '';
      const combo = getAppShortcutCombos(id)[0];
      return combo ? formatAppShortcutCombo(combo, platform) : '';
    },
    [linuxX11, platform, shortcutVersion],
  );

  const commandsOnly = !projectScope && (mode === 'commands' || query.trimStart().startsWith('>'));
  const projectsOnly = !projectScope && !commandsOnly && query.trimStart().startsWith('@');
  const normalizedQuery = (
    commandsOnly ? query.replace(/^\s*>\s*/, '') : projectsOnly ? query.replace(/^\s*@\s*/, '') : query
  ).trim().toLowerCase();
  const queryTerms = useMemo(
    () => (normalizedQuery ? normalizedQuery.split(/\s+/).filter(Boolean) : []),
    [normalizedQuery],
  );
  const showStatusTabs = !commandsOnly && !projectsOnly;
  const selectableDevices = useMemo(
    () => switcherDevices.filter((device) => device.status !== 'rejected'),
    [switcherDevices],
  );
  const showDeviceFilter =
    !commandsOnly && !projectScope && shouldShowMachineSwitcher(MACHINE_ALL, selectableDevices);
  const deviceChoices = [
    { id: MACHINE_ALL, label: t('menubar.ui.scopeAll'), offline: false },
    { id: MACHINE_LOCAL, label: t('ccAgent.sidebar.machineSwitcher.localMachine'), offline: false },
    ...selectableDevices.map((device) => ({
      id: device.deviceId,
      label: device.name,
      offline: !device.online,
    })),
  ];
  const selectedDevice = deviceChoices.find((device) => device.id === selectedDeviceId) ?? deviceChoices[0];
  const deviceFilterId = showDeviceFilter ? selectedDevice.id : MACHINE_ALL;
  const deviceMenuOpen = showDeviceFilter && highlightedDeviceId !== null;
  const offlineDeviceLabel = t('ccAgent.sidebar.deviceGroup.offline');
  const highlightedIndex = Math.max(0, deviceChoices.findIndex(
    (device) => device.id === highlightedDeviceId,
  ));
  const activeDeviceOptionId = deviceMenuOpen ? `${deviceListId}-${highlightedIndex}` : undefined;

  useEffect(() => {
    if (!showDeviceFilter) setHighlightedDeviceId(null);
  }, [showDeviceFilter]);

  useEffect(() => {
    if (!deviceMenuOpen) return;
    const dismissOnOutsidePress = (event: PointerEvent) => {
      if (event.target instanceof Node && !deviceFilterRef.current?.contains(event.target)) {
        setHighlightedDeviceId(null);
      }
    };
    document.addEventListener('pointerdown', dismissOnOutsidePress, true);
    return () => document.removeEventListener('pointerdown', dismissOnOutsidePress, true);
  }, [deviceMenuOpen]);

  useEffect(() => {
    if (activeDeviceOptionId) {
      document.getElementById(activeDeviceOptionId)?.scrollIntoView({ block: 'nearest' });
    }
  }, [activeDeviceOptionId]);

  const commandEntries = useMemo<PaletteEntry[]>(() => {
    const hasTask = Boolean(activeSessionId);
    const pathname = location.pathname;
    const list: PaletteEntry[] = [
      {
        id: 'cmd:new-maker',
        section: 'commands',
        label: t('settings.shortcuts.items.new-maker.label'),
        subtitle: t('settings.shortcuts.items.new-maker.description'),
        keywords: 'new task session create',
        icon: Plus,
        shortcutId: 'new-maker',
        run: () => navigate('/cc-agent/new', { state: makeGenericNewMakerRouteState(pathname) }),
      },
      {
        id: 'cmd:toggle-inbox',
        section: 'commands',
        label: t('settings.shortcuts.items.toggle-inbox.label'),
        subtitle: t('settings.shortcuts.items.toggle-inbox.description'),
        keywords: 'inbox task list',
        icon: Inbox,
        shortcutId: 'toggle-inbox',
        run: () => {
          dispatchDesktopShortcutCommand({ type: 'toggle-inbox' });
        },
      },
      {
        id: 'cmd:search-tasks',
        section: 'commands',
        label: t('settings.shortcuts.items.search-tasks.label'),
        subtitle: t('settings.shortcuts.items.search-tasks.description'),
        keywords: 'search filter tasks sidebar',
        icon: Search,
        shortcutId: 'search-tasks',
        run: () => {
          dispatchDesktopShortcutCommand({ type: 'search-tasks' });
        },
      },
      {
        id: 'cmd:session-next-attention',
        section: 'commands',
        label: t('settings.shortcuts.items.session-next-attention.label'),
        subtitle: t('settings.shortcuts.items.session-next-attention.description'),
        keywords: 'unread attention waiting next',
        icon: Sparkles,
        shortcutId: 'session-next-attention',
        run: () => {
          dispatchDesktopShortcutCommand({ type: 'session-next-attention' });
        },
      },
      {
        id: 'cmd:toggle-sidebar',
        section: 'commands',
        label: t('settings.shortcuts.items.toggle-sidebar.label'),
        subtitle: t('settings.shortcuts.items.toggle-sidebar.description'),
        keywords: 'left sidebar panel toggle',
        icon: PanelLeft,
        shortcutId: 'toggle-sidebar',
        run: () => dispatchInputDeviceAction({ type: 'command', commandId: 'toggleSidebar' }),
      },
      {
        id: 'cmd:toggle-right-sidebar',
        section: 'commands',
        label: t('settings.shortcuts.items.toggle-right-sidebar.label'),
        subtitle: t('settings.shortcuts.items.toggle-right-sidebar.description'),
        keywords: 'right sidebar panel tools toggle',
        icon: PanelRight,
        shortcutId: 'toggle-right-sidebar',
        run: () => dispatchInputDeviceAction({ type: 'command', commandId: 'toggleRightSidebar' }),
      },
      ...(hasTask
        ? [
            {
              id: 'cmd:archive-or-complete-task',
              section: 'commands' as const,
              label:
                taskListMode === 'inbox'
                  ? t('shortcuts.palette.completeTask')
                  : t('shortcuts.palette.archiveTask'),
              subtitle: t('settings.shortcuts.items.archive-or-complete-task.description'),
              keywords: 'archive complete done inbox',
              icon: taskListMode === 'inbox' ? CheckCircle2 : Archive,
              shortcutId: 'archive-or-complete-task' as const,
              run: () => {
                dispatchDesktopShortcutCommand({ type: 'archive-or-complete-task' });
              },
            },
            {
              id: 'cmd:snooze-task',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.snooze-task.label'),
              subtitle: t('settings.shortcuts.items.snooze-task.description'),
              keywords: 'snooze later remind',
              icon: Clock,
              shortcutId: 'snooze-task' as const,
              run: () => {
                dispatchDesktopShortcutCommand({ type: 'snooze-task' });
              },
            },
            {
              id: 'cmd:edit-task-tags',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.edit-task-tags.label'),
              subtitle: t('settings.shortcuts.items.edit-task-tags.description'),
              keywords: 'tag label',
              icon: Tag,
              shortcutId: 'edit-task-tags' as const,
              run: () => {
                dispatchDesktopShortcutCommand({ type: 'edit-task-tags' });
              },
            },
            {
              id: 'cmd:rename-task',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.rename-task.label'),
              subtitle: t('settings.shortcuts.items.rename-task.description'),
              keywords: 'rename title edit',
              icon: Pencil,
              shortcutId: 'rename-task' as const,
              run: () => {
                dispatchDesktopShortcutCommand({ type: 'rename-task' });
              },
            },
            {
              id: 'cmd:toggle-task-pin',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.toggle-task-pin.label'),
              subtitle: t('settings.shortcuts.items.toggle-task-pin.description'),
              keywords: 'pin unpin star',
              icon: Pin,
              shortcutId: 'toggle-task-pin' as const,
              run: () => dispatchInputDeviceAction({ type: 'command', commandId: 'toggleTaskPin' }),
            },
            {
              id: 'cmd:toggle-task-mute',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.toggle-task-mute.label'),
              subtitle: t('settings.shortcuts.items.toggle-task-mute.description'),
              keywords: 'mute unmute notifications',
              icon: BellOff,
              shortcutId: 'toggle-task-mute' as const,
              run: () => {
                dispatchDesktopShortcutCommand({ type: 'toggle-task-mute' });
              },
            },
            {
              id: 'cmd:fork-task',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.fork-task.label'),
              subtitle: t('settings.shortcuts.items.fork-task.description'),
              keywords: 'fork branch clone duplicate',
              icon: GitFork,
              shortcutId: 'fork-task' as const,
              run: () => dispatchInputDeviceAction({ type: 'command', commandId: 'forkTask' }),
            },
            {
              id: 'cmd:copy-session-link',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.copy-session-link.label'),
              subtitle: t('settings.shortcuts.items.copy-session-link.description'),
              keywords: 'copy link url deeplink',
              icon: Link2,
              shortcutId: 'copy-session-link' as const,
              run: () => {
                dispatchDesktopShortcutCommand({ type: 'copy-session-link' });
              },
            },
            {
              id: 'cmd:copy-conversation-markdown',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.copy-conversation-markdown.label'),
              subtitle: t('settings.shortcuts.items.copy-conversation-markdown.description'),
              keywords: 'copy markdown transcript export',
              icon: Copy,
              shortcutId: 'copy-conversation-markdown' as const,
              run: () =>
                dispatchInputDeviceAction({
                  type: 'command',
                  commandId: 'copyConversationMarkdown',
                }),
            },
            {
              id: 'cmd:open-task-new-window',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.open-task-new-window.label'),
              subtitle: t('settings.shortcuts.items.open-task-new-window.description'),
              keywords: 'window popout detach',
              icon: ExternalLink,
              shortcutId: 'open-task-new-window' as const,
              run: () => {
                dispatchDesktopShortcutCommand({ type: 'open-task-new-window' });
              },
            },
            {
              id: 'cmd:open-terminal',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.open-terminal.label'),
              subtitle: t('settings.shortcuts.items.open-terminal.description'),
              keywords: 'terminal shell cli',
              icon: Terminal,
              shortcutId: 'open-terminal' as const,
              run: () => dispatchInputDeviceAction({ type: 'command', commandId: 'toggleTerminal' }),
            },
            {
              id: 'cmd:toggle-review-tab',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.toggle-review-tab.label'),
              subtitle: t('settings.shortcuts.items.toggle-review-tab.description'),
              keywords: 'git diff review changes',
              icon: FileCode2,
              shortcutId: 'toggle-review-tab' as const,
              run: () =>
                dispatchInputDeviceAction({ type: 'command', commandId: 'toggleReviewTab' }),
            },
            {
              id: 'cmd:open-file-browser',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.open-file-browser.label'),
              subtitle: t('settings.shortcuts.items.open-file-browser.description'),
              keywords: 'files folder explorer doc',
              icon: FolderOpen,
              shortcutId: 'open-file-browser' as const,
              run: () => {
                dispatchDesktopShortcutCommand({ type: 'open-file-browser' });
              },
            },
            {
              id: 'cmd:open-browser-tab',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.open-browser-tab.label'),
              subtitle: t('settings.shortcuts.items.open-browser-tab.description'),
              keywords: 'browser web preview',
              icon: Globe,
              shortcutId: 'open-browser-tab' as const,
              run: () => dispatchInputDeviceAction({ type: 'command', commandId: 'openBrowserTab' }),
            },
            {
              id: 'cmd:switch-split-pane',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.switch-split-pane.label'),
              subtitle: t('settings.shortcuts.items.switch-split-pane.description'),
              keywords: 'split pane focus',
              icon: Columns2,
              shortcutId: 'switch-split-pane' as const,
              run: () => {
                dispatchDesktopShortcutCommand({ type: 'switch-split-pane' });
              },
            },
            {
              id: 'cmd:delete-task',
              section: 'commands' as const,
              label: t('settings.shortcuts.items.delete-task.label'),
              subtitle: t('settings.shortcuts.items.delete-task.description'),
              keywords: 'delete remove trash',
              icon: Trash2,
              shortcutId: 'delete-task' as const,
              run: () => {
                dispatchDesktopShortcutCommand({ type: 'delete-task' });
              },
            },
          ]
        : []),
      {
        id: 'cmd:focus-composer',
        section: 'commands',
        label: t('settings.shortcuts.items.focus-composer.label'),
        subtitle: t('settings.shortcuts.items.focus-composer.description'),
        keywords: 'input focus composer chat',
        icon: MessageSquare,
        shortcutId: 'focus-composer',
        run: () => dispatchInputDeviceAction({ type: 'command', commandId: 'composer.focus' }),
      },
      {
        id: 'cmd:open-model-picker',
        section: 'commands',
        label: t('settings.shortcuts.items.open-model-picker.label'),
        subtitle: t('settings.shortcuts.items.open-model-picker.description'),
        keywords: 'model switch ai llm',
        icon: Sparkles,
        shortcutId: 'open-model-picker',
        run: () => {
          dispatchDesktopShortcutCommand({ type: 'open-model-picker' });
        },
      },
      {
        id: 'cmd:toggle-plan-mode',
        section: 'commands',
        label: t('settings.shortcuts.items.toggle-plan-mode.label'),
        subtitle: t('settings.shortcuts.items.toggle-plan-mode.description'),
        keywords: 'plan mode',
        icon: ListChecks,
        shortcutId: 'toggle-plan-mode',
        run: () =>
          dispatchInputDeviceAction({ type: 'command', commandId: 'composer.togglePlanMode' }),
      },
      {
        id: 'cmd:toggle-fast-mode',
        section: 'commands',
        label: t('settings.shortcuts.items.toggle-fast-mode.label'),
        subtitle: t('settings.shortcuts.items.toggle-fast-mode.description'),
        keywords: 'fast mode speed',
        icon: Zap,
        shortcutId: 'toggle-fast-mode',
        run: () =>
          dispatchInputDeviceAction({ type: 'command', commandId: 'composer.toggleFastMode' }),
      },
      {
        id: 'cmd:increase-reasoning-effort',
        section: 'commands',
        label: t('settings.shortcuts.items.increase-reasoning-effort.label'),
        subtitle: t('settings.shortcuts.items.increase-reasoning-effort.description'),
        keywords: 'thinking reasoning effort higher',
        icon: Gauge,
        shortcutId: 'increase-reasoning-effort',
        run: () =>
          dispatchInputDeviceAction({
            type: 'command',
            commandId: 'composer.increaseReasoningEffort',
          }),
      },
      {
        id: 'cmd:decrease-reasoning-effort',
        section: 'commands',
        label: t('settings.shortcuts.items.decrease-reasoning-effort.label'),
        subtitle: t('settings.shortcuts.items.decrease-reasoning-effort.description'),
        keywords: 'thinking reasoning effort lower',
        icon: Gauge,
        shortcutId: 'decrease-reasoning-effort',
        run: () =>
          dispatchInputDeviceAction({
            type: 'command',
            commandId: 'composer.decreaseReasoningEffort',
          }),
      },
      {
        id: 'cmd:shortcut-cheatsheet',
        section: 'commands',
        label: t('settings.shortcuts.items.shortcut-cheatsheet.label'),
        subtitle: t('settings.shortcuts.items.shortcut-cheatsheet.description'),
        keywords: 'shortcuts cheatsheet help keys',
        icon: Keyboard,
        shortcutId: 'shortcut-cheatsheet',
        run: () => {
          dispatchDesktopShortcutCommand({ type: 'open-shortcut-cheatsheet' });
        },
      },
      {
        id: 'cmd:open-settings',
        section: 'commands',
        label: t('settings.shortcuts.items.open-settings.label'),
        subtitle: t('settings.shortcuts.items.open-settings.description'),
        keywords: 'settings preferences config',
        icon: Settings,
        shortcutId: 'open-settings',
        run: () => navigate('/settings'),
      },
      {
        id: 'cmd:open-shortcut-settings',
        section: 'commands',
        label: t('shortcuts.palette.openShortcutSettings'),
        subtitle: t('settings.shortcuts.title'),
        keywords: 'customize keybindings shortcuts settings',
        icon: Keyboard,
        run: () => navigate('/settings?tab=shortcuts'),
      },
      {
        id: 'cmd:open-automations',
        section: 'commands',
        label: t('shortcuts.palette.openAutomations'),
        keywords: 'automations schedule cron',
        icon: Clock,
        run: () => navigate('/cc-agent/scheduled'),
      },
      {
        id: 'cmd:open-recent-outputs',
        section: 'commands',
        label: t('shortcuts.palette.openRecentOutputs'),
        keywords: 'recent outputs files results documents',
        icon: FileBox,
        run: () => navigate('/outputs'),
      },
      {
        id: 'cmd:open-skills',
        section: 'commands',
        label: t('shortcuts.palette.openSkills'),
        keywords: 'skills plugins',
        icon: FileText,
        run: () => navigate('/skillhub/local'),
      },
    ];
    return list;
  }, [activeSessionId, location.pathname, navigate, t, taskListMode]);

  const allSessions = useMemo(() => {
    if (commandsOnly) return [];
    const merged = new Map<string, Session>();
    const add = (session: Session) => {
      if (session.status === 'deleted' || !isTaskListSession(session)) return;
      if (!merged.has(session.id)) merged.set(session.id, session);
    };
    for (const session of localSessions) add(session);
    for (const session of localArchivedSessions) add(session);
    for (const session of remoteSessions) add(session);
    return Array.from(merged.values(), (session) => ({ session, time: sessionActivityTime(session) }))
      .sort((a, b) => b.time - a.time)
      .map(({ session }) => session);
  }, [commandsOnly, localSessions, localArchivedSessions, remoteSessions]);

  const paletteSessions = useMemo(
    () => allSessions.filter((session) => !isPaletteArchived(session, taskListMode === 'inbox')),
    [allSessions, taskListMode],
  );

  useEffect(() => {
    if (statusTab === 'active') return;
    const deviceIds = new Set<string>();
    for (const device of searchDevicesFromSwitcher(switcherDevices)) {
      if (device.connected) deviceIds.add(device.deviceId);
    }
    for (const session of remoteSessions) {
      if (session.deviceLinkDeviceId) deviceIds.add(session.deviceLinkDeviceId);
    }
    for (const deviceId of deviceIds) requestRemoteSessionStatus(deviceId, 'archived');
  }, [remoteSessions, statusTab, switcherDevices]);

  const { aliases: projectAliases } = useProjectAliases();
  const { entries: recentWorkdirs } = useRecentWorkdirs();
  const persistentLocalProjects = useMemo(
    () => commandsOnly ? [] : buildPersistentLocalProjects(recentWorkdirs, localSessions, window.electronAPI.platform),
    [commandsOnly, recentWorkdirs, localSessions],
  );
  const projectGroups = useProjectGroups(
    paletteSessions,
    projectAliases,
    true,
    persistentLocalProjects,
    window.electronAPI.platform,
    undefined,
    paletteSessions,
  );
  const projectBySessionId = useMemo(() => {
    const map = new Map<string, { projectKey: string; label: string }>();
    for (const project of projectGroups.projects) {
      for (const session of project.sessions) {
        map.set(session.id, { projectKey: project.projectKey, label: project.displayName });
      }
    }
    return map;
  }, [projectGroups.projects]);

  const allProjectGroups = useProjectGroups(
    allSessions,
    projectAliases,
    true,
    persistentLocalProjects,
    window.electronAPI.platform,
    undefined,
    allSessions,
  );
  const allProjectBySessionId = useMemo(() => {
    const map = new Map<string, { projectKey: string; label: string }>();
    for (const project of allProjectGroups.projects) {
      for (const session of project.sessions) {
        map.set(session.id, { projectKey: project.projectKey, label: project.displayName });
      }
    }
    return map;
  }, [allProjectGroups.projects]);
  const activeProjectKeys = useMemo(
    () => new Set(projectGroups.projects.map((project) => project.projectKey)),
    [projectGroups.projects],
  );

  const projectEntries = useMemo<PaletteEntry[]>(() => {
    if (commandsOnly || projectScope) return [];
    const now = new Date();
    return [...projectGroups.projects]
      .sort((a, b) => (Date.parse(b.latestActivityAt) || 0) - (Date.parse(a.latestActivityAt) || 0))
      .map((project) => {
        const taskCount = t('shortcuts.palette.projectTaskCount', { count: project.sessions.length });
        const machine = project.remoteMachineIdentity?.label;
        return {
          id: `project:${project.projectKey}`,
          section: 'projects',
          label: project.displayName,
          subtitle: machine ? `${machine} · ${taskCount}` : taskCount,
          activityAt: project.latestActivityAt,
          relativeTimeBase: now,
          keywords: project.workingDir,
          icon: Folder,
          projectKey: project.projectKey,
          deviceId: project.remoteMachineIdentity?.kind === 'device-link'
            ? project.deviceLinkDeviceId ?? MACHINE_LOCAL
            : MACHINE_LOCAL,
          run: () => {
            dispatchDesktopShortcutCommand({ type: 'reveal-project', projectKey: project.projectKey });
          },
        };
      });
  }, [commandsOnly, projectGroups.projects, projectScope, t]);

  const sessionEntries = useMemo<PaletteEntry[]>(() => {
    if (projectsOnly || commandsOnly) return [];
    const sessions = projectScope
      ? allSessions.filter((session) => {
          const projectKey = projectScope.projectKey;
          return (
            projectBySessionId.get(session.id)?.projectKey === projectKey ||
            allProjectBySessionId.get(session.id)?.projectKey === projectKey
          );
        })
      : allSessions;
    const unnamed = t('ccAgent.common.unnamedSession');
    const now = new Date();
    return sessions.map((session) => {
      const archived = isPaletteArchived(session, taskListMode === 'inbox');
      const title = getSessionDisplayTitle(session, unnamed, t)?.trim() || unnamed;
      const project = archived
        ? allProjectBySessionId.get(session.id)
        : projectBySessionId.get(session.id);
      const tags = session.tags?.join(' ') ?? '';
      return {
        id: `task:${session.id}`,
        section: 'tasks',
        label: title,
        subtitle: projectScope
          ? undefined
          : project?.label || directoryLeaf(session.projectDir ?? session.workingDir) || undefined,
        activityAt: session.updatedAt,
        relativeTimeBase: now,
        keywords: `${tags} ${session.workingDir ?? ''}`,
        deviceId: session.deviceLinkDeviceId ?? MACHINE_LOCAL,
        deviceName: session.deviceLinkDeviceName ?? undefined,
        icon: archived ? (taskListMode === 'inbox' ? CheckCircle2 : Archive) : MessageSquare,
        archived,
        run: () => {
          void resolveSessionRoute(session.id, session).then((route) => {
            navigate(route);
            if (!project || taskListMode === 'inbox') return;
            if (archived) {
              if (activeProjectKeys.has(project.projectKey)) {
                requestProjectFocus(project.projectKey, { onlyIfVisible: true });
              }
            } else {
              requestProjectFocus(project.projectKey, { sessionId: session.id });
            }
          });
        },
      };
    });
  }, [
    activeProjectKeys,
    allProjectBySessionId,
    allSessions,
    commandsOnly,
    navigate,
    projectBySessionId,
    projectScope,
    projectsOnly,
    t,
    taskListMode,
  ]);

  const { statusCounts, deviceCounts, matchedTasks } = useMemo(() => {
    const statusCounts = { active: 0, archived: 0, all: 0 };
    const deviceCounts = new Map<string, number>();
    const matchedTasks: PaletteEntry[] = [];
    for (const entry of sessionEntries) {
      if (!matchesQuery(entry, queryTerms, '')) continue;
      const entryStatus = entry.archived ? 'archived' : 'active';
      const matchesStatus = statusTab === 'all' || statusTab === entryStatus;
      const entryDevice = entry.deviceId ?? MACHINE_LOCAL;
      if (matchesStatus && queryTerms.length > 0) {
        for (const id of [MACHINE_ALL, entryDevice]) {
          deviceCounts.set(id, (deviceCounts.get(id) ?? 0) + 1);
        }
      }
      if (deviceFilterId !== MACHINE_ALL && deviceFilterId !== entryDevice) continue;
      statusCounts[entryStatus] += 1;
      statusCounts.all += 1;
      if (matchesStatus && matchedTasks.length < MAX_LISTED_ENTRIES) matchedTasks.push(entry);
    }
    return { statusCounts, deviceCounts, matchedTasks };
  }, [deviceFilterId, queryTerms, sessionEntries, statusTab]);

  const menuDeviceCounts = useMemo(() => {
    if (!projectsOnly) return deviceCounts;
    const counts = new Map<string, number>();
    for (const entry of projectEntries) {
      if (!matchesQuery(entry, queryTerms, '')) continue;
      for (const id of [MACHINE_ALL, entry.deviceId ?? MACHINE_LOCAL]) {
        counts.set(id, (counts.get(id) ?? 0) + 1);
      }
    }
    return counts;
  }, [deviceCounts, projectEntries, projectsOnly, queryTerms]);

  const filteredItems = useMemo(() => {
    const matchProjects = () =>
      projectEntries
        .filter((entry) =>
          (deviceFilterId === MACHINE_ALL || deviceFilterId === entry.deviceId) &&
          matchesQuery(entry, queryTerms, ''),
        )
        .map((entry, order) => ({ entry, order, rank: projectMatchRank(entry, queryTerms) }))
        .sort((a, b) => a.rank - b.rank || a.order - b.order)
        .map(({ entry }) => entry);
    if (projectScope) return matchedTasks.slice(0, MAX_LISTED_ENTRIES);
    if (projectsOnly) return matchProjects().slice(0, MAX_LISTED_ENTRIES);
    const matchedProjects =
      commandsOnly || statusTab === 'archived' || queryTerms.length === 0
        ? []
        : matchProjects().slice(0, 3);
    const listedTasks = commandsOnly
      ? []
      : matchedTasks.slice(
          0,
          statusTab === 'archived' ? MAX_LISTED_ENTRIES : queryTerms.length > 0 ? 12 : 6,
        );
    const matchedCommands =
      statusTab === 'archived' && !commandsOnly
        ? []
        : commandEntries
            .filter((entry) => matchesQuery(entry, queryTerms, formatShortcut(entry.shortcutId)))
            .slice(0, commandsOnly || queryTerms.length > 0 ? 30 : 8);
    return [...matchedProjects, ...listedTasks, ...matchedCommands];
  }, [
    commandEntries,
    commandsOnly,
    deviceFilterId,
    formatShortcut,
    matchedTasks,
    projectEntries,
    projectScope,
    projectsOnly,
    queryTerms,
    statusTab,
  ]);

  const listedTimes = useMemo(
    () => filteredItems.map(({ activityAt, relativeTimeBase }) =>
      activityAt ? formatSidebarTime(activityAt, t, relativeTimeBase) : undefined,
    ),
    [filteredItems, t],
  );
  const filteredItemsRef = useRef(filteredItems);
  filteredItemsRef.current = filteredItems;
  useEffect(() => {
    const restoreKey = restoreProjectKeyRef.current;
    restoreProjectKeyRef.current = null;
    const restoredIndex = restoreKey
      ? filteredItemsRef.current.findIndex((item) => item.projectKey === restoreKey)
      : -1;
    setActiveIndex(Math.max(restoredIndex, 0));
  }, [query, commandsOnly, projectScope, statusTab, deviceFilterId]);

  const enterProject = useCallback(
    (entry: PaletteEntry) => {
      if (!entry.projectKey) return;
      scopeOriginRef.current = { query, projectKey: entry.projectKey };
      setProjectScope({ projectKey: entry.projectKey, label: entry.label });
      setQuery('');
      inputRef.current?.focus();
    },
    [query],
  );

  const exitProject = useCallback(() => {
    const origin = scopeOriginRef.current;
    scopeOriginRef.current = null;
    restoreProjectKeyRef.current = origin?.projectKey ?? null;
    setProjectScope(null);
    setQuery(origin?.query ?? '');
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    if (activeIndex >= filteredItems.length && filteredItems.length > 0) {
      setActiveIndex(filteredItems.length - 1);
    }
  }, [activeIndex, filteredItems.length]);

  useEffect(() => {
    const container = listRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>(`[data-palette-index="${activeIndex}"]`);
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  const executeEntry = useCallback(
    (entry: PaletteEntry | undefined) => {
      if (!entry) return;
      if (entry.projectKey && taskListMode === 'inbox') {
        enterProject(entry);
        return;
      }
      restoreFocusRef.current = false;
      onClose();
      requestAnimationFrame(() => {
        entry.run();
      });
    },
    [enterProject, onClose, taskListMode],
  );

  const activeEntry = filteredItems[activeIndex];
  const activeIsProject = Boolean(activeEntry?.projectKey);
  const enterLocatesProject = activeIsProject && taskListMode !== 'inbox';
  const sectionLabels: Record<PaletteEntry['section'], string> = {
    projects: t('shortcuts.palette.sections.projects'),
    tasks: t('shortcuts.palette.sections.tasks'),
    commands: t('shortcuts.palette.sections.commands'),
  };
  const emptyText = projectScope
    ? t('shortcuts.palette.emptyProjectTasks')
    : projectsOnly
      ? t('shortcuts.palette.emptyProjects')
      : t('shortcuts.palette.empty');
  const placeholder = projectScope
    ? t('shortcuts.palette.projectTasksPlaceholder', { project: projectScope.label })
    : commandsOnly
      ? t('shortcuts.palette.commandsPlaceholder')
      : t('shortcuts.palette.placeholder');

  const pickDevice = (id: string) => {
    setSelectedDeviceId(id);
    setHighlightedDeviceId(null);
    inputRef.current?.focus();
  };

  const handleFilterKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing) {
      if (event.key.startsWith('Arrow') || event.key === 'Enter') event.stopPropagation();
      return;
    }
    const primaryModifier = platform === 'darwin'
      ? event.metaKey && !event.ctrlKey
      : event.ctrlKey && !event.metaKey;
    const plainKey = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
    const { key } = event;
    if (
      (showDeviceFilter || showStatusTabs) &&
      primaryModifier && !event.altKey && !event.shiftKey &&
      (key === 'ArrowLeft' || key === 'ArrowRight')
    ) {
      event.preventDefault();
      event.stopPropagation();
      const stops = [
        ...(showDeviceFilter ? ['device' as const] : []),
        ...(showStatusTabs ? PALETTE_STATUS_TABS : []),
      ];
      const currentIndex = stops.indexOf(deviceMenuOpen || !showStatusTabs ? 'device' : statusTab);
      const direction = key === 'ArrowRight' ? 1 : -1;
      const next = stops[(currentIndex + direction + stops.length) % stops.length];
      setHighlightedDeviceId(next === 'device' && !(deviceMenuOpen && stops.length === 1)
        ? selectedDevice.id
        : null);
      if (next !== 'device') setStatusTab(next);
      inputRef.current?.focus();
      return;
    }
    if (!deviceMenuOpen) return;
    if (key === 'Tab') {
      setHighlightedDeviceId(null);
      return;
    }
    if (key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      if (plainKey) pickDevice(deviceChoices[highlightedIndex].id);
    }
    if (
      (key === 'ArrowDown' || key === 'ArrowUp') &&
      (plainKey || (primaryModifier && !event.altKey && !event.shiftKey))
    ) {
      event.preventDefault();
      event.stopPropagation();
      const direction = key === 'ArrowDown' ? 1 : -1;
      const nextIndex = Math.max(0, Math.min(highlightedIndex + direction, deviceChoices.length - 1));
      setHighlightedDeviceId(deviceChoices[nextIndex].id);
    }
  };

  return (
    <Dialog.Root
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          aria-describedby={undefined}
          data-testid="command-palette-dialog"
          style={WINDOW_NO_DRAG_STYLE}
          className={cn(
            'modal-panel fixed inset-x-4 top-[12vh] z-modal mx-auto flex max-h-[84vh] max-w-[560px] flex-col',
            !deviceMenuOpen && 'overflow-hidden',
          )}
          onPointerDownOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            if (event.isComposing) {
              event.preventDefault();
              return;
            }
            if (deviceMenuOpen) {
              event.preventDefault();
              setHighlightedDeviceId(null);
            }
            event.stopPropagation();
          }}
          onKeyDownCapture={handleFilterKeyDown}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.stopPropagation();
          }}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            previousFocusRef.current =
              document.activeElement instanceof HTMLElement ? document.activeElement : null;
            const input = inputRef.current;
            input?.focus();
            if (input) input.setSelectionRange(input.value.length, input.value.length);
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (restoreFocusRef.current && document.activeElement === document.body) {
              previousFocusRef.current?.focus();
            }
          }}
        >
          <Dialog.Title className="sr-only">{t('shortcuts.palette.title')}</Dialog.Title>
          <div className="border-b border-[var(--cmd-palette-border)] p-3">
            <SearchInput
              surface="panel"
              inputRef={inputRef}
              leadingAccessory={
                projectScope ? (
                  <span className="flex min-w-0 items-center gap-1 rounded-full bg-[var(--surface-chip)] py-0.5 pl-2 pr-0.5 text-12 font-medium text-[var(--cmd-palette-item-text)]">
                    <Folder size={12} className="shrink-0 text-[var(--cmd-palette-item-meta)]" aria-hidden />
                    <span className="min-w-0 truncate">{projectScope.label}</span>
                    <Tip text={t('shortcuts.palette.exitProject', { project: projectScope.label })}>
                      <button
                        type="button"
                        tabIndex={-1}
                        aria-label={t('shortcuts.palette.exitProject', { project: projectScope.label })}
                        onClick={exitProject}
                        className="flex size-4 shrink-0 items-center justify-center rounded-full text-[var(--cmd-palette-item-meta)] hover:bg-[var(--cmd-palette-item-hover)] hover:text-[var(--cmd-palette-item-text)]"
                      >
                        <X size={11} aria-hidden />
                      </button>
                    </Tip>
                  </span>
                ) : undefined
              }
              value={query}
              onChange={setQuery}
              placeholder={placeholder}
              aria-label={t('shortcuts.palette.title')}
              role={deviceMenuOpen ? 'combobox' : undefined}
              aria-expanded={deviceMenuOpen ? true : undefined}
              aria-controls={deviceMenuOpen ? deviceListId : undefined}
              aria-activedescendant={activeDeviceOptionId}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                const hasModifier = event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;
                const input = inputRef.current;
                const caretAtEnd =
                  !!input &&
                  input.selectionStart === input.value.length &&
                  input.selectionEnd === input.value.length;
                if (
                  activeEntry?.projectKey &&
                  !hasModifier &&
                  (event.key === 'Tab' || (event.key === 'ArrowRight' && caretAtEnd))
                ) {
                  event.preventDefault();
                  enterProject(activeEntry);
                  return;
                }
                if (
                  projectScope &&
                  event.key === 'Tab' &&
                  event.shiftKey &&
                  !event.altKey &&
                  !event.ctrlKey &&
                  !event.metaKey
                ) {
                  event.preventDefault();
                  event.stopPropagation();
                  exitProject();
                  return;
                }
                if (
                  projectScope &&
                  query === '' &&
                  !hasModifier &&
                  (event.key === 'Backspace' || event.key === 'ArrowLeft')
                ) {
                  event.preventDefault();
                  exitProject();
                  return;
                }
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  if (filteredItems.length > 0) {
                    setActiveIndex((prev) => (prev + 1) % filteredItems.length);
                  }
                  return;
                }
                if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  if (filteredItems.length > 0) {
                    setActiveIndex((prev) => (prev - 1 + filteredItems.length) % filteredItems.length);
                  }
                  return;
                }
                if (event.key === 'Enter') {
                  event.preventDefault();
                  executeEntry(filteredItems[activeIndex]);
                }
              }}
            />
            {(showDeviceFilter || showStatusTabs) && (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {showDeviceFilter && (
                  <div ref={deviceFilterRef} className="relative min-w-0 max-w-[40%]">
                    <button
                      type="button"
                      aria-haspopup="listbox"
                      aria-expanded={deviceMenuOpen}
                      aria-controls={deviceMenuOpen ? deviceListId : undefined}
                      className={cn(
                        'inline-flex h-7 max-w-full items-center gap-1.5 rounded-full px-2.5 text-12',
                        'hover:bg-[var(--surface-chip)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                        selectedDevice.id === MACHINE_ALL
                          ? 'text-[var(--text-secondary)]'
                          : 'bg-[var(--surface-chip)] font-medium text-[var(--text-primary)]',
                        deviceMenuOpen && 'ring-2 ring-[var(--focus-ring)]',
                      )}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        setHighlightedDeviceId(deviceMenuOpen ? null : selectedDevice.id);
                        inputRef.current?.focus();
                      }}
                    >
                      <Monitor size={14} className="shrink-0" aria-hidden />
                      <span className="truncate">{selectedDevice.label}</span>
                      <ChevronDown size={12} className="shrink-0" aria-hidden />
                    </button>
                    {deviceMenuOpen && (
                      <div
                        id={deviceListId}
                        role="listbox"
                        aria-label={t('newChat.deviceSwitcher.label')}
                        className="absolute left-0 top-full z-dropdown mt-1 max-h-[min(18rem,calc(88vh_-_8rem))] w-56 overflow-y-auto rounded-xl border border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)] p-1 text-[var(--cmd-palette-item-text)] shadow-[shadow:var(--shadow-menu)]"
                        onMouseDown={(event) => event.preventDefault()}
                      >
                        {deviceChoices.map((device, index) => (
                          <div key={device.id} role="presentation">
                            {index === 1 && (
                              <div className="mx-0.5 my-1 border-t border-[var(--cmd-palette-border)]" aria-hidden />
                            )}
                            <div
                              id={`${deviceListId}-${index}`}
                              role="option"
                              aria-label={[
                                device.label,
                                device.offline ? offlineDeviceLabel : undefined,
                                queryTerms.length > 0 ? menuDeviceCounts.get(device.id) ?? 0 : undefined,
                              ].filter((part) => part !== undefined).join(' ')}
                              aria-selected={selectedDevice.id === device.id}
                              className={cn(
                                MENU_ITEM_CLASS,
                                'flex cursor-pointer items-center rounded-lg px-2 text-13',
                                highlightedIndex === index && 'bg-[var(--cmd-palette-item-hover)]',
                                device.offline && 'text-[var(--text-tertiary)]',
                              )}
                              onMouseMove={() => setHighlightedDeviceId(device.id)}
                              onClick={() => pickDevice(device.id)}
                            >
                              <span className="flex w-4 shrink-0" aria-hidden>
                                {selectedDevice.id === device.id && <Check size={14} />}
                              </span>
                              <span className="min-w-0 flex-1 truncate">{device.label}</span>
                              {device.offline && (
                                <span className="shrink-0 text-12">
                                  {' '}{offlineDeviceLabel}
                                </span>
                              )}
                              {queryTerms.length > 0 && (
                                <span className="shrink-0 tabular-nums text-[var(--text-secondary)]">
                                  {' '}{menuDeviceCounts.get(device.id) ?? 0}
                                </span>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
                {showStatusTabs && (
                  <SegmentedControl
                    role="tablist"
                    density="sm"
                    preserveMouseFocus
                    value={statusTab}
                    onValueChange={setStatusTab}
                    aria-label={t('ccAgent.sidebar.filterStatusHeading')}
                    options={PALETTE_STATUS_TABS.map((tab) => ({
                      value: tab,
                      label: (
                        <>
                          {tab === 'archived' && taskListMode === 'inbox'
                            ? t('ccAgent.sidebar.inbox.archived')
                            : t(PALETTE_STATUS_LABEL_KEYS[tab])}
                          {queryTerms.length > 0 && (
                            <span className="tabular-nums text-[var(--text-secondary)]">
                              {statusCounts[tab]}
                            </span>
                          )}
                        </>
                      ),
                    }))}
                  />
                )}
              </div>
            )}
          </div>

          <div ref={listRef} className="max-h-[380px] overflow-y-auto p-1.5" role="listbox">
            {filteredItems.length === 0 ? (
              <div className="px-3 py-8 text-center text-13 text-[var(--cmd-palette-item-meta)]">
                {emptyText}
              </div>
            ) : (
              filteredItems.map((item, index) => {
                const Icon = item.icon;
                const isSelected = index === activeIndex;
                const shortcutText = formatShortcut(item.shortcutId);
                const deviceName = item.section === 'tasks' && item.deviceId !== MACHINE_LOCAL &&
                  deviceFilterId === MACHINE_ALL
                  ? selectableDevices.find((device) => device.deviceId === item.deviceId)?.name
                    ?? item.deviceName
                  : undefined;
                const startsSection = index === 0 || filteredItems[index - 1].section !== item.section;
                return (
                  <div key={item.id}>
                    {startsSection && (
                      <div
                        className={cn(
                          'px-2.5 pb-1 text-11 font-medium text-[var(--cmd-palette-item-meta)]',
                          index > 0 ? 'mt-1.5 border-t border-[var(--cmd-palette-border)] pt-2' : 'pt-1.5',
                        )}
                      >
                        {sectionLabels[item.section]}
                      </div>
                    )}
                    <div className="relative">
                      <button
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        data-palette-index={index}
                        onMouseEnter={() => setActiveIndex(index)}
                        onFocus={() => setActiveIndex(index)}
                        onKeyDown={(event) => {
                          if (event.nativeEvent.isComposing) return;
                          const plainKey = !(event.altKey || event.ctrlKey || event.metaKey || event.shiftKey);
                          if (plainKey && item.projectKey && (event.key === 'Tab' || event.key === 'ArrowRight')) {
                            event.preventDefault();
                            enterProject(item);
                            return;
                          }
                          if (
                            plainKey &&
                            projectScope &&
                            query === '' &&
                            (event.key === 'Backspace' || event.key === 'ArrowLeft')
                          ) {
                            event.preventDefault();
                            exitProject();
                            return;
                          }
                          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
                          const direction = event.key === 'ArrowDown' ? 1 : -1;
                          const nextIndex = (index + direction + filteredItems.length) % filteredItems.length;
                          event.preventDefault();
                          listRef.current
                            ?.querySelector<HTMLButtonElement>(`[data-palette-index="${nextIndex}"]`)
                            ?.focus();
                        }}
                        onClick={() => executeEntry(item)}
                        className={cn(
                          'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors',
                          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                          item.projectKey && 'pr-10',
                          isSelected
                            ? 'bg-[var(--cmd-palette-item-hover)] text-[var(--cmd-palette-item-text)]'
                            : 'text-[var(--cmd-palette-item-text)] hover:bg-[var(--cmd-palette-item-hover)]',
                        )}
                      >
                        <Icon
                          size={15}
                          className="shrink-0 text-[var(--cmd-palette-item-meta)]"
                          aria-hidden
                        />
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate text-13 font-medium">
                            {highlightSegments(item.label, termMatchIndices(item.label, queryTerms), {
                              highlightClassName: MATCH_MARK_CLASS,
                            })}
                          </span>
                          {(item.subtitle || deviceName || listedTimes[index]) && (
                            <span className="truncate text-12 text-[var(--cmd-palette-item-meta)]">
                              {[item.subtitle, deviceName, listedTimes[index]].filter(Boolean).join(' · ')}
                            </span>
                          )}
                        </span>
                        {isSelected && item.projectKey && (
                          <span
                            aria-hidden
                            className="inline-flex shrink-0 items-center gap-1 text-11 text-[var(--cmd-palette-item-meta)]"
                          >
                            <Kbd>{taskListMode === 'inbox' ? '↵' : 'Tab'}</Kbd>
                            {t('shortcuts.palette.footerOpenProject')}
                          </span>
                        )}
                        {shortcutText && <Kbd className="shrink-0">{shortcutText}</Kbd>}
                      </button>
                      {item.projectKey && (
                        <Button
                          type="button"
                          variant="secondary"
                          tone="quiet"
                          size="sm"
                          tabIndex={-1}
                          className="absolute right-1.5 top-1/2 w-7 -translate-y-1/2 px-0 text-[var(--cmd-palette-item-meta)]"
                          aria-label={t('shortcuts.palette.openProject', { project: item.label })}
                          onMouseEnter={() => setActiveIndex(index)}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => enterProject(item)}
                        >
                          <ChevronRight size={14} aria-hidden />
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-[var(--cmd-palette-border)] px-3 py-2 text-11 text-[var(--cmd-palette-item-meta)]">
            <span className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1">
                <Kbd>↑</Kbd>
                <Kbd>↓</Kbd>
                {t('shortcuts.palette.footerNavigate')}
              </span>
              <span className="inline-flex items-center gap-1">
                <Kbd>↵</Kbd>
                {activeIsProject
                  ? enterLocatesProject
                    ? t('shortcuts.palette.footerLocateProject')
                    : t('shortcuts.palette.footerOpenProject')
                  : t('shortcuts.palette.footerRun')}
              </span>
              {enterLocatesProject && (
                <span className="inline-flex items-center gap-1">
                  <Kbd>Tab</Kbd>
                  <Kbd>→</Kbd>
                  {t('shortcuts.palette.footerOpenProject')}
                </span>
              )}
              {projectScope && (
                <span className="inline-flex items-center gap-1">
                  <Kbd>⌫</Kbd>
                  <Kbd>←</Kbd>
                  {t('shortcuts.palette.footerBack')}
                </span>
              )}
              {(showStatusTabs || showDeviceFilter) && (
                <span className="inline-flex items-center gap-1">
                  <Kbd>{platform === 'darwin' ? '⌘←' : 'Ctrl+←'}</Kbd>
                  <Kbd>{platform === 'darwin' ? '⌘→' : 'Ctrl+→'}</Kbd>
                  {t('shortcuts.palette.footerSwitchStatus')}
                </span>
              )}
              <Dialog.Close asChild>
                <Button
                  variant="secondary"
                  tone="quiet"
                  size="xs"
                  compact
                  className="gap-1 text-11"
                  aria-keyshortcuts="Escape"
                >
                  <Kbd aria-hidden>Esc</Kbd>
                  {t('shortcuts.palette.footerClose')}
                </Button>
              </Dialog.Close>
            </span>
            {!commandsOnly && !projectScope && <span>{t('shortcuts.palette.prefixHint')}</span>}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
